"""ADB 安卓 App 适配器。

通过 ADB 控制安卓设备上的 AI App（ChatGPT/Gemini/Grok 等），
作为 PilotV 语音房间的 input_mode='android_app' 成员的发言来源。

核心流程：
  1. 启动 App（Deep Link 或 am start）
  2. 找到输入框并输入 prompt
  3. 点击发送（或按 Enter）
  4. 等待回复生成（轮询检测）
  5. 读取回复文本（uiautomator dump 解析 XML）
  6. 返回回复内容

设计原则：
  - 不依赖 App 官方 API，纯 ADB 标准通道
  - 通用性优先：只要 App 有无障碍树就能工作
  - 容错：Deep Link 失败回退到 input text；读取失败返回空字符串
"""
from __future__ import annotations

import asyncio
import os
import re
import shutil
import subprocess
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from typing import Optional


@dataclass
class AndroidAppConfig:
    """安卓 App 配置。"""
    package: str  # 包名，如 com.openai.chatgpt
    deep_link: Optional[str] = None  # Deep Link URL，如 chatgpt://new-chat?prompt=
    device_id: Optional[str] = None  # ADB 设备 ID，None = 第一个设备


class AndroidAppAdapter:
    """ADB 安卓 App 适配器。"""

    def __init__(self, config: AndroidAppConfig):
        self.config = config
        self._device_prefix = f"-s {config.device_id}" if config.device_id else ""

    def adb_bin(self) -> str:
        """adb 可执行文件：优先环境变量 PILOTV_ADB_BIN（可写绝对路径），否则 PATH。"""
        return (os.environ.get("PILOTV_ADB_BIN") or "").strip() or "adb"

    def preflight(self) -> str:
        """同步预检，返回可读的问题描述；没问题返回空串。

        为什么要它：adr 不在 PATH / 设备没授权时，旧实现一路吞掉每条 adb
        命令的非零退出码，最后只报「App 未返回回复」，用户完全不知道平板
        上什么都没发生。这里把最常见、最可操作的三个原因提前挡住。
        """
        adb = self.adb_bin()
        # 绝对路径/相对路径都要能查；shutil.which 对带路径的字符串也 OK。
        if shutil.which(adb) is None:
            return ("找不到 adb 命令（当前用 '{}'）：请安装 Android platform-tools，"
                    "或把 adb 的绝对路径写进环境变量 PILOTV_ADB_BIN。"
                    "配置好后可用 `adb devices` 自查。").format(adb)
        try:
            proc = subprocess.run(
                [adb, "devices"], capture_output=True, text=True, timeout=8)
        except (OSError, subprocess.SubprocessError) as exc:
            return f"adb devices 执行失败：{exc}"
        if proc.returncode != 0:
            tail = (proc.stderr or proc.stdout or "").strip()[-300:]
            return f"adb devices 启动失败（exit {proc.returncode}）：{tail or '无诊断输出'}"
        devices = []
        for line in (proc.stdout or "").splitlines()[1:]:
            parts = line.split()
            if len(parts) >= 2 and parts[1] == "device":
                devices.append(parts[0])
        want = self.config.device_id
        if want:
            if want not in devices:
                return (f"ADB 设备 {want} 不在线（adb devices 只看到 "
                        f"{', '.join(devices) or '无'}）：请检查平板 USB 调试 / "
                        "无线调试授权，或改成员配置里的设备 ID。")
        elif not devices:
            return ("没有已授权的 ADB 设备：请在平板上打开 USB 调试并点「允许」，"
                    "或先运行 `adb connect <设备IP>:5555`。")
        return ""

    async def send_prompt(self, prompt: str, timeout: int = 30) -> str:
        """发送 prompt 并等待回复。

        Args:
            prompt: 要发送的文本
            timeout: 等待回复的超时秒数

        Returns:
            App 的回复文本，失败返回空字符串
        """
        try:
            # 1. 启动 App
            await self._launch_app()
            await asyncio.sleep(2)  # 等 App 加载

            # 2. 输入 prompt
            await self._input_text(prompt)
            await asyncio.sleep(0.5)

            # 3. 点击发送（按 Enter）
            await self._press_enter()

            # 4. 等待回复
            response = await self._wait_for_response(timeout)
            return response

        except Exception as exc:
            # 容错：任何异常都返回空字符串，不抛异常
            print(f"[AndroidAppAdapter] 发送失败: {exc}")
            return ""

    async def _launch_app(self):
        """启动 App（优先用 Deep Link，失败回退到 am start）。"""
        if self.config.deep_link:
            # 尝试用 Deep Link 启动
            cmd = (
                f"adb {self._device_prefix} shell am start "
                f"-a android.intent.action.VIEW "
                f"-d '{self.config.deep_link}'"
            )
            result = await self._run_adb(cmd)
            if result.returncode == 0:
                return

        # 回退到 am start
        cmd = (
            f"adb {self._device_prefix} shell am start "
            f"-n {self.config.package}/.MainActivity"
        )
        await self._run_adb(cmd)

    async def _input_text(self, text: str):
        """输入文本到当前焦点输入框。"""
        # ADB input text 不支持空格，用 %s 替代
        escaped = text.replace(" ", "%s").replace("'", "\\'")
        cmd = f"adb {self._device_prefix} shell input text '{escaped}'"
        await self._run_adb(cmd)

    async def _press_enter(self):
        """按 Enter 键（keycode 66）。"""
        cmd = f"adb {self._device_prefix} shell input keyevent 66"
        await self._run_adb(cmd)

    async def _wait_for_response(self, timeout: int) -> str:
        """轮询等待回复出现。

        策略：每 2 秒 dump 一次 UI，对比文本变化，
        找出新增的文本节点作为回复。
        """
        # 先 dump 一次作为基线
        baseline_xml = await self._dump_ui()
        baseline_texts = self._extract_texts(baseline_xml)

        # 轮询等待
        elapsed = 0
        interval = 2
        while elapsed < timeout:
            await asyncio.sleep(interval)
            elapsed += interval

            xml = await self._dump_ui()
            texts = self._extract_texts(xml)

            # 找出新增的文本
            new_texts = [t for t in texts if t not in baseline_texts and len(t) > 10]
            if new_texts:
                # 返回最长的文本（通常是回复内容）
                return max(new_texts, key=len)

        # 超时：返回当前屏幕上的最长文本
        return max(texts, key=len) if texts else ""

    async def _dump_ui(self) -> str:
        """导出当前屏幕的无障碍树（XML）。"""
        # 先 dump 到文件
        await self._run_adb(
            f"adb {self._device_prefix} shell uiautomator dump /sdcard/ui_dump.xml"
        )
        # 读取文件内容
        result = await self._run_adb(
            f"adb {self._device_prefix} shell cat /sdcard/ui_dump.xml"
        )
        return result.stdout

    def _extract_texts(self, xml: str) -> list[str]:
        """从 XML 中提取所有文本节点。"""
        texts = []
        try:
            root = ET.fromstring(xml)
            for elem in root.iter():
                text = elem.get("text", "").strip()
                if text:
                    texts.append(text)
                # 也提取 content-desc
                desc = elem.get("content-desc", "").strip()
                if desc:
                    texts.append(desc)
        except ET.ParseError:
            pass
        return texts

    async def _run_adb(self, cmd: str) -> subprocess.CompletedProcess:
        """执行 ADB 命令。"""
        # 去掉重复的 adb 前缀
        cmd = cmd.replace("adb adb ", "adb ")
        # PILOTV_ADB_BIN 可指向绝对路径：统一替换开头的可执行名，
        # 这样环境变量对 launch/input/dump 所有路径都生效。
        adb = self.adb_bin()
        if adb != "adb" and cmd.startswith("adb "):
            cmd = adb + " " + cmd[4:]
        process = await asyncio.create_subprocess_shell(
            cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await process.communicate()
        return subprocess.CompletedProcess(
            args=cmd,
            returncode=process.returncode,
            stdout=stdout.decode("utf-8", errors="ignore"),
            stderr=stderr.decode("utf-8", errors="ignore"),
        )


# 预定义的 App 配置
ANDROID_APP_PRESETS = {
    "chatgpt": AndroidAppConfig(
        package="com.openai.chatgpt",
        deep_link="chatgpt://new-chat?prompt=",
    ),
    "gemini": AndroidAppConfig(
        package="com.google.android.apps.bard",
        deep_link="https://gemini.google.com/app?q=",
    ),
    "grok": AndroidAppConfig(
        package="ai.x.grok",
        deep_link="grokbot://app/v1/prompt?text=",
    ),
}


# 常见写法/口误都收到预设上。用户口头说 "gmini"（Gemini 的错拼）时
# 不该因为名字没匹配上就退回默认 ChatGPT App —— 那会在平板上一无所获。
_ANDROID_APP_ALIASES = {
    "gmini": "gemini",
    "gemini": "gemini",
    "bard": "gemini",
    "chatgpt": "chatgpt",
    "gpt": "chatgpt",
    "grok": "grok",
}


def get_android_app_config(app_name: str) -> Optional[AndroidAppConfig]:
    """获取预定义的 App 配置。名称大小写不敏感，并兼容 gmini 等常见写法。

    Args:
        app_name: App 名称（chatgpt/gemini/grok/gmini）或包名

    Returns:
        AndroidAppConfig 或 None
    """
    key = str(app_name or "").strip().lower()
    key = _ANDROID_APP_ALIASES.get(key, key)
    if key in ANDROID_APP_PRESETS:
        return ANDROID_APP_PRESETS[key]
    # 如果是包名，返回默认配置
    if "." in key:
        return AndroidAppConfig(package=key)
    return None
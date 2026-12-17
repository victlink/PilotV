"""PilotV A11y Bridge 客户端。

通过 ADB 与设备上的 PilotvA11yService（无障碍服务）通信，替代脆弱的
`uiautomator dump` + 文本 diff 来读取 AI 对话 App 的回复。

设计原则：
  - 纯 ADB 标准通道：广播下发配置/清屏，`adb shell cat` 读结果文件。
  - 服务未安装/未开启/读不到文件时，is_available() 返回 False，
    AndroidAppAdapter 自动回退到旧的 UI dump 路径 —— A11y 是增强，不是硬依赖。
  - 结果文件与协议见 android/a11y-bridge/.../PilotvA11yService.java。
"""
from __future__ import annotations

import asyncio
import json
import time
from dataclasses import dataclass

from android_app_adapter import AndroidAppAdapter, AndroidAppConfig


@dataclass
class A11yConfig:
    """A11y Bridge 的运行配置（由 AndroidAppConfig 的高级字段映射而来）。"""
    target: str = ""                 # 目标 AI App 包名，空 = 宽松采集
    reply_ids: str = ""              # 回复节点 resource-id 片段（逗号分隔）
    done_markers: str = ""           # 生成完毕标记（逗号分隔）
    min_chars: int = 4
    token: str = "pilotv"            # 广播校验密钥（防止别的 App 误触）

    @classmethod
    def from_android_config(cls, cfg: AndroidAppConfig) -> "A11yConfig":
        return cls(
            target=cfg.package or "",
            reply_ids=",".join(cfg.reply_id_parts) if cfg.reply_id_parts else "",
            done_markers=",".join(cfg.done_markers) if cfg.done_markers else "",
            min_chars=cfg.min_reply_chars or 4,
        )


class A11yBridgeClient:
    """通过 ADB 与无障碍服务通信。失败时抛出/返回空，由调用方回退。"""

    # 结果文件路径（服务的 getExternalFilesDir + /pilotv_a11y）
    BASE = "/sdcard/Android/data/com.pilotv.a11ybridge/files/pilotv_a11y"
    REPLY_FILE = f"{BASE}/reply.json"
    STATUS_FILE = f"{BASE}/status.json"

    ACT_CLEAR = "pilotv.a11y.CLEAR"
    ACT_STATUS = "pilotv.a11y.STATUS"
    ACT_CONFIG = "pilotv.a11y.CONFIG"

    def __init__(self, adapter: AndroidAppAdapter, cfg: A11yConfig):
        self.adapter = adapter
        self.cfg = cfg

    def _prefix(self) -> str:
        return self.adapter._device_prefix

    async def _adb(self, shell: str):
        cmd = f"adb {self._prefix()} shell {shell}"
        return await self.adapter._run_adb(cmd)

    async def is_available(self) -> bool:
        """服务是否装了、开了、状态正常。任一不满足回退 UI dump。"""
        # 先查包在不在
        r = await self._adb("pm path com.pilotv.a11ybridge")
        if r.returncode != 0 or "package:" not in (r.stdout or ""):
            return False
        # 读 status.json，确认服务曾经写过状态（说明已开启并运行过）。
        # 不用 `2>/dev/null`：Windows 下经 cmd.exe 执行时该重定向会把整条命令
        # 变成「系统找不到指定的路径」，导致永远读不到（实测踩过）。文件不存在
        # 时 adb shell cat 非零 + 空输出，本身就是我们要的判定。
        r = await self._adb(f"cat {self.STATUS_FILE}")
        if r.returncode != 0:
            return False
        try:
            data = json.loads((r.stdout or "").strip())
            return data.get("status") in ("running", "configured")
        except (json.JSONDecodeError, TypeError):
            return False

    async def clear(self) -> bool:
        """广播 CLEAR 开始新一轮，并顺便下发配置。成功返回 True。"""
        parts = [f"-a {self.ACT_CLEAR}", f"--es token '{self.cfg.token}'"]
        if self.cfg.target:
            parts.append(f"--es target '{self.cfg.target}'")
        if self.cfg.reply_ids:
            parts.append(f"--es reply_ids '{self.cfg.reply_ids}'")
        if self.cfg.done_markers:
            parts.append(f"--es done '{self.cfg.done_markers}'")
        parts.append(f"--es min_chars '{self.cfg.min_chars}'")
        r = await self._adb("am broadcast " + " ".join(parts))
        return r.returncode == 0

    async def read_reply(self, timeout: float, poll: float = 1.0) -> dict:
        """轮询 reply.json，直到 status=done 或超时。

        Returns:
            {"reply": str, "status": str, "quality": str}；读不到返回空 reply。
        """
        deadline = time.monotonic() + timeout
        last = {}
        while time.monotonic() < deadline:
            r = await self._adb(f"cat {self.REPLY_FILE}")
            if r.returncode == 0 and (r.stdout or "").strip():
                try:
                    data = json.loads(r.stdout.strip())
                except (json.JSONDecodeError, TypeError):
                    data = {}
                last = data or last
                if data.get("status") == "done" and data.get("reply"):
                    return {
                        "reply": str(data.get("reply", "")),
                        "status": "done",
                        "quality": "ok",
                    }
            await asyncio.sleep(poll)
        reply = str(last.get("reply", "") or "")
        if not reply:
            return {"reply": "", "status": "empty", "quality": "empty"}
        # 超时但抓到流式文本：按完整性判，交回适配器决定是否采纳。
        quality = "ok" if len(reply) >= self.cfg.min_chars else "suspicious"
        return {"reply": reply, "status": "streaming", "quality": quality}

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
import threading
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from typing import Optional


@dataclass
class AndroidAppConfig:
    """安卓 App 配置。

    选择器/超时字段全部可选：不传就用 AndroidAppAdapter 的类级默认值
    （即 Gemini 那套已实测的选择器）。这样每个 App / 每个成员可以只覆盖
    自己不同的那几项，新增 App 不必再改适配器代码。
    """
    package: str  # 包名，如 com.openai.chatgpt
    deep_link: Optional[str] = None  # Deep Link URL，如 chatgpt://new-chat?prompt=
    device_id: Optional[str] = None  # ADB 设备 ID，None = 第一个设备

    # ---- P0：可按 App / 成员覆盖的选择器与时序 ----
    # “生成完毕”标记：出现任一标记即认定回复生成完成。
    done_markers: Optional[tuple] = None
    # 回复正文节点的 resource-id 片段，优先级从高到低。
    reply_id_parts: Optional[tuple] = None
    # 需要跳过的高频噪声节点 resource-id 片段（a11y 状态等）。
    noise_id_parts: Optional[tuple] = None
    # 免责声明/状态词，出现即不算回复正文。
    boilerplate: Optional[tuple] = None
    # 发送按钮的 content-desc / resource-id 片段。
    send_desc: Optional[tuple] = None
    send_id_parts: Optional[tuple] = None
    # 输入框 class（默认 android.widget.EditText）。
    input_class: str = "android.widget.EditText"
    # 时序（秒）：启动后等待、输入后等待、轮询间隔。
    launch_wait: float = 2.0
    post_input_wait: float = 0.5
    poll_interval: float = 2.0
    # 回复完整性：低于该字符数视为可疑，触发一次重试。
    min_reply_chars: int = 4
    # P1：优先用无障碍服务读回复（服务不可用/读不到会自动回退 UI dump）。
    use_a11y: bool = True
    a11y_token: str = "pilotv"


class AndroidAppAdapter:
    """ADB 安卓 App 适配器。"""

    # ADBKeyboard：ADB 广播输入 Unicode 的专用输入法。中文 prompt 必须先切到它，
    # 否则 `input text` 遇非 ASCII 直接失败；设备没装就只能在 preflight 里提示。
    ADB_KEYBOARD_IME = "com.android.adbkeyboard/.AdbIME"

    # 类级默认值：AndroidAppConfig 的对应字段为 None 时回退到这里（即 Gemini 那套
    # 已实测的选择器）。成员/App 只要覆盖自己不同的项即可，不必改适配器代码。
    _DEFAULT_DONE_MARKERS = ("Gemini 是一款 AI 工具", "回答未必正确无误")
    _DEFAULT_REPLY_ID_PARTS = ("assistant_robin_text", "response_text", "markdown_view")
    _DEFAULT_NOISE_ID_PARTS = ("streaming_status", "a11y", "mode_boundary_note")
    _DEFAULT_BOILERPLATE = (
        "Gemini 是一款 AI 工具", "回答未必正确无误", "Gemini 自动",
        "问问 Gemini", "发送", "麦克风", "输入 @",
    )
    _DEFAULT_SEND_DESC = ("发送", "Send", "send")
    _DEFAULT_SEND_ID_PARTS = ("send_button",)

    # 按设备串行锁：同一台平板同一时刻只能跑一个 send_prompt，否则两个轮次
    # 会同时切输入法/清输入框/输入，文本串台。不同设备互不阻塞。
    # key = device_id（没配则用 "default"），value = asyncio.Lock。
    _DEVICE_LOCKS = {}
    _LOCKS_GUARD = threading.Lock()

    def __init__(self, config: AndroidAppConfig):
        self.config = config
        self._device_prefix = f"-s {config.device_id}" if config.device_id else ""
        self._prev_ime = None  # send_prompt 期间临时切换的输入法，结束要还原
        # 最后一次回复的完整性判定与来源，供编排器写入 delivery metadata。
        self.last_reply_quality = "ok"
        self.last_reply_source = "uidump"

    @classmethod
    def _device_lock(cls, device_id) -> "asyncio.Lock":
        key = device_id or "default"
        with cls._LOCKS_GUARD:
            lock = cls._DEVICE_LOCKS.get(key)
            if lock is None:
                lock = asyncio.Lock()
                cls._DEVICE_LOCKS[key] = lock
            return lock

    def _effective(self, value, default):
        """config 字段有值用它，否则回退到类默认（向后兼容老配置）。"""
        return default if value is None else value

    @property
    def _done_markers(self):
        return self._effective(self.config.done_markers, self._DEFAULT_DONE_MARKERS)

    @property
    def _reply_id_parts(self):
        return self._effective(self.config.reply_id_parts, self._DEFAULT_REPLY_ID_PARTS)

    @property
    def _noise_id_parts(self):
        return self._effective(self.config.noise_id_parts, self._DEFAULT_NOISE_ID_PARTS)

    @property
    def _boilerplate(self):
        return self._effective(self.config.boilerplate, self._DEFAULT_BOILERPLATE)

    @property
    def _send_desc(self):
        return self._effective(self.config.send_desc, self._DEFAULT_SEND_DESC)

    @property
    def _send_id_parts(self):
        return self._effective(self.config.send_id_parts, self._DEFAULT_SEND_ID_PARTS)

    def adb_bin(self) -> str:
        """adb 可执行文件：优先环境变量 PILOTV_ADB_BIN（可写绝对路径），否则 PATH。"""
        return (os.environ.get("PILOTV_ADB_BIN") or "").strip() or "adb"

    async def _switch_to_adb_keyboard(self):
        """记录当前输入法并切到 ADBKeyboard（中文 prompt 需要它）。
        设备没装 ADBKeyboard 时静默跳过 —— 后续广播会失败，由 send_prompt 的
        空回复兜底，preflight 也会提前提示。"""
        r = await self._run_adb(
            f"adb {self._device_prefix} shell settings get secure default_input_method")
        self._prev_ime = (r.stdout or "").strip() or None
        await self._run_adb(
            f"adb {self._device_prefix} shell ime set {self.ADB_KEYBOARD_IME}")

    async def _restore_ime(self):
        """还原 send_prompt 前用户的输入法，不影响平板上的其它使用。"""
        if self._prev_ime and self._prev_ime != self.ADB_KEYBOARD_IME:
            await self._run_adb(
                f"adb {self._device_prefix} shell ime set '{self._prev_ime}'")
            self._prev_ime = None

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
        # 中文 prompt 要靠 ADBKeyboard 输入：设备没装就提前说清楚，
        # 否则 `input text` 遇中文直接失败，最后只看到"无回复"。
        target = self.config.device_id or devices[0]
        proc = subprocess.run(
            [adb, "-s", target, "shell", "pm", "list", "packages",
             "com.android.adbkeyboard"],
            capture_output=True, text=True, timeout=8)
        if "com.android.adbkeyboard" not in (proc.stdout or ""):
            return ("平板缺少 ADBKeyboard 输入法：中文 prompt 无法输入。"
                    "请在平板上安装 ADBKeyboard（com.android.adbkeyboard）"
                    "并启用该输入法后再试。")
        return ""

    async def send_prompt(self, prompt: str, timeout: int = 30) -> str:
        """发送 prompt 并等待回复。

        Args:
            prompt: 要发送的文本
            timeout: 等待回复的超时秒数

        Returns:
            App 的回复文本，失败返回空字符串
        """
        # 同一设备串行：避免两个发言轮次同时操作同一台平板导致输入串台。
        async with self._device_lock(self.config.device_id):
            return await self._send_prompt_locked(prompt, timeout)

    async def _send_prompt_locked(self, prompt: str, timeout: int) -> str:
        """真正的一次发言（已持有设备锁）。"""
        a11y = await self._make_a11y_client()
        try:
            # 1. 启动 App
            await self._launch_app()
            await asyncio.sleep(self.config.launch_wait)  # 等 App 加载

            # 2. 切到 ADBKeyboard：中文 prompt 必须靠它广播输入（末尾 finally 还原）
            await self._switch_to_adb_keyboard()

            # 3. A11y 通道：先告诉服务开始新一轮（清掉上一轮 reply）。
            #    服务不可用就记 None，后面走 UI dump 回退。
            if a11y and await a11y.is_available():
                await a11y.clear()
            else:
                a11y = None

            # 4. 显式把焦点落到输入框：Deep Link 常被系统浏览器/助手拦下，
            #    回来后焦点不一定在输入框。从无障碍树找 EditText 点一下最稳。
            await self._focus_input()

            # 5. 输入 prompt
            await self._input_text(prompt)
            await asyncio.sleep(self.config.post_input_wait)

            # 6. 点击发送按钮（ADBKeyboard 下 Enter 是换行，不能按 Enter）
            await self._press_enter()

            # 7. 等待回复：A11y 优先，读不到就回退 UI dump + 完整性校验重试。
            if a11y is not None:
                result = await a11y.read_reply(timeout)
                if result.get("reply"):
                    self.last_reply_quality = result.get("quality", "ok")
                    self.last_reply_source = "a11y"
                    return result["reply"]
                # A11y 开启了但没读到 → 回退 UI dump（比如服务中途被系统杀掉）

            response = await self._wait_for_response(timeout)
            self.last_reply_source = "uidump"
            return response

        except Exception as exc:
            # 容错：任何异常都返回空字符串，不抛异常
            print(f"[AndroidAppAdapter] 发送失败: {exc}")
            self.last_reply_quality = "error"
            return ""
        finally:
            # 无论成功失败都还原输入法，别把用户的平板留在 ADBKeyboard 上。
            try:
                await self._restore_ime()
            except Exception:
                pass

    async def _make_a11y_client(self):
        """构造 A11y 客户端；开关关闭或构造失败返回 None（走 UI dump）。"""
        if not self.config.use_a11y:
            return None
        try:
            # 延迟导入，避免 a11y_bridge 与适配器循环依赖。
            from a11y_bridge import A11yBridgeClient, A11yConfig
            cfg = A11yConfig.from_android_config(self.config)
            cfg.token = self.config.a11y_token
            return A11yBridgeClient(self, cfg)
        except Exception as exc:
            print(f"[AndroidAppAdapter] A11y 客户端构造失败，回退 UI dump: {exc}")
            return None

    async def _launch_app(self):
        """启动 App 到主界面。

        Gemini 的 https://gemini.google.com/app?q= Deep Link 会被系统浏览器/
        Google Assistant 拦截，经常开不到对话页（实测停在 Assistant 或桌面），
        所以改为**优先按包名 monkey 启动 LAUNCHER Activity**（最稳，实测能进
        对话界面），失败再试 Deep Link，最后兜 am start 已知入口。
        Deep Link 里的 q= 参数 Gemini 本来也忽略，丢了不亏。
        """
        # 1) 按包名启动主 Activity（monkey 会挑 LAUNCHER，绕开被拦截的 Deep Link）
        r = await self._run_adb(
            f"adb {self._device_prefix} shell monkey -p {self.config.package} "
            f"-c android.intent.category.LAUNCHER 1")
        if r.returncode == 0 and "monkey aborted" not in (r.stderr or "").lower():
            return

        # 2) 回退：Deep Link（对 ChatGPT/Grok 这类原生 scheme 有效）
        if self.config.deep_link:
            cmd = (f"adb {self._device_prefix} shell am start "
                   f"-a android.intent.action.VIEW -d '{self.config.deep_link}'")
            result = await self._run_adb(cmd)
            if result.returncode == 0:
                return

        # 3) 最后兜底：显式 MainActivity
        await self._run_adb(
            f"adb {self._device_prefix} shell am start "
            f"-n {self.config.package}/.MainActivity")

    async def _focus_input(self):
        """从无障碍树找到 EditText，点它中心把焦点落到输入框。

        Deep Link 经常被系统浏览器/Google Assistant 拦截（Gemini 的
        https://gemini.google.com/app?q= 就会），App 打开后当前焦点不一定
        在输入框；显式点一下能保证后续 ADB_INPUT_TEXT 广播落到正确位置。
        找不到输入框也不算失败（某些 App 用 WebView 自定义输入），只是跳过。
        """
        xml = await self._dump_ui()
        input_class = re.escape(self.config.input_class)
        m = re.search(
            rf'<node[^>]*class="{input_class}"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"',
            xml)
        if not m:
            return
        x1, y1, x2, y2 = (int(m.group(i)) for i in range(1, 5))
        cx, cy = (x1 + x2) // 2, (y1 + y2) // 2
        await self._run_adb(
            f"adb {self._device_prefix} shell input tap {cx} {cy}")

    async def _input_text(self, text: str):
        """输入文本到当前焦点输入框。

        `adb shell input text` 只吃 ASCII：中文/emoji 会直接抛
        NullPointerException，输入失败但退出码仍是 0，最后只看到"无回复"。
        非 ASCII 一律走 ADBKeyboard 的 ADB_INPUT_TEXT 广播（Unicode 通吃）；
        设备上没装 ADBKeyboard 时回退到 `input text` 的 %s 转义写法。
        """
        # 先清空输入框：ADBKeyboard 广播是"追加"，不清会把上一轮的残留
        # 文本和新 prompt 拼在一起（实测输入框里出现"旧句新句"串起来的脏数据）。
        # 光标移到末尾后连发 DEL（keycode 67），200 次足够覆盖任何正常输入。
        await self._run_adb(
            f"adb {self._device_prefix} shell input keyevent KEYCODE_MOVE_END")
        await self._run_adb(
            f"adb {self._device_prefix} shell input keyevent "
            + " ".join(["67"] * 200))

        # 纯 ASCII：沿用最通用的 input text（空格 %s、单引号转义）。
        if text.isascii():
            escaped = text.replace(" ", "%s").replace("'", "\\'")
            cmd = f"adb {self._device_prefix} shell input text '{escaped}'"
            await self._run_adb(cmd)
            return

        # 非 ASCII（中文 prompt 的典型情况）：用 ADBKeyboard 广播原文。
        # --es msg 里的文本用 base64 传递，避开 shell 引号/空格的转义地狱。
        import base64
        b64 = base64.b64encode(text.encode("utf-8")).decode("ascii")
        cmd = (f"adb {self._device_prefix} shell am broadcast "
               f"-a ADB_INPUT_B64 --es msg '{b64}'")
        result = await self._run_adb(cmd)
        # 新版 ADBKeyboard 认 ADB_INPUT_TEXT + --es msg（直接 Unicode），
        # 但 shell 单引号里的中文/引号易碎，仅当 B64 广播明显失败时才兜。
        if result.returncode != 0 and "'" not in text:
            cmd = (f"adb {self._device_prefix} shell am broadcast "
                   f"-a ADB_INPUT_TEXT --es msg '{text}'")
            await self._run_adb(cmd)

    async def _press_enter(self):
        """提交输入：优先点 UI 上 content-desc=发送 的按钮，回退按 Enter（keycode 66）。

        为什么不能只按 Enter：ADBKeyboard 输入法下 keyevent 66 被当成"换行"
        插进输入框（实测文本尾部多出 &#10;），消息根本发不出去。Gemini 这类
        App 有一个明确的发送按钮（content-desc="发送"），点它才真的提交。
        找不到发送按钮时（ChatGPT 等按 Enter 提交的 App）仍回退 keyevent 66。
        """
        xml = await self._dump_ui()
        # content-desc 或 resource-id 里带 send/发送 的可点击节点；
        # 从命中的整段 node 里再抠 bounds（避免捕获组错位）。
        desc_alt = "|".join(re.escape(d) for d in self._send_desc)
        id_alt = "|".join(re.escape(p) for p in self._send_id_parts)
        node = None
        for pattern in (
            rf'<node[^>]*content-desc="(?:{desc_alt})"[^>]*/>',
            rf'<node[^>]*resource-id="[^"]*(?:{id_alt})[^"]*"[^>]*/>',
        ):
            m = re.search(pattern, xml, re.IGNORECASE)
            if m:
                node = m.group(0)
                break
        if node:
            bounds = re.search(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]', node)
            if bounds:
                x1, y1, x2, y2 = (int(bounds.group(i)) for i in range(1, 5))
                await self._run_adb(
                    f"adb {self._device_prefix} shell input tap "
                    f"{(x1 + x2) // 2} {(y1 + y2) // 2}")
                return
        # 回退：Enter（对按 Enter 提交的 App 有效）
        await self._run_adb(
            f"adb {self._device_prefix} shell input keyevent 66")

    # Gemini/助手在回复下方附加的免责声明/状态词，不算回复正文。
    # 运行时用 self._boilerplate（config 可覆盖）；保留类属性供文档/测试引用。
    _BOILERPLATE = _DEFAULT_BOILERPLATE

    def _is_boilerplate(self, text: str) -> bool:
        t = text.strip()
        if not t or any(b in t for b in self._boilerplate) or t.startswith("&#"):
            return True
        # 状态栏时间/日期会随分钟跳动，每次 dump 都是"新增文本"，
        # 但它绝不是 App 的回复（实测被误当成回复返回过 "16:45"）。
        if re.fullmatch(r'\d{1,2}:\d{2}(:\d{2})?', t):
            return True
        if re.fullmatch(r'\d{1,2}[-/.]\d{1,2}([-/.]\d{2,4})?', t):
            return True
        return False

    # Gemini 只在**回复生成完成后**才显示这句免责声明，是可靠的"生成完毕"信号。
    # 运行时用 self._done_markers（config 可覆盖）。
    _DONE_MARKERS = _DEFAULT_DONE_MARKERS

    async def _wait_for_response(self, timeout: int) -> str:
        """轮询等待回复：直到出现"生成完毕"信号或候选文本连续两轮稳定。

        两个现实坑：
          · Gemini 回复是一段段流式吐出的，抓早了只拿到半句；
          · 发送后界面会切换/刷新，状态栏时间、黄历卡片等无关文本会变成
            "新增文本"，抓早了就返回"16:45"这种垃圾（实测踩过）。
        所以：要么等到免责声明出现（生成完成），要么候选文本连续两轮不变
        （界面稳定），才认定它是回复。
        """
        # 完整流程 = 收集候选 → 完整性校验；可疑时再 dump 一次重试（P0）。
        # 重试仍可疑就照常返回，但把 last_reply_quality 标成 suspicious，
        # 编排器会写进 delivery metadata，便于事后识别不可信回复。
        response = await self._collect_response(timeout)
        self.last_reply_quality = self._assess_quality(response)
        if self.last_reply_quality == "suspicious":
            await asyncio.sleep(self.config.poll_interval)
            retry = await self._collect_response(max(2, timeout // 2))
            quality = self._assess_quality(retry)
            if quality == "ok" or len(retry) > len(response):
                response, self.last_reply_quality = retry, quality
        return response

    def _assess_quality(self, text: str) -> str:
        """回复完整性判定：太短 / 纯标点 / 像状态词 都视为 suspicious。"""
        t = (text or "").strip()
        if not t:
            return "empty"
        if len(t) < self.config.min_reply_chars:
            return "suspicious"
        # 纯数字/标点/单字应答（"嗯""好""ok"）也可能是一次误抓，但不是错误：
        # 只标记不给阈值以下的短答案一票否决，交给调用方按 metadata 判断。
        if re.fullmatch(r'[\W_]+', t, re.UNICODE):
            return "suspicious"
        return "ok"

    async def _collect_response(self, timeout: int) -> str:
        """单轮收集：等待完成信号或候选稳定，返回候选文本。"""
        baseline_xml = await self._dump_ui()
        baseline_texts = self._extract_texts(baseline_xml)
        texts = list(baseline_texts)  # 兜底：timeout<=0 或一次都没轮询时也有值
        last_candidate = None
        stable_count = 0

        elapsed = 0
        interval = self.config.poll_interval
        while elapsed < timeout:
            await asyncio.sleep(interval)
            elapsed += interval

            xml = await self._dump_ui()
            texts = self._extract_texts(xml)
            done = any(any(m in t for m in self._done_markers) for t in texts)

            new_texts = [t for t in texts
                         if t not in baseline_texts and not self._is_boilerplate(t)]
            candidate = new_texts[-1] if new_texts else None

            if done:
                # 生成完成：优先取"回复正文"节点（Gemini 的 assistant_robin_text），
                # 它比"最后一条新增文本"精确得多（后者可能是 TTS 按钮/TTS 状态）。
                reply = self._extract_reply_text(xml)
                if reply or candidate:
                    return reply or candidate
            elif candidate:
                # 无完成信号（其它 App）时，要求候选连续两轮一致才算稳定。
                if candidate == last_candidate:
                    stable_count += 1
                    if stable_count >= 2:
                        return candidate
                else:
                    stable_count = 0
                    last_candidate = candidate

        # 超时：取最后一条非免责声明文本；再不行退回最长的。
        clean = [t for t in texts if not self._is_boilerplate(t)]
        return (clean[-1] if clean else (max(texts, key=len) if texts else ""))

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

    # 无障碍辅助节点（流式状态、按钮描述）会被 _extract_texts 当成正文，
    # 实测 content-desc="Response complete" 被误回注成 App 的回复。按
    # resource-id 直接跳过这类 1x1 像素的状态节点。
    # 运行时用 self._noise_id_parts（config 可覆盖）。
    _NOISE_ID_PARTS = _DEFAULT_NOISE_ID_PARTS

    def _extract_texts(self, xml: str) -> list[str]:
        """从 XML 中提取所有文本节点（跳过辅助状态节点）。"""
        texts = []
        try:
            root = ET.fromstring(xml)
            for elem in root.iter():
                rid = elem.get("resource-id", "") or ""
                if any(part in rid for part in self._noise_id_parts):
                    continue
                text = elem.get("text", "").strip()
                if text:
                    texts.append(text)
                desc = elem.get("content-desc", "").strip()
                if desc:
                    texts.append(desc)
        except ET.ParseError:
            pass
        return texts

    # Gemini 的回复正文节点（实测 resource-id），按其取值最可靠；
    # 其它 App 没有这个 id 时回退到通用的"新增文本"策略。
    # 运行时用 self._reply_id_parts（config 可覆盖）。
    _REPLY_ID_PARTS = _DEFAULT_REPLY_ID_PARTS

    def _extract_reply_text(self, xml: str) -> str:
        """优先从"回复正文"节点取文本，取不到返回空串。"""
        try:
            root = ET.fromstring(xml)
            for elem in root.iter():
                rid = elem.get("resource-id", "") or ""
                if any(part in rid for part in self._reply_id_parts):
                    text = elem.get("text", "").strip()
                    if text and not self._is_boilerplate(text):
                        return text
        except ET.ParseError:
            pass
        return ""

    async def _run_adb(self, cmd: str) -> subprocess.CompletedProcess:
        """执行 ADB 命令。"""
        # 去掉重复的 adb 前缀
        cmd = cmd.replace("adb adb ", "adb ")
        # PILOTV_ADB_BIN 可指向绝对路径：统一替换开头的可执行名，
        # 这样环境变量对 launch/input/dump 所有路径都生效。
        # 必须加引号：Windows 下 LOCALAPPDATA 拼出的路径是
        # C:\Users\...\AppData\Local/Android/platform-tools/adb.exe（混合分隔符），
        # 不加引号时 create_subprocess_shell 经 cmd.exe 会把它当成多条命令拆开，
        # 报「系统找不到指定的路径」，所有 ADB 命令静默失效（实测踩过）。
        adb = self.adb_bin()
        if adb != "adb" and cmd.startswith("adb "):
            quoted = f'"{adb}"' if not (adb.startswith('"') and adb.endswith('"')) else adb
            cmd = quoted + " " + cmd[4:]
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
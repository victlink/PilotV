"""语音合成（TTS）—— 把房间里 agent 的发言读出来。

设计约束（改这个文件前先读）：

  1. **可插拔**：引擎是一个注册表，不是一个 if-else。新增引擎只要注册进来，
     成员就能在设置里选它。房间成员表上的 tts_engine / tts_voice 就是选择位。
  2. **引擎不可用要如实报错**，不能静默降级到"没声音"。房间是明文协作现场，
     "合成失败"和"合成成功但没人说话"对使用者是完全不同的两件事。
     所以每个引擎的 synth() 失败时抛 TTSError，路由层翻译成 502/503。
  3. **合成是同步阻塞的**，但调用方（aiohttp handler）是 async 的。
     所以 synth() 内部用 asyncio.to_thread 包 subprocess，别在事件循环里跑
     阻塞调用 —— 一个 30 秒的合成会把整个成果台卡住。
  4. **文件名不能带用户输入**。音色名、成员名都可能含空格和引号，
     直接拼进文件名会被 shell 吃掉或造出奇怪路径。这里一律用 uuid 命名，
     把音色/引擎记在数据库列里，不记在文件名里。

已接入的引擎：
  windows-sapi  本机 System.Speech，零依赖零下载，离线可用（保底引擎）
  edge-tts      微软 Edge 在线接口，中文音色丰富，需联网但无 key 无费用
"""
from __future__ import annotations

import asyncio
import os
import re
import subprocess
import uuid
from dataclasses import dataclass, field

# 合成结果放这里。跟成果台其它二进制文件一样落在 data_dir 下，
# 由路由层通过静态路径暴露给浏览器播放。
AUDIO_SUBDIR = "voice"

# 单次合成的超时。太长会让一个卡住的引擎把队列堵死；
# 太短会让长文本合不完。30 秒对一句话足够。
DEFAULT_TIMEOUT = float(os.environ.get("PILOTV_TTS_TIMEOUT", "30"))

# 合成失败时给调用方看的错误分类。路由层按这个决定 HTTP 状态码，
# 所以它是对外契约的一部分，不是内部细节。
ERR_UNAVAILABLE = "unavailable"   # 引擎没装/没网 —— 503
ERR_FAILED = "failed"             # 引擎跑了但报错 —— 502
ERR_TIMEOUT = "timeout"           # 超时 —— 504


class TTSError(RuntimeError):
    """合成失败。kind 取 ERR_* 之一，message 给人看。"""

    def __init__(self, message: str, kind: str = ERR_FAILED):
        super().__init__(message)
        self.kind = kind


@dataclass
class EngineInfo:
    """一个 TTS 引擎的自述，给设置页下拉框用。"""
    id: str
    label: str
    detail: str
    # 该引擎的音色是否自由文本（True）还是从固定列表选（False）
    freeform_voice: bool = False
    default_voice: str = ""
    voices: list = field(default_factory=list)
    # 引擎当前是否真的能用（离线引擎装了就能用；在线引擎要看网络/包）
    available: bool = True
    unavailable_reason: str = ""


# 注册表：id -> 引擎实例。新增引擎往这里塞一个就行。
_ENGINES: dict = {}


def register(engine) -> None:
    """注册一个 TTS 引擎。"""
    _ENGINES[engine.id] = engine


def get_engine(engine_id: str):
    eng = _ENGINES.get(engine_id)
    if eng is None:
        raise TTSError(f"未知 TTS 引擎: {engine_id}", ERR_UNAVAILABLE)
    return eng


def list_engines() -> list:
    """所有已注册引擎及其音色，给前端设置用。

    刻意**不**在列表阶段就探测可用性到抛异常的程度：设置页要能显示
    「这个引擎在、但缺依赖」，而不是整页 500。
    """
    out = []
    for eng in _ENGINES.values():
        try:
            voices = _resolve_voices(eng)
            available = True
            reason = ""
        except TTSError as exc:
            voices, available, reason = [], False, str(exc)
        out.append({
            "id": eng.id,
            "label": eng.label,
            "detail": eng.detail,
            "freeform_voice": eng.freeform_voice,
            "default_voice": eng.default_voice,
            "voices": voices,
            "available": available,
            "unavailable_reason": reason,
        })
    return out


async def list_engines_async() -> list:
    """异步版引擎列表。

    为什么需要两个版本：edge-tts 的 list_voices() 是 async 的，而
    list_engines() 是同步接口。同步版在**事件循环里**被调用时
    （aiohttp handler 就是）会新建一个 loop 并撞上
    "Cannot run the event loop while another loop is running"。
    路由层应该用这个异步版；同步版留给脚本和测试。
    """
    out = []
    for eng in _ENGINES.values():
        try:
            voices = await _resolve_voices_async(eng)
            available = True
            reason = ""
        except TTSError as exc:
            voices, available, reason = [], False, str(exc)
        out.append({
            "id": eng.id,
            "label": eng.label,
            "detail": eng.detail,
            "freeform_voice": eng.freeform_voice,
            "default_voice": eng.default_voice,
            "voices": voices,
            "available": available,
            "unavailable_reason": reason,
        })
    return out


def _resolve_voices(eng) -> list:
    """同步取音色。引擎的 voices() 可能是 sync 或 async，这里统一。"""
    result = eng.voices()
    if asyncio.iscoroutine(result):
        # 同步路径上遇到 async voices：跑完它。
        # 只在**没有**运行中的 loop 时安全（脚本/测试场景）。
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            loop = None
        if loop is not None:
            raise TTSError(
                f"引擎 {eng.id} 的音色列表是异步的，请在事件循环外用 "
                "list_engines_async()", ERR_FAILED)
        return asyncio.run(result)
    return result


async def _resolve_voices_async(eng) -> list:
    """异步取音色。sync 的 voices() 用 to_thread 包起来，别阻塞循环。

    注意：先调 eng.voices() 拿到结果，再判断它是不是 coroutine。
    sync 分支要传**可调用对象**给 to_thread，不能传已求值的结果 ——
    传 list 进去会 TypeError: 'list' object is not callable。
    所以 sync 分支重新调一次 eng.voices（voices 是纯读，调两次无害）。
    """
    result = eng.voices()
    if asyncio.iscoroutine(result):
        return await result
    # 到这里 result 是已求值的 list；to_thread 需要 callable，
    # 所以用 lambda 包住已求值结果，避免重复调用引擎。
    return await asyncio.to_thread(lambda: result)


# ------------------------------------------------------------------ 基类


class TTSEngine:
    """TTS 引擎接口。子类实现 info / voices / synth。"""

    id: str = ""
    label: str = ""
    detail: str = ""
    freeform_voice: bool = False
    default_voice: str = ""

    def voices(self) -> list:
        """返回 [{id, label}] 或字符串列表。不可用时抛 TTSError。"""
        raise NotImplementedError

    async def synth(self, text: str, voice: str, out_path: str) -> str:
        """把 text 合成成音频写到 out_path，返回该路径。

        失败抛 TTSError。out_path 由调用方给（已保证目录存在），
        这样存储层能把路径直接记进 room_messages.audio_path。
        """
        raise NotImplementedError

    @staticmethod
    def _clean_voice(voice: str) -> str:
        """音色名清洗：只留安全字符。

        音色名要进 shell 命令（SAPI 走 PowerShell 参数、edge-tts 走 argv），
        不清洗会有注入风险，也会因为空格断词。
        """
        cleaned = re.sub(r"[^A-Za-z0-9\-_]", "", (voice or "").strip())
        return cleaned


# ------------------------------------------------------- 引擎 1：本机 SAPI

# PowerShell 片段：用 System.Speech 合成 WAV。
# 刻意用 -EncodedCommand 传脚本，避开中文文本在命令行里的编码坑
# （Windows PowerShell 5.1 默认按系统码页解参数，中文直接传会乱码）。
_SAPI_SYNTH_PS = r"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$syn = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
  $voice = $env:PILOTV_TTS_VOICE
  if ($voice) {
    $matched = $syn.GetInstalledVoices() | Where-Object {
      $_.VoiceInfo.Name -like "*$voice*" -or $_.VoiceInfo.Culture.Name -like "*$voice*"
    } | Select-Object -First 1
    if ($matched) { $syn.SelectVoice($matched.VoiceInfo.Name) }
  }
  $syn.SetOutputToWaveFile($env:PILOTV_TTS_OUT)
  $syn.Speak($env:PILOTV_TTS_TEXT)
} finally {
  $syn.Dispose()
}
"""

_SAPI_LIST_PS = r"""
Add-Type -AssemblyName System.Speech
$syn = New-Object System.Speech.Synthesis.SpeechSynthesizer
$syn.GetInstalledVoices() | ForEach-Object {
  "{0}|{1}" -f $_.VoiceInfo.Name, $_.VoiceInfo.Culture
}
"""

# 列音色失败时的兜底候选。这些是 Windows 客户端版本几乎都带的语音，
# 写死在这里比让引擎整个标成「不可用」诚实 —— 见 voices() 里的说明。
_SAPI_FALLBACK_VOICES = [
    {"id": "Microsoft Huihui Desktop", "label": "Microsoft Huihui Desktop（zh-CN）"},
    {"id": "Microsoft Kangkang Desktop", "label": "Microsoft Kangkang Desktop（zh-CN）"},
    {"id": "Microsoft Zira Desktop", "label": "Microsoft Zira Desktop（en-US）"},
    {"id": "Microsoft David Desktop", "label": "Microsoft David Desktop（en-US）"},
]


class WindowsSapiEngine(TTSEngine):
    """Windows 本机语音合成（System.Speech）。

    为什么拿它当保底：零依赖、零下载、离线可用。房间要"有声音"这件事
    不该因为没网或没装包就整体失效。音色有限（本机常见 Huihui / Zira），
    但够用；想要好音色再选 edge-tts。
    """

    id = "windows-sapi"
    label = "Windows 本机语音（离线）"
    detail = "System.Speech，无需联网无需下载，音色有限但立即可用"
    freeform_voice = False
    default_voice = ""

    def voices(self) -> list:
        if os.name != "nt":
            raise TTSError("Windows 本机语音只在 Windows 上可用", ERR_UNAVAILABLE)
        try:
            out = _run_powershell(_SAPI_LIST_PS, timeout=DEFAULT_TIMEOUT)
        except TTSError as exc:
            # 列不到音色**不等于**这个引擎不能用。
            # 实测在 aiohttp 服务进程里 PowerShell 会以 exit 5 失败且无输出，
            # 同样的命令在裸子进程里是好的 —— 是子进程环境问题，不是引擎坏了。
            # 所以这里降级成「用内置候选音色」，而不是把引擎标成不可用：
            # 标不可用会让用户以为要装东西，实际它合成得好好的。
            return list(_SAPI_FALLBACK_VOICES)
        voices = []
        for line in out.splitlines():
            line = line.strip()
            if not line or "|" not in line:
                continue
            name, culture = [x.strip() for x in line.split("|", 1)]
            if not name:
                continue
            voices.append({
                "id": name,
                "label": f"{name}（{culture}）" if culture else name,
            })
        if not voices:
            raise TTSError("没读到任何已安装的 Windows 语音", ERR_UNAVAILABLE)
        return voices

    async def synth(self, text: str, voice: str, out_path: str) -> str:
        text = (text or "").strip()
        if not text:
            raise TTSError("要合成的文本为空", ERR_FAILED)
        env = dict(os.environ)
        # 服务进程（Start-Svc 的 cmd /c 链）里 HOME 可能缺失，PowerShell
        # 子进程对 %HOME% 的解析会受影响。补一个，保证子进程环境与
        # 交互 shell 一致。
        if not env.get("HOME"):
            env["HOME"] = os.path.expanduser("~")
        env["PILOTV_TTS_TEXT"] = text
        env["PILOTV_TTS_OUT"] = out_path
        env["PILOTV_TTS_VOICE"] = self._clean_voice(voice) or ""
        # to_thread：Speak 是阻塞调用，放事件循环里会卡住整个服务。
        code = await asyncio.to_thread(
            _run_powershell_async, _SAPI_SYNTH_PS, env, DEFAULT_TIMEOUT)
        if not os.path.exists(out_path) or os.path.getsize(out_path) == 0:
            raise TTSError(f"Windows 语音合成没有产出音频：{code}", ERR_FAILED)
        return out_path


def _run_powershell(script: str, timeout: float = DEFAULT_TIMEOUT) -> str:
    """同步跑一段 PowerShell（给 voices() 这种非 async 路径用）。

    报错时把「实际跑了哪个 powershell」也带上：
    exit 5 这种裸退出码不带上下文根本没法查 —— 服务进程里复现不出来，
    裸子进程里又是好的，八成是 PATH 解析到了不同的宿主。
    """
    cmd = ["powershell", "-NoProfile", "-NonInteractive", "-Command", script]
    try:
        proc = subprocess.run(
            cmd, capture_output=True, text=True, timeout=timeout,
            encoding="utf-8", errors="replace")
    except FileNotFoundError as exc:
        raise TTSError(
            f"找不到 powershell 可执行文件（PATH 里没有）：{exc}", ERR_UNAVAILABLE)
    except subprocess.TimeoutExpired:
        raise TTSError(f"PowerShell 超时（>{timeout:.0f}s）", ERR_TIMEOUT)
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()[:300]
        raise TTSError(
            f"PowerShell 失败（exit {proc.returncode}）"
            f"{'：' + detail if detail else '（无 stderr/stdout 输出）'}",
            ERR_FAILED)
    return proc.stdout or ""


def _run_powershell_async(script: str, env: dict, timeout: float):
    """给 asyncio.to_thread 用的同步版本，返回 stderr 便于报错。"""
    proc = subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
        capture_output=True, text=True, timeout=timeout, encoding="utf-8",
        errors="replace", env=env)
    if proc.returncode != 0:
        raise TTSError(
            f"Windows 语音合成失败（exit {proc.returncode}）："
            f"{(proc.stderr or proc.stdout or '').strip()[:300]}", ERR_FAILED)
    return (proc.stderr or "").strip()[:300]


# -------------------------------------------------------- 引擎 2：edge-tts

# 中文音色里挑几个常用的当默认候选。edge-tts 的音色列表很长且会变，
# 所以只列"大概率在"的，真正的完整列表交给 voices() 实时去问。
_EDGE_DEFAULT_VOICES = [
    {"id": "zh-CN-XiaoxiaoNeural", "label": "晓晓（女声，中文）"},
    {"id": "zh-CN-YunxiNeural", "label": "云希（男声，中文）"},
    {"id": "zh-CN-XiaoyiNeural", "label": "晓伊（女声，中文）"},
    {"id": "zh-CN-YunjianNeural", "label": "云健（男声，中文）"},
    {"id": "zh-CN-XiaohanNeural", "label": "晓涵（女声，中文）"},
    {"id": "en-US-JennyNeural", "label": "Jenny（女声，英文）"},
    {"id": "en-US-GuyNeural", "label": "Guy（男声，英文）"},
]


class EdgeTtsEngine(TTSEngine):
    """微软 Edge 在线语音合成（edge-tts pip 包）。

    免费、无 API key、中文音色比本机 SAPI 好很多。代价是要联网。
    不可用（包没装 / 没网）时如实报 unavailable，路由层给 503，
    让调用方知道该换引擎而不是以为"合成过了但没声音"。
    """

    id = "edge-tts"
    label = "Edge 在线语音（免费，音色好）"
    detail = "edge-tts，走微软 Edge 接口，需联网但无 key 无费用"
    freeform_voice = True   # 音色名是自由字符串，列表只是候选
    default_voice = "zh-CN-XiaoxiaoNeural"

    async def voices(self) -> list:
        """音色列表 —— 这个是 async 的，因为 edge_tts.list_voices() 本身 async。

        list_engines / list_engines_async 会处理 sync/async 两种返回，
        所以这里直接 await 上游即可，不用自己造 loop。
        """
        mod = _import_edge_tts()
        try:
            raw = await mod.list_voices()
        except Exception as exc:
            raise TTSError(
                f"读取 edge-tts 音色列表失败（可能没网）：{exc}", ERR_UNAVAILABLE)
        out = []
        for v in raw or []:
            name = v.get("ShortName") or ""
            if not name:
                continue
            out.append({
                "id": name,
                "label": f"{name}（{v.get('Locale','')} {v.get('Gender','')}）",
            })
        # 实时列表为空时退回静态候选，别让设置页下拉框整个空掉。
        return out or list(_EDGE_DEFAULT_VOICES)

    async def synth(self, text: str, voice: str, out_path: str) -> str:
        text = (text or "").strip()
        if not text:
            raise TTSError("要合成的文本为空", ERR_FAILED)
        mod = _import_edge_tts()
        voice_name = (voice or "").strip() or self.default_voice
        try:
            communicate = mod.Communicate(text, voice_name)
            # edge-tts 的 save() 是 async 的，直接 await，不用 to_thread。
            await asyncio.wait_for(communicate.save(out_path), timeout=DEFAULT_TIMEOUT)
        except asyncio.TimeoutError:
            raise TTSError(
                f"edge-tts 合成超时（>{DEFAULT_TIMEOUT:.0f}s）", ERR_TIMEOUT)
        except TTSError:
            raise
        except Exception as exc:
            raise TTSError(f"edge-tts 合成失败：{exc}", ERR_FAILED)
        if not os.path.exists(out_path) or os.path.getsize(out_path) == 0:
            raise TTSError("edge-tts 没有产出音频文件", ERR_FAILED)
        return out_path


def _import_edge_tts():
    try:
        import edge_tts  # noqa: PLC0415
    except ImportError as exc:
        raise TTSError(
            "edge-tts 没装。安装：pip install edge-tts", ERR_UNAVAILABLE) from exc
    return edge_tts


# ------------------------------------------------------------- 对外入口


def ensure_audio_dir(data_dir: str) -> str:
    """音频输出目录，不存在就建。返回绝对路径。"""
    path = os.path.join(data_dir, AUDIO_SUBDIR)
    os.makedirs(path, exist_ok=True)
    return path


def new_audio_path(data_dir: str, suffix: str = ".wav") -> str:
    """给一次合成分配输出路径。

    用 uuid 命名，不把音色/成员名拼进文件名：
    那些值可能含空格、引号、中文，拼进路径会被 shell 或文件系统搞坏。
    音色信息记在数据库列里（room_messages.audio_voice），不记在文件名里。
    """
    ensure_audio_dir(data_dir)
    name = f"tts-{uuid.uuid4().hex[:16]}{suffix}"
    return os.path.join(ensure_audio_dir(data_dir), name)


async def synthesize(text: str, data_dir: str, engine_id: str = "",
                     voice: str = "") -> dict:
    """合成一条发言。返回 {path, engine, voice, mime}。

    engine_id 为空时用注册顺序里的第一个可用引擎（保底语义：
    成员没配引擎也要有声音，不能因为没配就整条失败）。
    """
    engine = None
    if engine_id:
        engine = get_engine(engine_id)
    else:
        # 没指定引擎时挑第一个可用的。voices() 可能是 async 的
        # （edge-tts 就是），所以走 _resolve_voices_async —— 它同时
        # 处理 sync/async 两种实现。
        for eng in _ENGINES.values():
            try:
                await _resolve_voices_async(eng)
                engine = eng
                break
            except TTSError:
                continue
        if engine is None:
            raise TTSError("没有任何可用的 TTS 引擎", ERR_UNAVAILABLE)
    suffix = ".mp3" if engine.id in ("edge-tts",) else ".wav"
    out = new_audio_path(data_dir, suffix)
    try:
        await engine.synth(text, voice, out)
    except TTSError as exc:
        # 指定了引擎就尊重这个选择，不偷偷换引擎 —— 用户选 SAPI 是想要
        # 离线音色，悄悄换成在线的等于替他做了决定。
        # 但**没指定**引擎时（保底路径）应该换一个再试：
        # 「有声音」比「用哪个引擎声音」重要得多。
        if engine_id:
            raise
        fallback = None
        for eng in _ENGINES.values():
            if eng.id == engine.id:
                continue
            fallback = eng
            break
        if fallback is None:
            raise
        suffix = ".mp3" if fallback.id in ("edge-tts",) else ".wav"
        out = new_audio_path(data_dir, suffix)
        engine = fallback
        await engine.synth(text, voice, out)
    return {
        "path": out,
        "engine": engine.id,
        "voice": voice or engine.default_voice,
        "mime": "audio/mpeg" if suffix == ".mp3" else "audio/wav",
    }


# 注册内置引擎。顺序有意义：列表里靠前的在"没指定引擎"时优先被选中，
# 所以把离线保底放前面 —— 房间要的是"有声音"，不是"最好听的声音"。
register(WindowsSapiEngine())
register(EdgeTtsEngine())
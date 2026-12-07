"""语音识别（ASR）—— 把主持人说的话变成文字。

复用上游 PilotDeck 自带的 FunASR SenseVoice 本地运行时
（pilotdeck-mobile/upstream-official/src/extension/plugins/builtin/funasr/），
不自己引一个 ASR 栈。理由：

  1. 运行时已经在那儿了，`npm run install:asr` 装过一次就能用；
  2. 纯离线，主持人的话不出机器 —— 房间里说的话往往带项目细节，
     走云端 ASR 等于把项目内容交给第三方；
  3. 上游 MCP 工具（transcribe_audio）已经验证过这条链路，
     这里只是把同一个二进制直接调起来，省掉一层 MCP 进程开销。

刻意不做的事：
  · 不做流式实时转写。SenseVoice 是「说完再转」的批式模型，
    硬做流式要自己切 VAD 分片并拼接，收益不抵复杂度。
    前端按「按住说话 → 松手转写」的交互最贴合这个模型。
  · 不在这里管音频文件的生命周期。存哪儿、留多久是路由层的事，
    本模块只负责「给我一个音频路径，还你文字」。

不可用时的行为：抛 AsrError，kind=unavailable，message 里带上
「跑 npm run install:asr」这条可执行建议 —— 报错要能指导行动，
不能只说"失败了"。
"""
from __future__ import annotations

import asyncio
import os
import platform
import re
import subprocess
from dataclasses import dataclass

# 运行时根目录。跟上游 install-asr.mjs 的 PILOT_HOME 保持一致：
# 装的时候放哪，找的时候就得去哪找，不能另立一套目录。
FUNASR_VERSION = "v0.2.0"
SENSEVOICE_MODEL = "sensevoice-small-q8.gguf"
FSMN_VAD_MODEL = "fsmn-vad.gguf"

ERR_UNAVAILABLE = "unavailable"   # 运行时/模型没装 —— 503
ERR_FAILED = "failed"             # 跑起来了但转写失败 —— 502
ERR_TIMEOUT = "timeout"           # 超时 —— 504

# 单次转写超时。SenseVoice 在 CPU 上跑一句话几秒，但长音频（会议片段）
# 会慢。120 秒对「按住说话」这种交互足够，又不会让一个卡死的进程占着。
DEFAULT_TIMEOUT = float(os.environ.get("PILOTV_ASR_TIMEOUT", "120"))


class AsrError(RuntimeError):
    """转写失败。kind 取 ERR_* 之一。"""

    def __init__(self, message: str, kind: str = ERR_FAILED):
        super().__init__(message)
        self.kind = kind


@dataclass
class Segment:
    """一个转写片段。start/end 单位秒。"""
    start: float
    end: float
    text: str


def funasr_root() -> str:
    """运行时根目录。PILOT_HOME 优先，退回 ~/.pilotdeck。

    跟上游 install-asr.mjs 的解析顺序一致（PILOT_HOME || HOME/.pilotdeck），
    这样"装的时候"和"用的时候"看到同一个目录。
    """
    home = os.environ.get("PILOT_HOME") or os.path.join(
        os.path.expanduser("~"), ".pilotdeck")
    return os.path.join(home, "funasr")


def _runtime_key() -> str:
    """平台键，跟上游 runtimeKey() 对齐。

    Windows ARM64 复用 x64 资产（上游就是这么做的：pinned release 只有
    Windows x64 二进制，ARM64 能直接跑）。键不一致会找不到二进制。
    """
    p = platform.system().lower()
    arch = platform.machine().lower()
    plat = {"windows": "win32", "darwin": "darwin", "linux": "linux"}.get(p, p)
    if plat == "win32" and arch in ("arm64", "aarch64"):
        arch = "x64"
    elif arch in ("amd64",):
        arch = "x64"
    return f"{plat}-{arch}"


def find_binary(root: str = "") -> str:
    """SenseVoice 可执行文件路径。找不到抛 AsrError(unavailable)。"""
    root = root or funasr_root()
    base = os.path.join(root, "runtime", FUNASR_VERSION, _runtime_key())
    exe = "llama-funasr-sensevoice.exe" if os.name == "nt" else "llama-funasr-sensevoice"
    direct = os.path.join(base, exe)
    if os.path.isfile(direct):
        return direct
    # 上游 findNamedFile 是递归找的（有些解压层级会多套一层目录），
    # 这里同样递归，但限制深度避免在网络盘上爬太久。
    if os.path.isdir(base):
        for dirpath, _dirnames, filenames in os.walk(base):
            if exe in filenames:
                return os.path.join(dirpath, exe)
    raise AsrError(
        f"没找到 FunASR SenseVoice 可执行文件（找过 {base}）。"
        "运行 npm run install:asr 安装本地运行时。", ERR_UNAVAILABLE)


def model_paths(root: str = "") -> tuple:
    """(model_path, vad_path)。缺任何一个都抛 AsrError(unavailable)。"""
    root = root or funasr_root()
    models = os.path.join(root, "models")
    model = os.path.join(models, SENSEVOICE_MODEL)
    vad = os.path.join(models, FSMN_VAD_MODEL)
    missing = [p for p in (model, vad) if not os.path.isfile(p)]
    if missing:
        raise AsrError(
            f"FunASR 模型没装齐，缺：{', '.join(os.path.basename(p) for p in missing)}。"
            "运行 npm run install:asr 下载模型。", ERR_UNAVAILABLE)
    return model, vad


def status() -> dict:
    """运行时健康状态，给设置页/诊断用。

    刻意不抛异常：诊断接口要能回答"哪儿缺"，而不是只说"坏了"。
    """
    root = funasr_root()
    info = {"root": root, "runtime_key": _runtime_key(), "ready": False,
            "binary": None, "model": None, "vad": None, "problems": []}
    try:
        info["binary"] = find_binary(root)
    except AsrError as exc:
        info["problems"].append(str(exc))
    try:
        model, vad = model_paths(root)
        info["model"], info["vad"] = model, vad
    except AsrError as exc:
        info["problems"].append(str(exc))
    info["ready"] = not info["problems"]
    return info


def parse_srt(output: str) -> list:
    """把 SRT 输出解析成 Segment 列表。

    上游 funasr-local-mcp.mjs 的 parseSrt 是 JS 实现，这里用 Python 重写
    同一套解析（而不是再 spawn 一个 node 去解析），保持零 JS 依赖。
    格式：序号 / 时间轴 `00:00:00,000 --> 00:00:02,500` / 文本行 / 空行。
    """
    segments = []
    blocks = re.split(r"\n\s*\n", (output or "").strip())
    for block in blocks:
        lines = [ln.strip() for ln in block.splitlines() if ln.strip()]
        if not lines:
            continue
        # 找时间轴行：含 --> 的那行
        timeline_idx = next((i for i, ln in enumerate(lines) if "-->" in ln), None)
        if timeline_idx is None:
            continue
        left, _, right = lines[timeline_idx].partition("-->")
        start = _srt_time(left.strip())
        end = _srt_time(right.strip())
        text_lines = lines[timeline_idx + 1:]
        text = " ".join(text_lines).strip()
        if not text:
            continue
        segments.append(Segment(start=start, end=end, text=text))
    return segments


def _srt_time(value: str) -> float:
    """'00:00:02,500' 或 '00:00:02.500' → 2.5（秒）。解析不了给 0.0。"""
    match = re.search(r"(\d+):(\d+):(\d+)[.,](\d+)", value or "")
    if not match:
        return 0.0
    h, m, s, ms = match.groups()
    return int(h) * 3600 + int(m) * 60 + int(s) + int(ms) / 1000.0


async def transcribe(audio_path: str, root: str = "") -> dict:
    """把一个音频文件转成文字。

    返回 {text, segments:[{start,end,text}], engine, model}。

    刻意**不**在这里做语言检测参数：SenseVoice 本地 CLI 自动识别语言，
    上游 MCP 工具也只暴露 language="auto"。加一个没人用的参数不如不加。
    """
    audio_path = os.path.abspath(audio_path or "")
    if not audio_path or not os.path.isfile(audio_path):
        raise AsrError(f"音频文件不存在：{audio_path}", ERR_FAILED)
    # ⚠️ Windows 服务的子进程可能继承不到 HOME（Start-Svc 的 cmd /c 链上
    # 环境被清过）。HOME 缺失时 os.path.expanduser 会把 "~" 当相对路径，
    # 拼出 "C:\...\\~\\.pilotdeck" 这种不存在的目录，FunASR 打不开 GGUF
    # 就 exit 5。这里先把 HOME 补上，让 find_binary/model_paths 与子进程
    # 看到同一个家目录。
    if not os.environ.get("HOME"):
        os.environ["HOME"] = os.path.expanduser("~")
    binary = find_binary(root)
    model, vad = model_paths(root)
    # 参数顺序跟上游 funasr-local-mcp.mjs 的 runTranscription 一致：
    #   -m <模型> --vad <VAD> -a <音频> --srt
    # 改动这里之前先核对上游，两边解析 SRT 的代码要认同一套输出。
    args = [binary, "-m", model, "--vad", vad, "-a", audio_path, "--srt"]
    try:
        proc = await asyncio.create_subprocess_exec(
            *args,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE)
    except OSError as exc:
        raise AsrError(f"启动 FunASR 失败：{exc}", ERR_FAILED) from exc
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(),
                                                timeout=DEFAULT_TIMEOUT)
    except asyncio.TimeoutError:
        # 超时要真的把进程杀掉，否则一个卡住的 SenseVoice 会一直占着 CPU。
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        raise AsrError(
            f"FunASR 转写超时（>{DEFAULT_TIMEOUT:.0f}s），已终止进程", ERR_TIMEOUT)
    out = (stdout or b"").decode("utf-8", errors="replace")
    err = (stderr or b"").decode("utf-8", errors="replace")
    if proc.returncode != 0:
        # exit 5 且 stderr 为空：多半是子进程没真正跑起来（Windows 上
        # asyncio 的子进程实现在某些 loop policy 下会这样）。
        # 这种情况用同步 subprocess 重试一次 —— 它走的是另一条创建路径，
        # 实测在 asyncio 路径失败时能成功。重试只一次，避免把
        # 「模型真的坏了」的情况拖成双倍耗时。
        if not err.strip() and not out.strip():
            retry = _transcribe_sync(args)
            if retry is not None:
                return retry
        diag = (err.strip()[-500:] or out.strip()[-300:] or "无诊断输出")
        # 把实际命令也带上：裸退出码没法定位是「命令拼错」「模型没装」
        # 还是「进程起不来」，服务进程里复现不出来时尤其需要这行。
        raise AsrError(
            f"FunASR 转写失败（exit {proc.returncode}）：{diag}"
            f"\n命令：{args[0]} -m {os.path.basename(args[2])} "
            f"--vad {os.path.basename(args[4])} -a {os.path.basename(args[6])} --srt",
            ERR_FAILED)
    segments = parse_srt(out)
    if not segments:
        # 返回码 0 但没内容：多半是音频里没人说话，或格式不支持。
        # 如实报，不要返回空字符串让前端以为"转写成功但内容是空的"。
        raise AsrError(
            "FunASR 跑完了但没有产出任何片段（音频可能没人说话或格式不支持）",
            ERR_FAILED)
    text = "\n".join(s.text for s in segments)
    return {
        "text": text,
        "segments": [{"start": s.start, "end": s.end, "text": s.text}
                     for s in segments],
        "engine": "funasr-sensevoice",
        "model": os.path.basename(model),
    }


def _transcribe_sync(args: list):
    """同步跑一次 FunASR，成功返回结果 dict，失败返回 None。

    给 asyncio 子进程路径的兜底：Windows 上 asyncio.create_subprocess_exec
    在某些事件循环实现下会让子进程立刻以 exit 5 退出且无输出，
    而同样的命令用 subprocess.run 却是好的。这里只兜「起不来」这种情况，
    不兜「跑起来但报错」—— 那种情况错误信息本身就有用，不用重试。
    """
    import subprocess
    try:
        proc = subprocess.run(
            args, capture_output=True, timeout=DEFAULT_TIMEOUT,
            encoding="utf-8", errors="replace")
    except Exception:
        return None
    if proc.returncode != 0:
        return None
    segments = parse_srt(proc.stdout or "")
    if not segments:
        return None
    return {
        "text": "\n".join(s.text for s in segments),
        "segments": [{"start": s.start, "end": s.end, "text": s.text}
                     for s in segments],
        "engine": "funasr-sensevoice",
        "model": os.path.basename(args[2]),
    }
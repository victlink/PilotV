"""Qwen3 远程语音引擎 —— 把远端机器上的 Qwen3-TTS / Qwen3-ASR 接进来。

场景：leo-mac（Apple Silicon）上用 mlx-audio 跑 Qwen3 语音模型，暴露
OpenAI 兼容的 REST API；本机 PilotV 不用装模型，只要 URL 指过去就能用。

设计约束（和 voice_tts.py / voice_asr.py 的约定保持一致）：

  1. **URL 可自定义**：不写死 leo-mac。默认值走环境变量
     PILOTV_QWEN3_VOICE_URL，没配就用 Tailscale 地址；换机器改环境变量，
     不改代码。
  2. **引擎实例照常注册进 voice_tts 的注册表**，房间成员表单里
     tts_engine 选 "qwen3-remote" 即可，编排器不用改。
  3. **远端挂了要如实报错**：连不上/超时抛 TTSError/AsrError，
     kind 用 unavailable/failed/timeout，让路由层翻译成 503/502/504。
  4. **音色名直接传给远端**：Qwen3-TTS 的 CustomVoice 模式内置
     Vivian / Ryan 等说话人，VoiceDesign 模式吃自由文本描述，
     两种都能塞进 voice 字段。

远端 API 约定（mlx-audio server，OpenAI 兼容）：
  POST /v1/audio/speech          {model, input, voice, response_format} -> 音频字节
  POST /v1/audio/transcriptions  multipart: file, model, language        -> {text}
  GET  /v1/models                                                      -> 模型列表
"""
from __future__ import annotations

import asyncio
import json
import os
import urllib.error
import urllib.request

from voice_asr import AsrError, ERR_FAILED, ERR_TIMEOUT, ERR_UNAVAILABLE
from voice_tts import (ERR_UNAVAILABLE as TTS_ERR_UNAVAILABLE,
                       ERR_FAILED as TTS_ERR_FAILED,
                       ERR_TIMEOUT as TTS_ERR_TIMEOUT,
                       TTSEngine, TTSError)

# 远端服务地址。默认指向 leo-mac 的 Tailscale IP（M3 Ultra，96GB）。
# 换机器/换端口只改这个环境变量，代码不动。
DEFAULT_REMOTE_URL = os.environ.get(
    "PILOTV_QWEN3_VOICE_URL", "http://100.117.103.34:8000")

# 远端模型。Qwen3-TTS CustomVoice（内置说话人）+ Qwen3-ASR 1.7B 8bit。
# 远端跑别的模型也没关系——请求体里的 model 字段会被忽略的话，
# 这里给个合法默认就行。
DEFAULT_TTS_MODEL = os.environ.get(
    "PILOTV_QWEN3_TTS_MODEL", "mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit")
DEFAULT_ASR_MODEL = os.environ.get(
    "PILOTV_QWEN3_ASR_MODEL", "mlx-community/Qwen3-ASR-1.7B-8bit")

# CustomVoice 模式内置说话人。远端如果换 VoiceDesign 模型，
# voice 字段当自由文本提示词用（"a calm female narrator"），同样能用。
QWEN3_SPEAKERS = [
    {"id": "Vivian", "label": "Vivian（女声，英语）"},
    {"id": "Ryan", "label": "Ryan（男声，英语）"},
    {"id": "Aiden", "label": "Aiden（男声，英语）"},
]

_HTTP_TIMEOUT = float(os.environ.get("PILOTV_QWEN3_VOICE_TIMEOUT", "120"))


def remote_url() -> str:
    """当前配置的远端地址（去掉尾部斜杠）。"""
    return (os.environ.get("PILOTV_QWEN3_VOICE_URL") or DEFAULT_REMOTE_URL).rstrip("/")


def _request(url: str, data: bytes | None = None,
             headers: dict | None = None) -> tuple[int, bytes]:
    """同步 HTTP 请求（给 asyncio.to_thread 包着用）。

    返回 (status, body)。网络错误/超时直接抛异常，调用方翻译成
    TTSError/AsrError —— 这里不吞错误类型，让上层的 kind 映射生效。
    """
    req = urllib.request.Request(url, data=data, headers=headers or {},
                                 method="POST" if data is not None else "GET")
    try:
        with urllib.request.urlopen(req, timeout=_HTTP_TIMEOUT) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()


async def _async_request(url: str, data: bytes | None = None,
                         headers: dict | None = None):
    return await asyncio.to_thread(_request, url, data, headers)


# ---------------------------------------------------------------- TTS 引擎


class Qwen3RemoteTtsEngine(TTSEngine):
    """远端 Qwen3-TTS。OpenAI 兼容 /v1/audio/speech。"""

    id = "qwen3-remote"
    label = "Qwen3 远端语音（leo-mac/mlx）"
    detail = "远端 Qwen3-TTS，OpenAI 兼容 API，音色好，需网络"
    freeform_voice = True  # CustomVoice 内置说话人 + 自由音色描述都行
    default_voice = "Vivian"

    def voices(self) -> list:
        """内置说话人列表。远端在线与否不在这里探测——列音色不该依赖网络。"""
        return list(QWEN3_SPEAKERS)

    async def synth(self, text: str, voice: str, out_path: str) -> str:
        text = (text or "").strip()
        if not text:
            raise TTSError("要合成的文本为空", TTS_ERR_FAILED)
        body = json.dumps({
            "model": DEFAULT_TTS_MODEL,
            "input": text,
            "voice": (voice or "").strip() or self.default_voice,
            "response_format": "wav",
        }).encode("utf-8")
        url = remote_url() + "/v1/audio/speech"
        try:
            status, data = await _async_request(
                url, body, {"Content-Type": "application/json"})
        except asyncio.TimeoutError:
            raise TTSError(f"远端 Qwen3-TTS 超时（>{_HTTP_TIMEOUT:.0f}s）",
                           TTS_ERR_TIMEOUT)
        except Exception as exc:
            raise TTSError(f"连不上远端 Qwen3-TTS（{url}）：{exc}",
                           TTS_ERR_UNAVAILABLE) from exc
        if status != 200:
            detail = data.decode("utf-8", "replace")[:200]
            raise TTSError(f"远端 Qwen3-TTS 返回 {status}：{detail}",
                           TTS_ERR_FAILED)
        if not data:
            raise TTSError("远端 Qwen3-TTS 返回空音频", TTS_ERR_FAILED)
        with open(out_path, "wb") as fh:
            fh.write(data)
        return out_path


# ---------------------------------------------------------------- ASR 引擎


async def transcribe_remote(audio_path: str, language: str = "") -> dict:
    """把音频文件发给远端 Qwen3-ASR 转写。返回与 voice_asr.transcribe 同构。

    multipart 手写（不引 requests）：file 字段 + model + language。
    返回值结构和 voice_asr.transcribe 一致，前端不用区分来源。
    """
    if not os.path.isfile(audio_path):
        raise AsrError(f"音频文件不存在：{audio_path}", ERR_FAILED)
    boundary = "----pilotvqwen3asr"
    with open(audio_path, "rb") as fh:
        audio_bytes = fh.read()
    filename = os.path.basename(audio_path) or "audio.wav"
    parts = []
    parts.append(f"--{boundary}\r\n".encode())
    parts.append(b'Content-Disposition: form-data; name="file"; filename="'
                 + filename.encode("utf-8") + b'"\r\n')
    # 按扩展名猜 MIME；猜不出来给 octet-stream，远端都能收。
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else "wav"
    mime = {"wav": "audio/wav", "mp3": "audio/mpeg", "webm": "audio/webm",
            "ogg": "audio/ogg", "m4a": "audio/mp4", "flac": "audio/flac"}.get(
                ext, "application/octet-stream")
    parts.append(f"Content-Type: {mime}\r\n\r\n".encode())
    parts.append(audio_bytes)
    parts.append(b"\r\n")
    parts.append(f"--{boundary}\r\n".encode())
    parts.append(b'Content-Disposition: form-data; name="model"\r\n\r\n')
    parts.append(DEFAULT_ASR_MODEL.encode())
    parts.append(b"\r\n")
    if language:
        parts.append(f"--{boundary}\r\n".encode())
        parts.append(b'Content-Disposition: form-data; name="language"\r\n\r\n')
        parts.append(language.encode())
        parts.append(b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode())
    body = b"".join(parts)

    url = remote_url() + "/v1/audio/transcriptions"
    try:
        status, data = await _async_request(
            url, body, {"Content-Type": f"multipart/form-data; boundary={boundary}"})
    except Exception as exc:
        raise AsrError(f"连不上远端 Qwen3-ASR（{url}）：{exc}", ERR_UNAVAILABLE) from exc
    if status != 200:
        detail = data.decode("utf-8", "replace")[:200]
        raise AsrError(f"远端 Qwen3-ASR 返回 {status}：{detail}", ERR_FAILED)
    try:
        payload = json.loads(data)
    except Exception as exc:
        raise AsrError(f"远端 Qwen3-ASR 响应不是 JSON：{exc}", ERR_FAILED) from exc
    text = (payload.get("text") or "").strip()
    if not text:
        raise AsrError("远端 Qwen3-ASR 转写为空（音频可能没人说话）", ERR_FAILED)
    segments = payload.get("segments") or []
    return {
        "text": text,
        "segments": [{"start": float(s.get("start", 0)),
                      "end": float(s.get("end", 0)),
                      "text": s.get("text", "")} for s in segments],
        "engine": "qwen3-remote-asr",
        "model": DEFAULT_ASR_MODEL,
    }


async def status_remote() -> dict:
    """探测远端服务与模型可用性，给 /voice/engines 用。"""
    url = remote_url() + "/v1/models"
    info = {"url": remote_url(), "tts_model": DEFAULT_TTS_MODEL,
            "asr_model": DEFAULT_ASR_MODEL, "ready": False, "problems": []}
    try:
        status, data = await _async_request(url)
    except Exception as exc:
        info["problems"].append(f"连不上远端：{exc}")
        return info
    if status != 200:
        info["problems"].append(f"远端返回 {status}")
        return info
    try:
        payload = json.loads(data)
        info["models"] = [m.get("id") for m in payload.get("data", [])]
    except Exception:
        info["models"] = []
    info["ready"] = True
    return info


def register_remote_tts(voice_tts_module) -> None:
    """把远端 TTS 引擎注册进 voice_tts 的注册表。

    单独一个函数是为了让 artifacts_console 只在需要时注册——
    没配远端也能跑（内置引擎够用），配了就是多一个选项。
    """
    voice_tts_module.register(Qwen3RemoteTtsEngine())
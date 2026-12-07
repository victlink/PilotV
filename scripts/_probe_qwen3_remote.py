"""Qwen3 远端语音链路端到端验证：合成 + 转写，都走成果台 HTTP 端点。

    python scripts/_probe_qwen3_remote.py [base_url]
默认 http://127.0.0.1:8799
"""
import json
import os
import sys
import urllib.error
import urllib.request

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8799")
API = BASE + "/api/artifacts"
TOKEN = ""
token_file = os.path.expanduser("~/.pilotdeck/artifacts-token")
if os.path.isfile(token_file):
    with open(token_file, encoding="utf-8") as fh:
        TOKEN = fh.read().strip()


def req(method, path, body=None, ctype="application/json"):
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Authorization": "Bearer " + TOKEN} if TOKEN else {}
    if body is not None:
        headers["Content-Type"] = ctype
    r = urllib.request.Request(API + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(r, timeout=180) as resp:
            raw = resp.read()
            try:
                return resp.status, json.loads(raw)
            except Exception:
                return resp.status, raw
    except urllib.error.HTTPError as exc:
        raw = exc.read()
        try:
            return exc.code, json.loads(raw)
        except Exception:
            return exc.code, raw.decode("utf-8", "replace")


def main():
    print("== 1. TTS：qwen3-remote 引擎合成 ==")
    st, d = req("POST", "/voice/synthesize", {
        "text": "你好，我是远端 Qwen3 语音引擎，测试一二三。",
        "engine": "qwen3-remote", "voice": "Vivian"})
    print(f"   http={st} ok={d.get('ok')} engine={d.get('engine')} mime={d.get('mime')}")
    audio_url = d.get("url", "")
    assert st == 200 and d.get("ok"), d

    print("== 2. 取回音频 ==")
    with urllib.request.urlopen(BASE + audio_url, timeout=60) as resp:
        audio = resp.read()
    print(f"   bytes={len(audio)} type={resp.headers.get('Content-Type')}")
    tmp = os.path.join(os.environ.get("TEMP", "/tmp"), "qwen3-e2e.wav")
    with open(tmp, "wb") as fh:
        fh.write(audio)

    print("== 3. ASR：把合成结果喂回 qwen3-remote 转写 ==")
    st, d = req("POST", "/voice/transcribe", {
        "audio_path": tmp, "engine": "qwen3-remote"})
    print(f"   http={st} ok={d.get('ok')} engine={d.get('engine')}")
    print("   text:", (d.get("text") or "")[:80])
    assert st == 200 and d.get("ok"), d

    print("\nQWEN3 REMOTE E2E OK")


if __name__ == "__main__":
    main()
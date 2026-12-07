"""语音链路端到端自检：建房间 → 加成员 → TTS 合成 → 取回音频 → ASR 转写。

对着一个跑着的成果台实例发真实 HTTP 请求，验证整条链路。
    python scripts/_probe_voice_e2e.py [base_url]
默认 http://127.0.0.1:8879
"""
import json
import os
import sys
import urllib.error
import urllib.request

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8879")
API = BASE + "/api/artifacts"


def req(method: str, path: str, body=None, ctype="application/json"):
    url = API + path
    data = None
    headers = {}
    if body is not None:
        if isinstance(body, (dict, list)):
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = ctype
        else:
            data = body
    r = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(r, timeout=90) as resp:
            raw = resp.read()
            ct = resp.headers.get("Content-Type", "")
            try:
                return resp.status, json.loads(raw), ct, raw
            except Exception:
                return resp.status, raw, ct, raw
    except urllib.error.HTTPError as exc:
        # 把错误体打出来：502 只给状态码没法判断是缺模型还是命令拼错。
        raw = exc.read()
        try:
            payload = json.loads(raw)
        except Exception:
            payload = raw.decode("utf-8", "replace")
        print(f"   ! HTTP {exc.code}: {json.dumps(payload, ensure_ascii=False)[:300]}")
        return exc.code, payload, exc.headers.get("Content-Type", ""), raw


def main():
    print("== 1. 引擎发现 ==")
    st, d, _, _ = req("GET", "/voice/engines")
    for e in d["engines"]:
        print(f"   {e['id']:14} avail={e['available']} voices={len(e['voices'])}")
    print("   asr ready:", d["asr"]["ready"])

    print("== 2. 建房间（rollcall 点名制）==")
    st, d, _, _ = req("POST", "/rooms",
                      {"name": "语音聊天室", "respond_policy": "rollcall"})
    rid = d["room"]["id"]
    print("   room:", rid, "| policy:", d["room"]["respond_policy"])

    print("== 3. 加成员 ==")
    st, d, _, _ = req("POST", f"/rooms/{rid}/members",
                      {"display_name": "小明", "role": "host",
                       "session_key": "sk-host", "tts_engine": "windows-sapi",
                       "tts_voice": "Huihui"})
    host = d["member"]
    print(f"   host: {host['display_name']} role={host['role']} "
          f"tts={host['tts_engine']}/{host['tts_voice']}")
    st, d, _, _ = req("POST", f"/rooms/{rid}/members",
                      {"display_name": "阿工程", "role": "worker",
                       "session_key": "sk-w", "model": "qwen3",
                       "tts_engine": "edge-tts",
                       "tts_voice": "zh-CN-YunxiNeural"})
    worker = d["member"]
    print(f"   worker: {worker['display_name']} role={worker['role']} "
          f"tts={worker['tts_engine']}/{worker['tts_voice']}")

    print("== 4. TTS 合成（用成员配置的引擎/音色）==")
    st, d, _, _ = req("POST", "/voice/synthesize",
                      {"text": "大家好，我是阿工程，我建议采用方案 A。",
                       "room_id": rid, "member_id": worker["member_id"]})
    print(f"   ok={d.get('ok')} engine={d.get('engine')} voice={d.get('voice')} "
          f"mime={d.get('mime')}")
    audio_url = d.get("url", "")
    print("   url:", audio_url)

    print("== 5. 取回音频 ==")
    with urllib.request.urlopen(BASE + audio_url, timeout=30) as resp:
        audio = resp.read()
        print(f"   http={resp.status} bytes={len(audio)} type={resp.headers.get('Content-Type')}")
    # 存下来给 ASR 用
    tmp = os.path.join(os.environ.get("TEMP", "/tmp"), "voice-e2e-agent.mp3")
    with open(tmp, "wb") as fh:
        fh.write(audio)
    print("   saved:", tmp)

    print("== 6. ASR 转写（JSON audio_path）==")
    st, d, _, _ = req("POST", "/voice/transcribe", {"audio_path": tmp})
    print(f"   ok={d.get('ok')} engine={d.get('engine')} model={d.get('model')}")
    print("   text:", d.get("text", "")[:80])
    print("   segments:", len(d.get("segments", [])))

    print("== 7. 主持人语音消息落库（kind=voice）==")
    st, d, _, _ = req("POST", f"/rooms/{rid}/messages",
                      {"text": d.get("text", "大家好"), "kind": "voice",
                       "member_id": host["member_id"], "author": "小明",
                       "source": "human", "audio_path": audio_url,
                       "audio_engine": "edge-tts",
                       "audio_voice": "zh-CN-YunxiNeural"})
    m = d["message"]
    print(f"   seq={m['seq']} kind={m['kind']} author={m['author']} "
          f"audio={m['audio_engine']}/{m['audio_voice']}")

    print("== 8. 防重复：同一条内容再发一次 ==")
    st, d2, _, _ = req("POST", f"/rooms/{rid}/messages",
                       {"text": d.get("text", "大家好"), "kind": "voice",
                        "member_id": host["member_id"], "author": "小明"})
    m2 = d2["message"]
    print(f"   created={d2.get('created')} dup_hit={m2.get('dup_hit')} "
          f"duplicate_of_seq={m2.get('duplicate_of_seq')}")

    print("== 9. 转录回读 ==")
    st, d, _, _ = req("GET", f"/rooms/{rid}/messages")
    for m in d["messages"]:
        print(f"   #{m['seq']} [{m['kind']}] {m['author']}: {m['text'][:40]}")
    print("\nE2E OK  room =", rid)


if __name__ == "__main__":
    main()
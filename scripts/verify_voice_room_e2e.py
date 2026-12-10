"""语音聊天室 · 5186 端到端探测（同步/构建/重启之后跑）。

探测：
  1. https://127.0.0.1:5186/rooms 返回真正的房间页（sha256 同 static/rooms.html）
  2. /artifacts/rooms 兼容别名返回同一份页面
  3. 顶层侧栏 + 页签栏入口已经构建进 dist
  4. /api/artifacts/rooms 与 /api/artifacts/voice/engines 正常
  5. 源码层入口 hook 与规范路径 /rooms 就位

跑法：python scripts/verify_voice_room_e2e.py
"""
from pathlib import Path
import hashlib
import json
import ssl
import sys
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
RUNTIME = Path.home() / "AppData" / "Local" / "PilotV" / "repo"
BASE = "https://127.0.0.1:5186"
CTX = ssl._create_unverified_context()

failures = []
checks = []


def fetch(url, timeout=12):
    req = urllib.request.Request(url, headers={"User-Agent": "voice-room-e2e/1"})
    with urllib.request.urlopen(req, context=CTX, timeout=timeout) as resp:
        return resp.status, resp.read()


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def check(name, ok, detail=""):
    checks.append((name, ok, detail))
    if not ok:
        failures.append(f"{name}: {detail}")


def main():
    # 源码层：顶层侧栏 + 页签 + 规范路径
    sidebar = (ROOT / "pilotdeck-mobile/upstream-official/ui/src/components"
               / "app-shell/Sidebar.tsx").read_text(encoding="utf-8")
    main_area = (ROOT / "pilotdeck-mobile/upstream-official/ui/src/components"
                 / "app-shell/MainArea.tsx").read_text(encoding="utf-8")
    frame_path = (ROOT / "pilotdeck-mobile/upstream-official/ui/src/components"
                  / "app-shell/VoiceRoomFrame.tsx")
    frame = frame_path.read_text(encoding="utf-8") if frame_path.is_file() else ""
    # QA 修正（20261208）：这条检查原先钉死 `data-testid="voice-room-entry"`。
    # 侧栏后来重构成「Voice rooms」房间列表分区（每个房间一行
    # data-testid={`voice-room-row-<id>`}），顶层 primary-actions 里那个单按钮
    # 入口按设计就没了 —— 断言没跟着改，从那次重构起一直是红的（HEAD 上就红）。
    # 这里改为检查**真正在用的入口**：房间列表分区 + 每房间一行。
    check("源码-顶层侧栏入口",
          "voice-rooms-section" in sidebar and "voice-room-row-" in sidebar,
          "Sidebar.tsx 缺 Voice rooms 房间列表分区（voice-rooms-section / voice-room-row-）")
    check("源码-页签入口", "displayActiveTab === 'voice-room'" in main_area,
          "MainArea.tsx 页签栏缺语音室按钮")
    # v2 起 iframe 挪到 VoiceRoomFrame（带 ?theme= 首帧主题 + FAB），MainArea 只负责挂它。
    check("源码-规范路径", "/rooms?theme=" in frame,
          "VoiceRoomFrame.tsx 的 iframe src 应指向 /rooms?theme=")
    # QA 修正（20261208）：同上。VoiceRoomFrame 现在要接 roomId / settingsNonce，
    # 那句一字不差的 `<VoiceRoomFrame onNavigate={goPane} />` 早已不存在。
    check("源码-容器挂载",
          "<VoiceRoomFrame" in main_area and "roomId={props.voiceRoomId" in main_area,
          "MainArea.tsx 的 voice-room 分支应渲染 VoiceRoomFrame 并传 roomId")
    check("源码-FAB", 'data-testid="voice-room-fab"' in frame,
          "VoiceRoomFrame.tsx 缺悬浮切栏目按钮")

    # 运行时 dist：入口 hook 是否已构建进 bundle（需先执行同步脚本）
    run_dist = RUNTIME / "pilotdeck-mobile/upstream-official/ui/dist"
    bundles = list((run_dist / "assets").glob("*.js")) if (run_dist / "assets").is_dir() else []
    blob = "\n".join(p.read_text(encoding="utf-8", errors="ignore") for p in bundles)
    check("dist-顶层侧栏入口", "voice-room-entry" in blob,
          "运行副本 dist 未包含 voice-room-entry，请执行同步脚本并强刷")
    check("dist-页签 iframe", "voice-room-iframe" in blob or '"/rooms"' in blob,
          "运行副本 dist 未包含语音室 iframe 入口")

    # HTTP：真房间页
    expected = sha256((ROOT / "static/rooms.html").read_bytes())
    for label, path in (("5186 /rooms", "/rooms"),
                        ("5186 /artifacts/rooms", "/artifacts/rooms")):
        try:
            status, body = fetch(BASE + path)
            got = sha256(body)
            check(label, status == 200 and got == expected,
                  f"status={status} size={len(body)} sha={got[:12]} expected={expected[:12]}")
        except Exception as exc:
            check(label, False, str(exc))

    # HTTP：API 正常
    for label, path in (("房间列表 API", "/api/artifacts/rooms"),
                        ("语音引擎 API", "/api/artifacts/voice/engines")):
        try:
            status, body = fetch(BASE + path)
            payload = json.loads(body.decode("utf-8"))
            check(label, status == 200 and isinstance(payload, dict),
                  f"status={status} body={body[:120]!r}")
        except Exception as exc:
            check(label, False, str(exc))

    if failures:
        print("IS_PASS: NO")
        for name, ok, detail in checks:
            print(f"  [{'OK' if ok else 'FAIL'}] {name}" + (f" — {detail}" if not ok else ""))
        return 1
    print("IS_PASS: YES")
    for name, ok, _ in checks:
        print(f"  [OK] {name}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""安卓 AI App（Gemini/gmini 等）独立调用 CLI —— 语音房间之外的通用入口。

    python scripts/android_app_cli.py ask gmini "帮我总结这段话" --device HA2DRXA9
    python scripts/android_app_cli.py ask "用中文解释量子纠缠"          # 默认 gmini
    python scripts/android_app_cli.py ask gemini "你好" --timeout 60 --json
    python scripts/android_app_cli.py doctor                            # 体检：adb/设备/输入法/A11y
    python scripts/android_app_cli.py apps                              # 列出可用 App 预设

为什么要这个入口：之前 android_app 只能作为语音房间成员被点名调用，普通项目对话
（WorkBuddy / OpenCode / 终端）里想让平板上的 Gemini 答一句，得先建房间加成员。
这里把同一套 AndroidAppAdapter 直接暴露成命令行，A11y 稳定通道与房间路径完全共用，
不会出现「房间走 a11y、CLI 走 uidump」两套口径。

输出约定（给 agent 读）：
  - 默认：只打印回复正文到 stdout，诊断信息走 stderr —— 便于直接嵌进对话/管道。
  - --json：打印 {ok, app, reply, reply_quality, reply_source, error}，便于程序消费。
  - 失败一律非零退出码 + stderr 给出可照做的理由，不返回空串让调用方猜。
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

# 独立 CLI 直接从终端跑时，不会继承 8799 服务注入的 PILOTV_ADB_BIN；这里补一次
# 自举：PATH 里没有 adb 就去 platform-tools 的标准安装位置找，找到就注入环境变量。
# 只在本进程生效，不改系统 PATH。
if not os.environ.get("PILOTV_ADB_BIN") and shutil.which("adb") is None:
    for _candidate in (
        Path(os.environ.get("LOCALAPPDATA", "")) / "Android" / "platform-tools" / "adb.exe",
        Path.home() / "AppData" / "Local" / "Android" / "platform-tools" / "adb.exe",
    ):
        if _candidate.is_file():
            os.environ["PILOTV_ADB_BIN"] = str(_candidate)
            break

from a11y_bridge import A11yBridgeClient, A11yConfig
from android_app_adapter import (
    AndroidAppAdapter,
    ANDROID_APP_PRESETS,
    get_android_app_config,
)

DEFAULT_APP = "gmini"


def _emit(payload: dict, as_json: bool):
    if as_json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(payload.get("reply") or "")


async def _ask(args) -> int:
    cfg = get_android_app_config(args.app)
    if not cfg:
        msg = (f"未知 App：{args.app!r}。可用：{', '.join(sorted(ANDROID_APP_PRESETS))}"
               "（gmini/gemini/bard 都指 Gemini）")
        print(msg, file=sys.stderr)
        _emit({"ok": False, "app": args.app, "reply": "", "error": msg}, args.json)
        return 2
    # 预设是模块级共享对象，复制后再改，别把 device_id 写进全局影响别的调用。
    from dataclasses import replace
    cfg = replace(cfg)
    if args.device:
        cfg.device_id = args.device
    if args.no_a11y:
        cfg.use_a11y = False

    adapter = AndroidAppAdapter(cfg)
    problem = adapter.preflight()
    if problem:
        print(problem, file=sys.stderr)
        _emit({"ok": False, "app": args.app, "reply": "",
               "reply_quality": "error", "reply_source": "-", "error": problem}, args.json)
        return 3

    try:
        reply = await adapter.send_prompt(args.prompt, timeout=args.timeout)
    except Exception as exc:  # noqa: BLE001 - CLI 边界，任何异常都要变成可读错误
        msg = f"ADB 控制失败：{exc}"
        print(msg, file=sys.stderr)
        _emit({"ok": False, "app": args.app, "reply": "",
               "reply_quality": "error", "reply_source": "-", "error": msg}, args.json)
        return 4

    quality = getattr(adapter, "last_reply_quality", "ok")
    source = getattr(adapter, "last_reply_source", "uidump")
    if not reply:
        msg = "平板上的 App 未返回回复（超时 / 无障碍服务未开启 / 读取失败）"
        print(msg, file=sys.stderr)
        _emit({"ok": False, "app": args.app, "reply": "",
               "reply_quality": quality, "reply_source": source, "error": msg}, args.json)
        return 5
    if quality == "suspicious":
        print("提示：回复疑似不完整/误抓，请核对（可 --no-a11y 对比或重跑）", file=sys.stderr)
    _emit({"ok": True, "app": args.app, "reply": reply,
           "reply_quality": quality, "reply_source": source}, args.json)
    return 0


async def _doctor(args) -> int:
    """体检：把「能不能调 gmini」拆成几项，逐项给出结论与下一步。"""
    cfg = get_android_app_config(args.app)
    if not cfg:
        print(f"未知 App：{args.app!r}", file=sys.stderr)
        return 2
    from dataclasses import replace
    cfg = replace(cfg)
    if args.device:
        cfg.device_id = args.device
    adapter = AndroidAppAdapter(cfg)
    report = {"app": args.app, "adb": "", "device": cfg.device_id or "(auto)",
              "adb_keyboard": "", "a11y_service": "", "a11y_status": ""}

    problem = adapter.preflight()
    report["adb"] = "ok" if not problem else problem

    # ADBKeyboard（中文输入依赖）：preflight 通过就说明设备上有它。
    report["adb_keyboard"] = "ok" if not problem else "(见 adb 项)"

    # A11y 服务：包在不在 + 状态文件是否 running（客户端自己读，不改设置）
    try:
        a11y = A11yBridgeClient(adapter, A11yConfig.from_android_config(cfg))
        r = await a11y._adb("pm path com.pilotv.a11ybridge")
        report["a11y_service"] = "installed" if "package:" in (r.stdout or "") else "not installed"
        r = await a11y._adb(f"cat {a11y.STATUS_FILE}")
        try:
            report["a11y_status"] = json.loads((r.stdout or "").strip()).get("status", "")
        except (json.JSONDecodeError, TypeError):
            report["a11y_status"] = ""
    except Exception as exc:  # noqa: BLE001
        report["a11y_status"] = f"check failed: {exc}"

    print(json.dumps(report, ensure_ascii=False, indent=2))
    if problem:
        return 3
    if report["a11y_status"] not in ("running", "configured"):
        print("\n提示：无障碍服务未开启 → 当前会回退 UI dump（能跑但不稳）。"
              "在平板「设置 → 辅助功能 → PilotV A11y Bridge」手动打开即可切到稳定通道。",
              file=sys.stderr)
    return 0


async def main() -> int:
    ap = argparse.ArgumentParser(
        prog="android_app_cli",
        description="通过 ADB 调用平板上的 AI App（默认 Gemini/gmini），语音房间之外通用",
    )
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("ask", help="向平板上的 AI App 提问并打印回复")
    p.add_argument("app_or_prompt", help=f"默认写法 ask gmini \"问题\"：这里是 App 名；"
                                        f"ask \"问题\" 时这里是 prompt，App 用默认 {DEFAULT_APP}")
    p.add_argument("prompt_or_app", nargs="?",
                   help="ask gmini \"问题\" 时这里是提问文本；ask \"问题\" 时不用填")
    p.add_argument("--device", default=os.environ.get("PILOTV_ADB_DEVICE", ""),
                   help="ADB 设备 ID；默认取第一个在线设备，也可用 PILOTV_ADB_DEVICE")
    p.add_argument("--timeout", type=int, default=90,
                   help="等待回复的秒数，默认 90（远端模型单轮实测可到 ~170s，慢模型调大）")
    p.add_argument("--no-a11y", action="store_true",
                   help="强制走 UI dump（用于对比/排查，默认优先无障碍稳定通道）")
    p.add_argument("--json", action="store_true", help="结构化输出，便于程序消费")
    p.set_defaults(func=_ask)

    p = sub.add_parser("doctor", help="体检 adb / 设备 / 输入法 / 无障碍服务")
    p.add_argument("app", nargs="?", default=DEFAULT_APP)
    p.add_argument("--device", default=os.environ.get("PILOTV_ADB_DEVICE", ""))
    p.set_defaults(func=_doctor)

    p = sub.add_parser("apps", help="列出可用 App 预设与别名")
    p.set_defaults(func=lambda a: _apps())

    args = ap.parse_args()
    if args.cmd == "ask":
        # 兼容两种顺序：ask gmini "问题"（推荐）与 ask "问题"（用默认 App）。
        # 判据：第二个参数存在 → 第一个是 app；否则第一个是 prompt。
        if args.prompt_or_app is not None:
            args.app, args.prompt = args.app_or_prompt, args.prompt_or_app
        else:
            args.app, args.prompt = DEFAULT_APP, args.app_or_prompt
    result = args.func(args)
    return await result if asyncio.iscoroutine(result) else result


def _apps() -> int:
    print(json.dumps(
        {"presets": {k: v.package for k, v in ANDROID_APP_PRESETS.items()},
         "aliases": {"gmini": "gemini", "gemini": "gemini", "bard": "gemini"}},
        ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))

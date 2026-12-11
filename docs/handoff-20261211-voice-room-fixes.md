# 2026-12-11 语音房间 / android_app 修复交接

## 本轮改了什么

- `android_app` 成员可以像 model 一样被点头像点名：
  - `static/rooms.js` 的 `toggleSpeech()` 只拦 `microphone` / `external_audio`。
  - `room_orchestrator.py` 的 mention gate 与 `_deliver()` 都放行 `android_app`，
    并把 `focus_current` / `resume` 透传给 `_deliver_android_app()`（旧的
    walrus 把焦点参数洗成 False 的 bug 已修）。
  - 预设配置用 `dataclasses.replace()` 复制后再改设备号，避免污染模块级单例。
- `android_app_adapter.py`：新增 `adb_bin()` / `preflight()`，adb 缺失、设备未授权、
  指定设备不在线都提前报可操作的中文原因；`PILOTV_ADB_BIN` 可指向绝对路径。
  `gmini` / `ChatGPT` 等写法归一化到预设。
- 没配 `android_app_package` 的成员不再静默回退 ChatGPT，直接记 failed 并提示去哪配。
- `add_room_member` / `update_room_member` 共用 `_member_profile_json()`，
  `profile_json` 里的安卓字段在编辑成员时能真正落库并回填到表单。
- ASR：`artifacts_console.normalize_asr_engine()` 把 UI 值
  `local-input` / `edge-tts` / `qwen4-asr` 归一到后端语义；`qwen4-asr` 走远端，
  `local-input` 走自动（本地失败回远端）；无片段错误翻成人话。前端
  `ASR_BACKEND_ENGINE` 也显式映射一次。
- 视频设备：先在「设置 → 主持人 → 摄像头 / 采集卡」选设备，主界面 🎥 只是开关。
  未选 / 设备被拔时 `startVideo()` 拦住；不再有 `video: true` 默认设备回退。
  设备按房间记忆，插拔后自动重载。
- 清屏：`DELETE /api/artifacts/rooms/{rid}/messages` +
  `ArtifactStore.clear_room_messages()`（同时清 `last_input_seq`、投递状态、
  发言游标，否则清空后房间再也不投递）；编排器先收尾在途 turn。
  前端设置里有 🧹 按钮，本地立刻清字幕/语音队列/点名队列，SSE 事件
  `room.messages_cleared` 同步其它窗口。
- 布局编辑：设置 → 画面与舞台新增「🧩 布局编辑」入口，与显示菜单同一状态；
  输出窗口强制只读（`stageFree && !outputMode`，CSS 也继续隐藏抓手）。

## 验证

- `python -m unittest scripts.test_voice_room scripts.test_voice_room_speak
  scripts.test_voice_room_stage scripts.test_voice_uploads
  scripts.test_android_app_adapter scripts.test_artifacts_events` → 170 例全过。
- `python scripts/verify_voice_room_ui.py` → `IS_PASS: YES`。
- 已用 `deploy/voice-room-sync-runtime.ps1 -SkipBuild` 同步运行副本并重启
  3001 / 8799 / 8801；8799 新 DELETE 路由与 `/artifacts-static/rooms.js` 已实测。
- 现有测试房 `room_2c155625a7b0` 的成员 `app`（`m_5ff840dd69`）已补上
  `android_app_package=com.google.android.apps.bard`，原有 `audio_device` 保留。

## 仍需用户侧处理

- 本机 `PATH` 里**没有 adb**（常见安装位置也没找到）。`android_app` 点名现在会
  明确提示「找不到 adb 命令…」。请安装 Android platform-tools，并把 adb 的
  绝对路径写进 8799 服务进程的 `PILOTV_ADB_BIN`（需要改
  `deploy/voice-room-sync-runtime.ps1` 的 `Start-ArtifactsConsole` 环境块后重启），
  同时确认平板 USB/无线调试已授权。

## 未提交改动（勿覆盖）

- `cli/executor-mcp.mjs`、`pilotdeck-mobile/upstream-official/src/model/executor/directExecutor.ts`
  是另一位 agent 的改动，本轮未碰、未提交。
- `.workbuddy/` 是项目数据目录，不要提交。

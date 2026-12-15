# 交接：ADB 接入 AI App 的 P0/P1 加固（2026-12-15）

承接 `docs/research-adb-android-ai-app-integration.md` 的 §6 建议，本轮把 **P0（低成本加固）+ P1（无障碍服务）** 落地为代码。P2（官方 API/MCP）未做，保留为后续选项。

## 改了什么

### P0（纯后端/前端，测试覆盖完整）
- `android_app_adapter.py`：
  - `AndroidAppConfig` 新增 11 个可选字段（选择器/超时/完整性阈值/`use_a11y`/`a11y_token`），不传就用类默认（Gemini 那套），老配置零行为变化。
  - 按 device_id 的 `asyncio.Lock`（`_DEVICE_LOCKS`），`send_prompt` 整体持锁 → 同设备串行、异设备并行。
  - `_assess_quality()` + `_wait_for_response()` 可疑时重试一次；结果记到 `last_reply_quality`。
  - A11y 优先通道：发送前 `clear()`、发送后先读 A11y，失败回退 UI dump，记 `last_reply_source`。
- `artifacts_store.py`：`_member_profile_json` / `_row_to_member` 接纳 `android_app_config_json`。
- `room_orchestrator.py`：`_deliver_android_app` 解析高级 JSON（`dataclasses.replace`，白名单字段，列表可逗号分隔），metadata 增 `reply_quality` / `reply_source`。
- `static/rooms.html` / `rooms.js`：新增「高级选择器 / 超时（JSON）」textarea，显隐/提交/回填全打通。

### P1（无障碍服务，代码+APK 就绪，待真机启用）
- 新增 `android/a11y-bridge/`：`PilotvA11yService.java`（事件驱动读回复写 `reply.json`，广播 CLEAR/CONFIG/STATUS/PING + token）、`MainActivity.java`（一键开无障碍设置）、`AndroidManifest.xml`、`res/xml/a11y_config.xml`、`res/values/strings.xml`、`build.sh`、`install.sh`。
- 新增 `a11y_bridge.py`：`A11yBridgeClient`（ADB 广播 + 读共享文件，`is_available()` 不可用时回退）。
- `android_app_adapter.py` 默认 `use_a11y=True`，`_make_a11y_client()` 延迟导入避免循环依赖。
- 新增 `scripts/test_a11y_bridge.py`（9 例）。

## 验证
- 全套单测 **192 例全过**：`.venv/Scripts/python.exe -m unittest scripts.test_voice_room scripts.test_voice_room_speak scripts.test_voice_room_stage scripts.test_voice_uploads scripts.test_android_app_adapter scripts.test_a11y_bridge scripts.test_artifacts_events`。
- 静态契约 `.venv/Scripts/python.exe scripts/verify_voice_room_ui.py` → `IS_PASS: YES`。
- APK：`.venv` 无关；`bash android/a11y-bridge/build.sh` 产出 `build/pilotv-a11y-bridge.apk`（17KB），`aapt2 dump badging` 有 `provides-component:'accessibility'`，签名校验通过。

## ⚠️ 待办（真机相关，本次无在线设备）
- 工具链在 `.run/android-toolchain/`（gitignore）：JDK21 + SDK platform-34/build-tools-34，便携不污染 PATH。**换机器需重跑下载**。
- A11y 真机端到端未验证。启用：`bash android/a11y-bridge/install.sh <设备ID>` → 系统设置手动开启服务 → 看 `status.json` 为 running → 点名后 metadata `reply_source=a11y`。
- Android 无障碍必须用户手动授权，无法 adb 静默开启——这是平台限制。
- 服务被系统杀掉/token 不匹配时会自动回退 UI dump，不会硬失败。

## 未触碰 / 保留
- 工作树原有的未跟踪文件 `docs/qwen4-deployment-plan.md`、`.workbuddy/` 全部保留原样，未纳入提交。
- `cli/executor-mcp.mjs` 等他人改动（提交 44e438e 已处理）未再改动。
- 本机不能 push GitHub（密钥未注册），需 NAS 侧 format-patch 推送。

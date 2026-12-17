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

## 续（16:30 后）：真机安装 + 普通对话 CLI 入口
- **APK 已装到平板 HA2DRXA9**：`bash android/a11y-bridge/build.sh` 重构建（17KB，签名校验过）→ `adb -s HA2DRXA9 install -r .../pilotv-a11y-bridge.apk` 成功，`pm path com.pilotv.a11ybridge` 在。
- **无障碍服务尚未真正开启**：adb 写 `settings put secure enabled_accessibility_services` + `accessibility_enabled 1` 只能让 dumpsys 显示 Enabled，**不会进 Bound services、不写 status.json**；force-stop 还会触发联想 AutoRun 把它 disable。确认是 Android 平台限制（无障碍必须用户在设置里显式授权，防恶意静默监听）。已把 secure settings 恢复原状（只留 nanoMuse）+ 打开 `ACCESSIBILITY_SETTINGS` 页。
  - **待用户手动**：平板「设置 → 辅助功能 → PilotV A11y Bridge」打开开关 → `status.json` 出现 `running` → 之后 reply_source 变 `a11y`。开启后用 `python scripts/android_app_cli.py doctor` 自查。
- **新增普通对话调用入口** `scripts/android_app_cli.py`（未提交）：
  - `ask gmini "问题" [--device ID] [--timeout 90] [--json]`：复用同一 AndroidAppAdapter，A11y 通道与房间路径共用，无第二套口径。默认 App=gmini；也支持 `ask "问题"` 省略 app。stdout 只出回复、诊断走 stderr。
  - `doctor [gmini]`：体检 adb/设备/ADBKeyboard/A11y 状态。`apps`：列预设/别名。
  - 自动自举 PILOTV_ADB_BIN（PATH 无 adb 时找 `%LOCALAPPDATA%/Android/platform-tools/adb.exe`）。
  - 端到端实测：`ask gmini "只回复四个字：你好世界" --device HA2DRXA9 --timeout 70 --json` → `ok:true, reply:"更多选项", reply_source:"uidump"`（正是 UI dump 误抓界面按钮的症状，印证必须开 A11y）。
- 验证：`.venv/Scripts/python.exe -m unittest scripts.test_android_app_adapter scripts.test_a11y_bridge` 51 例全过（系统 python 无 aiohttp，须用 .venv）。

## 续（16:50 后）：无障碍真机生效 + 模型下拉接入平板 App ← 最新状态

> 本节覆盖上面两处「待办/尚未开启」的旧描述：服务已开启、bug 已修、已部署运行副本。

- **A11y 服务已真机开启**：用户在平板「设置 → 辅助功能」手动打开 PilotvA11yBridge，`status.json={"status":"running"}`、`is_available()=True`。adb 静默开启确认不可行（平台限制），最终靠手动。
- **修复了一个导致 A11y 从未生效的真实 bug**（`android_app_adapter.py` `_run_adb` + `a11y_bridge.py`）：
  - `PILOTV_ADB_BIN` 是混合分隔符路径（LOCALAPPDATA 反斜杠 + 硬编码正斜杠），未加引号时 `create_subprocess_shell` 经 cmd.exe 报「系统找不到指定的路径」→ 给替换后的可执行路径加双引号。
  - `a11y_bridge.py` 两处 `cat ... 2>/dev/null` 在 Windows cmd.exe 下整条命令失效 → 去掉重定向，靠非零退出码判定。
  - 修复前所有 A11y 读取静默失败、全程走 UI dump（抓到「更多选项」按钮文字）；修复后端到端实测 `reply_source=a11y`、抓到完整正确正文。
- **模型下拉接入平板 App**（用户真正想要的"像选本地模型一样选平板 Gemini/ChatGPT"，`static/rooms.js`，未提交）：
  - 新增 `android:<key>` 前缀选项分组（`android:gemini`/`android:chatgpt`/`android:grok`），与本地模型并列在同一个「模型」下拉。
  - 选中即自动切 `input_mode=android_app` 并回填包名（`memberBodyFromForm` 翻译）；编辑时按 `android_app_package` 反查回填下拉；加/编辑两条路径都通。
  - 显隐联动：android_app 模式仍显示模型下拉（保留契约行，追加覆盖）；两处 onchange 都联动 input_mode。
  - Playwright（Edge headless）验证 11/11 + 提交 body 翻译 7/7；静态契约 IS_PASS YES；JS 语法 OK。
- **已部署到运行副本** `%LOCALAPPDATA%/PilotV/repo` 并重启 8799/8801/3001（用 `deploy/voice-room-sync-runtime.ps1 -SkipBuild`，未碰 18789/5186）：md5 四文件一致、端口全 LISTEN、重启后复验 11/11。
- **同步脚本补白名单**：`deploy/voice-room-sync-runtime.ps1` 加了 `?a11y_bridge.py`（P1 漏同步 → 运行副本一直没这文件，稳定通道不可能生效）。
- 验证脚本（gitignore）：`.run/pw/verify-device-app-model.mjs`、`.run/pw/verify-device-app-body.mjs`。

## 未触碰 / 保留
- 工作树原有的未跟踪文件 `docs/qwen4-deployment-plan.md`、`.workbuddy/` 全部保留原样，未纳入提交。
- `cli/executor-mcp.mjs` 等他人改动（提交 44e438e 已处理）未再改动。
- 本机不能 push GitHub（密钥未注册），需 NAS 侧 format-patch 推送。

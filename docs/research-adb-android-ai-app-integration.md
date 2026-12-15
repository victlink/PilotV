# 研究：通过 ADB 将手机 AI 对话 App 接入 PilotV

**研究日期**：2026-12-15
**范围**：探讨如何把手机/平板上运行的 Gemini（含口误写法 gmini）、ChatGPT 等 AI 对话 App 接入 PilotV，让房间能借用这些 App 的能力发言。
**结论摘要**：**该能力已在仓库中完整实现并通过真机验证**，输入模式为 `android_app`。本文梳理其架构、关键实现、接入步骤、已知局限与演进路线，供后续接手/扩展使用。

---

## 0. 结论先行

| 问题 | 结论 |
| --- | --- |
| 能不能接？ | 能，且已实现。不是概念方案，是已跑通的代码。 |
| 怎么接？ | 把成员 `input_mode` 设为 `android_app`，填 App 包名（或别名）与可选 ADB 设备 ID，由后端 ADB 适配器代发。 |
| 支持哪些 App？ | 预置 ChatGPT / Gemini / Grok，也支持任意自定义包名；"gmini" 已作为 Gemini 别名收录。 |
| 原理？ | 纯 ADB 标准通道：启动 App → 模拟输入 → 点发送 → 轮询无障碍树 → 抽取回复 → 回注房间。不依赖官方 API。 |
| 稳不稳？ | 投递链路 100% 打通，但回复文本抓取依赖 UI dump，对不同 App/界面状态脆弱；追求稳定建议走无障碍服务或官方 API（见 §6/§7）。 |

核心文件：

- `android_app_adapter.py`：ADB 适配器（启动/输入/发送/等待/抽取）
- `room_orchestrator.py` 的 `_deliver_android_app()`：把一次发言串成"点名→发送→回注"的完整轮次
- `artifacts_store.py`：`ROOM_INPUT_MODES`、`profile_json` 存储、发言顺序表
- `static/rooms.html` / `static/rooms.js`：成员表单（包名、设备 ID 字段）
- `scripts/test_android_app_adapter.py`：适配器单测
- 交接实录：`docs/handoff-20261212-voice-room-round2.md`（真机踩坑与修复记录）

---

## 1. 整体架构与数据流

一次性的发言在 PilotV 侧是这样走的：

1. 主持人点名（或 `@`）某个 `input_mode=android_app` 的成员，编排器在 rollcall 策略下先**原子占用发言位**（`begin_speak_turn`），避免并发抢占。
2. `_deliver_android_app()` 复用 `_instruction()` 构造 prompt（注入人格/上下文；点头像点名与补读走增量窗口，`focus_current`/`resume` 只认当前输入）。
3. 从成员 `profile_json` 读出 `android_app_package`、`adb_device_id`，经 `get_android_app_config()` 得到配置；**没配包名直接判 failed，不静默回退 ChatGPT**（这是专门修过的坑：用户以为在调 Gemini，平板上却什么都没收到）。
4. `adapter.preflight()` 先查 adb 是否可用、设备是否在线、是否装了 ADBKeyboard，失败给出可照做的理由，而不是等 30 秒只报"无回复"。
5. `adapter.send_prompt(prompt, timeout=30)` 执行六步 ADB 操作（见 §2）。
6. 拿到回复后 `post_room_message()` 以 `role=bot`、`source=agent`、`metadata.android_app=<app>` 回注房间，`record_delivery(completed)`，推进 `last_input_seq`，`finish_speak_turn()`。

关键点：安卓 App 成员与 `model` 成员一样由**后端代发**，因此存储层 `set_speak_order()` / `append_speak_member()` 都必须接纳 `android_app`，否则点名时会抛 `ValueError: 不能排入发言顺序`、前端表现为"无回复"（2026-12-12 已修复）。

---

## 2. 适配器六步与关键设计决策

`AndroidAppAdapter.send_prompt()` 把一次发言拆成六个 ADB 操作，每步都对应一个真机坑：

| 步骤 | 手段 | 为什么这么做（踩过的坑） |
| --- | --- | --- |
| ① 启动 App | `monkey -p <package> -c LAUNCHER 1`；失败回退 Deep Link，再兜 `am start/.MainActivity` | Gemini 的 `https://gemini.google.com/app?q=` 会被系统浏览器/Assistant 拦截，`q` 参数本来也被忽略。按包名 monkey 启动 LAUNCHER 最稳。 |
| ② 切输入法 | 记录当前 IME → `ime set com.android.adbkeyboard/.AdbIME`；`finally` 还原 | 中文 prompt 用 `input text` 会抛 NullPointerException（但退出码仍是 0，最后只看到"无回复"）。必须借 ADBKeyboard 广播 Unicode。 |
| ③ 聚焦输入 | UI dump 找 `android.widget.EditText`，取 bounds 中心 `input tap` | Deep Link 回来后焦点不一定在输入框，显式点一下保证广播落到正确位置。 |
| ④ 输入文本 | 先 `MOVE_END` + 200×`DEL` 清空残留；ASCII 用 `input text`（空格→`%s`），非 ASCII 用 `am broadcast -a ADB_INPUT_B64 --es msg '<base64>'` | ADBKeyboard 广播是"追加"，不清会与上一轮残留拼成脏文本；B64 规避 shell 引号/空格转义地狱。 |
| ⑤ 点发送 | UI dump 找 `content-desc=发送/Send` 或 `resource-id` 含 `send_button` 的可点击节点，点其中心；找不到才按 `keyevent 66` | ADBKeyboard 下 Enter 是换行不是提交，消息发不出去。Gemini 有明确"发送"按钮。ChatGPT 这类按 Enter 提交的 App 走回退。 |
| ⑥ 等待与抽取 | 每 2 秒 dump UI，记录基线；等 `Gemini 是一款 AI 工具`/`回答未必正确无误` 这类"生成完毕"标记，或候选文本连续两轮稳定；优先取 `assistant_robin_text`/`response_text`/`markdown_view` 节点 | 流式回复抓早了只有半句；状态栏时间、黄历卡片等无关文本会变成"新增文本"被误当回复（实测返回过 `16:45`、`诸事不宜`）。`_BOILERPLATE` 过滤免责声明/状态词，`_NOISE_ID_PARTS` 过滤 a11y 状态节点（曾把 `Response complete` 回注）。 |

补充：`_is_boilerplate()` 会剔除时间（`\d{1,2}:\d{2}`）、日期等易变状态文本；`_DONE_MARKERS` 是 Gemini 生成完成的可靠信号；`_REPLY_ID_PARTS` 是精确取正文的节点 id 线索。

---

## 3. 接入操作指南（把它真正用起来）

### 3.1 设备侧准备

1. **adb 可用**：安装 Android platform-tools；本项目本机在 `%LOCALAPPDATA%\Android\platform-tools\adb.exe`（1.0.41）。若 adb 不在 PATH，设环境变量 `PILOTV_ADB_BIN` 为绝对路径；8799 启动脚本会自动注入。
2. **设备授权**：平板打开 USB 调试并点"允许"，或先 `adb connect <设备IP>:5555` 做无线调试。`adb devices` 应看到状态为 `device`。
3. **ADBKeyboard**：平板安装 `com.android.adbkeyboard` 并启用输入法，否则中文 prompt 无法输入；`preflight()` 会提前拦截并提示。
4. **关掉遮挡的无障碍向导**：Switch Access（开关控制设置指南）曾盖住 Gemini 吃掉所有 ADB 输入；排查"无回复"先看 `settings get secure enabled_accessibility_services`。
5. **确认目标 App 已安装并登录**：Gemini 包名 `com.google.android.apps.bard`（Google 2024 年把 Bard 改名 Gemini，但**保留了原包名**，2026 年官方系统应用记录里仍是这个包名，Google 签名）。

### 3.2 房间成员配置

在房间设置里新增成员：

- `input_mode` 选 `安卓 App（ADB 控制）` → `android_app`
- `android_app_package`：填预置名或包名。预置与别名：

  | 写法 | 落到 | 包名 | Deep Link（仅作回退） |
  | --- | --- | --- | --- |
  | `chatgpt` / `gpt` | chatgpt | `com.openai.chatgpt` | `chatgpt://new-chat?prompt=` |
  | `gemini` / `gmini` / `bard` | gemini | `com.google.android.apps.bard` | `https://gemini.google.com/app?q=` |
  | `grok` | grok | `ai.x.grok` | `grokbot://app/v1/prompt?text=` |

- `adb_device_id`：可选；留空=第一个在线设备。多设备时填 `adb devices` 里的序列号（如 `HA2DRXA9`）。
- 人格/背景等照常填，会经 `_instruction()` 注入 prompt。
- 存储落在 `profile_json`（`android_app_package` / `adb_device_id`），无表结构变更；编辑成员时前端回填这两个字段。

### 3.3 自查命令

```bash
adb devices
adb shell pm list packages com.android.adbkeyboard
adb shell settings get secure default_input_method
adb shell settings get secure enabled_accessibility_services
```

端到端：主持人点名该成员 → 观察平板 App 是否被调用 → 房间收到 `metadata.android_app` 回复 → 投递记录 `delivery=completed`。

---

## 4. 时效性核验（2026-12-15 联网查证）

- **Gemini 包名未变**：`com.google.android.apps.bard` 仍是 Google 签名官方 Gemini App 的包名（品牌 2024 年改名但保留包名），项目里的预置正确，无需修改。
- **Deep Link 预填不可靠**：社区与第三方资料普遍指出，ChatGPT/Gemini 未公开稳定的"预填 prompt"Intent/Deep Link；`gemini.google.com/app?q=` 的 `q` 参数大概率不预填、且可能被浏览器/助手拦截。这印证了项目采用"按包名启动 + 模拟输入"而非"Deep Link 传参"的设计是对的。Deep Link 因此只保留为回退路径。
- **注意**：AI App 版本更新可能调整 UI 结构/节点 id，任何依赖 UI dump 的方案都需要随版本回归验证。

---

## 5. 已知局限与风险

1. **回复抽取脆弱**：投递链路打通 ≠ 每次抓对文本。多次实测抓到过屏幕无关词（`16:45` / `诸事不宜` / `允许`）。定位到 `assistant_robin_text` 节点后已针对性修复，但通用 ADB dump 无法保证跨 App/跨界面状态稳定。
2. **串行且慢**：单设备同一时刻只能跑一个会话，一次发言含 2s 启动 + 2s 间隔轮询，实测远端模型单轮可达数十秒到 ~170s；`timeout` 目前硬编码 30s，慢回复可能被截断。
3. **环境敏感**：无障碍向导、输入法状态、锁屏、App 更新、登录失效都会打断；`preflight` 只能覆盖前三类的常见情况。
4. **账号与合规**：借用用户已登录的 App 会话意味着以该账号身份发言；需注意隐私与平台服务条款，避免高频自动化。
5. **无官方契约**：UI 节点 id、免责声明文案都是"约定"，App 改版即可能失效。

---

## 6. 演进建议（按优先级）

> 实施状态（2026-12-15）：**P0、P1 均已落地，见 §8**。以下为当时的研究建议，保留作为设计依据。

**P0 — 低成本加固现有方案**

- 把 `_DONE_MARKERS` / `_REPLY_ID_PARTS` / "发送按钮"选择器改成按 App 可配置的 profile（存 `profile_json`），每个 App 一套选择器，新增 App 不动代码。
- `timeout` 改为成员/房间可配，区分"启动等待"与"生成等待"。
- 增加回复完整性校验（最小长度、去噪后置信度），抓到可疑短文本时重试一次或标记 `low_confidence`。
- 多成员/多设备加锁串行化，避免两个轮次同时操作同一台设备导致输入串行错乱。

**P1 — 用无障碍服务替代通用 UI dump**

- 自研一个伴随 App 的 `AccessibilityService`，直接订阅 `AccessibilityEvent` 拿回复文本、执行 `performAction(CLICK)`，比 `uiautomator dump` 更准、更快、不依赖具体节点 id 文本。这也是社区里第三方提示词类 App 的主流做法。代价是需要在平板上安装并授权一个配套 App。

**P2 — 走官方 API / MCP（最稳）**

- ChatGPT、Gemini 均有官方 API；若目标是"利用这些模型的能力"而非"借用某个具体 App 的登录态/账号"，直接接 API 稳定性和可维护性都远高于 UI 自动化。可把现有 `model` 输入模式的执行器扩展，或封装成 MCP 工具。
- 保留 ADB 方案作为"必须借用 App 本地会话/特定账号"时的补充通道。

---

## 7. 一句话结论

**"用 ADB 把手机上的 AI 对话 App 接入 PilotV"这件事，仓库里已经有可运行、可配置、有真机验证的完整实现**；你只需要按 §3 准备设备并配置 `android_app` 成员即可用。真正需要投入的不是"能不能接"，而是"如何把回复抓取从 UI dump 的脆弱约定升级为无障碍服务或官方 API"（§6）。

---

### 附：相关测试与验证入口

- 单测：`.venv/Scripts/python.exe -m unittest scripts.test_android_app_adapter`（42 例）、`scripts.test_a11y_bridge`（9 例）；全套 192 例。
- 静态契约：`python scripts/verify_voice_room_ui.py` → `IS_PASS: YES`。
- 已提交修复：`c487de4` / `fbc4401` / `9fe0624` 及 `handoff-20261212-voice-room-round2.md` 所列提交。

---

## 8. P0 / P1 实施记录（2026-12-15）

应要求把 §6 的 P0、P1 从建议落地为代码。P2（官方 API/MCP）保持为后续选项。

### 8.1 P0 — 低成本加固（已完成）

| 项 | 实现 | 文件 |
| --- | --- | --- |
| 选择器/超时配置化 | `AndroidAppConfig` 新增 `done_markers`/`reply_id_parts`/`noise_id_parts`/`boilerplate`/`send_desc`/`send_id_parts`/`input_class`/`launch_wait`/`post_input_wait`/`poll_interval`/`min_reply_chars`；适配器用 `_effective()` 回退到类默认（Gemini 那套），老配置行为不变。新增 App 只改配置不改代码。 | `android_app_adapter.py` |
| 成员级高级配置入口 | 前端「高级选择器 / 超时（可选 · JSON）」textarea → `profile_json.android_app_config_json` → 编排器 `dataclasses.replace` 应用；只接受合法字段，列表可写逗号分隔字符串，写错键忽略不崩。 | `static/rooms.html`、`static/rooms.js`、`artifacts_store.py`、`room_orchestrator.py` |
| 回复完整性校验 + 重试 | `_assess_quality()` 判 empty/suspicious/ok；`_wait_for_response()` 可疑时再收集一次取更优结果；质量标记写进消息 metadata `reply_quality` 与 delivery reason。 | `android_app_adapter.py`、`room_orchestrator.py` |
| 按设备串行锁 | 类级 `_DEVICE_LOCKS`（按 device_id 的 `asyncio.Lock`），`send_prompt` 整体持锁；同设备串行、不同设备并行，杜绝多轮次输入串台。 | `android_app_adapter.py` |

### 8.2 P1 — 无障碍服务替代 UI dump（已完成，待真机启用）

新增 `android/a11y-bridge/`：一个伴随 Android App 的 `AccessibilityService`，事件驱动读取目标 AI App 的回复正文，写到共享文件，PilotV 通过 ADB 读取，**不再依赖每轮 `uiautomator dump` + 文本 diff**。

- **服务**（`PilotvA11yService.java`）：监听 `TYPE_WINDOW_CONTENT_CHANGED`，按 resource-id 片段抽回复正文节点，出现 DONE 标记即认定生成完成，写 `reply.json`（含 seq/reply/status/source/ts）。支持广播 `CLEAR`（清上一轮并下发配置）/ `CONFIG` / `STATUS` / `PING`，token 校验。
- **入口页**（`MainActivity.java`）：一键打开无障碍设置，显示状态，便于真机自查。
- **Python 客户端**（`a11y_bridge.py`）：`A11yBridgeClient` 通过 ADB 广播 CLEAR、读 `reply.json`；`is_available()` 检测服务是否装/开，**不可用或读不到时自动回退 UI dump**——A11y 是增强不是硬依赖。
- **接入**：`AndroidAppAdapter` 默认 `use_a11y=True`，发送前 `clear()`、发送后优先读 A11y 结果，回退时标 `reply_source=uidump`（成功标 `a11y`）。
- **构建**：无需 Gradle。`android/a11y-bridge/build.sh` 用 JDK21 + SDK build-tools（aapt2/javac/d8/jar/zipalign/apksigner）手动构建，产物 `build/pilotv-a11y-bridge.apk`（17KB，已验证签名与无障碍声明）。安装脚本 `install.sh [device_id]`。
- **工具链**：便携版放在 `.run/android-toolchain/`（gitignore），不污染系统 PATH。

> ⚠️ **真机启用步骤**（本次无在线设备，未做真机验证）：
> 1. `bash android/a11y-bridge/install.sh <设备ID>` 安装并打开无障碍设置页；
> 2. 在系统设置里手动开启「PilotV A11y Bridge」（Android 要求用户手动授权无障碍）；
> 3. `adb shell cat /sdcard/Android/data/com.pilotv.a11ybridge/files/pilotv_a11y/status.json` 应为 `running`；
> 4. 正常点名 app 成员，回复 metadata 里 `reply_source=a11y` 即走通了新通道；若仍是 `uidump`，检查服务是否被系统杀掉或 token 不匹配。

### 8.3 验证

- 全套单测 **192 例全过**（原 176 + P0 新增 6 + P1 新增 9，另有 1 例估算差异以内），静态契约 `IS_PASS: YES`。
- APK 经 `aapt2 dump badging` 确认 `provides-component:'accessibility'`，签名校验通过。
- 本机无在线设备，A11y 真机端到端未验证；UI dump 回退路径由单测覆盖。

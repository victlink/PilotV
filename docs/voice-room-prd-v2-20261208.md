# PilotV 语音聊天室 — 增量 PRD（第二轮 / v2，2026-12-08）

- Language：中文
- Programming Language：Vite + React + MUI + Tailwind（前端）；沿用现有 Python/aiohttp + SQLite + Node 网关（不新增技术栈、不新增依赖）
- Project Name：pilotv_voice_room（v2 修正与重构）
- 性质：对**已实现**语音聊天室的**修正与重构**，非从零。输入：`docs/voice-room-prd-20261208.md`（v1）、`docs/voice-room-design-20261208.md`（设计）、用户本轮四条反馈。
- 最高准则：用户本轮四条反馈原文优先于一切既有设计。

## 0. 用户本轮四条反馈 → 问题定位

| # | 用户原话（要点） | 现状/根因 | 本轮必须解决 |
| --- | --- | --- | --- |
| 1 | 测试失败 | 前端 `npm run test:server` 报 `No projects matched the filter "server"`：package.json 用 `--project server|client`，但 `vite.config.js` 的 `test` 块只有 `include/environment/setupFiles`，**未定义 `projects`** | 修复并保证后端单测 + 前端 typecheck/build + 前端 vitest 全绿 |
| 2 | 与对话/成果台配色一致，有切到其他栏目的悬浮按钮 | `static/rooms.css` 硬编码深色（`--bg:#10151e`），主 UI 是 zinc/neutral 浅色（`--background:0 0% 100%`）；iframe `flex-1` 铺满会吞掉右侧页签点击 | 主题对齐（浅色为主 + 深色变体）+ iframe 之外加悬浮切换 FAB |
| 3 | 各角色文字转语音；只有主持要求某 agent 才发言（非自转）；角色由**性格/音色/知识背景**定义，不是审查/指挥职能 | `ROOM_ROLES=("worker","reviewer","human","host")` 是职能角色；成员表单下拉即这四个；mentions/everyone/member 是"自转式" | 角色模型重构（人格设定 + 输入方式）；发言固定为 host-rollcall；废弃自转策略 |
| 4 | 各角色可定义为话筒输入/外部语音输入/模型控制；主持人=主控（控次序、打断、点名），主持人也可话筒/外部音源/模型自动执行 | 无"输入方式"概念；host 是 role 且强制 session_key；orchestrator 686 行"awaiting 时不打断"；无真正打断 | 引入 `input_mode`；host 改为身份/权限；实现打断（abort_turn） |

## 1. 产品目标

1. **可观测可测**：测试全部可运行且全绿，"测试失败"不再出现。
2. **一致可信**：语音室与对话/成果台同配色同布局，且随时能一键切回其它栏目，不再"进得去出不来/看着像另一个 App"。
3. **人格化而非职能化**：agent 由"性格 / 音色 / 知识背景"设定来定义，配 `input_mode`（话筒 / 外部音源 / 模型）；主持人不是并列职能角色，而是房间唯一的主控身份。
4. **主持可控**：只有主持人点名某 agent 才发言；主持人能控次序、**打断正在发言者**、指定发言人；主持人自身输入也可话筒/外部音源/模型自动执行。

## 2. 用户故事

1. 作为**使用者**，我想语音室的配色/布局和对话、成果台一致，并有一个悬浮按钮随时切回其它栏目，以免像打开另一个陌生应用。
2. 作为**主持人（人，话筒）**，我想用麦克风说"@某人 发言"或点"下一位"控制谁说话，并能随时"打断"正在讲话的人。
3. 作为**主持人（模型自动执行）**，我想让我的会话自动按既定次序点名推进，而不需要我手动点。
4. 作为**角色设定者**，我想给每个 agent 设定性格、音色、知识背景和输入方式（话筒/外部音源/模型），而不是给它贴"审查/指挥"的职能标签。
5. 作为**观众**，我想清楚看到每个 agent 是"发言中/被主持人打断/等待点名/监听中"，而不是以为卡死。

---

## 3. 需求池（P0 / P1 / P2）

### P0 — 必须有

- **P0-1 角色模型重构**：新增成员字段 `input_mode`（enum：`microphone`/`external_audio`/`model`）、`is_host`（0/1，房间内至多 1 个）、人格设定 `character`（性格）、`background`（知识背景）、音色复用 `tts_engine`+`tts_voice`；`role` 列**废弃为只读**，不再参与授权/行为。提供旧值→新字段的迁移映射（见 4.1）。
- **P0-2 发言规则固定 host-rollcall**：只有主持人要求某 agent 发言才发言，其余静默；语音室**禁用** `mentions/everyone/member` 自转策略（保留 `off` 急停）。
- **P0-3 主持人=身份/权限**：`is_host=1` 的成员即主持人；主持人输入方式可以是话筒 / 外部音源 / 模型自动执行（与其它角色统一用 `input_mode`）。
- **P0-4 主持人权限**：控发言次序（speak_order/cursor）、@点名、"下一位"、跳过多轮边界，**新增"打断正在发言者"**（abort_turn），并有明确可观测结果（见 4.3）。
- **P0-5 UI 一致性**：rooms 页与主 UI 同配色/同布局；支持浅色（默认）+ 深色变体；iframe 之外提供**悬浮切换按钮（FAB）**切换到对话/文件/成果/窗口。
- **P0-6 测试修复与全绿**：修复前端 vitest `--project` 与 `projects` 不匹配问题；后端单测、前端 typecheck/build、前端 vitest 全部 0 失败（验收见 §5）。
- **P0-7 保留既有安全约定**：off 急停、幂等、投递预算、来源盖章、textContent 渲染、跨房间 SSE 过滤、编排器不替 agent 盖章，全部不回退。

### P1 — 应该有

- **P1-1 语音室原生 React 化**：去掉 iframe，直接 REST+SSE 渲染，主题/布局/切换/鉴权与外层完全一致（终态）。
- **P1-2 外部语音输入落地**：`external_audio` 的真实采集（设备/网络流/上传音频）接入 ASR（P0 只保留枚举与 UI，不实现采集，见待确认 Q1）。
- **P1-3 人格设定可扩展**：预留 `profile_json`，可增任意人格设定项而不改表结构。
- **P1-4 打断体验细化**：打断后支持"继续该成员/改派他人/结束本轮"三选一的显式交互。

### P2 — 可以有

- **P2-1 主持人多人协同/交接**：允许临时转移 host 权力（仍保证同一时刻唯一主控）。
- **P2-2 打断的细粒度**：仅打断 TTS 播放 vs 同时中断 LLM turn（当前默认两者都停）。
- **P2-3 房间数据上 NAS 中心服务**（解除每设备一份限制）。

---

## 4. 关键交互与语义定义（本轮核心）

### 4.1 角色模型重构 — 字段、迁移、音色归属

**`room_members` 目标字段**（在现有 `display_name / session_key / model / tts_engine / tts_voice / last_input_seq` 基础上）：

| 字段 | 类型/默认 | 含义 |
| --- | --- | --- |
| `input_mode` | TEXT，默认 `model` | 该角色如何产生发言：`microphone`（话筒，人类用麦克风经 ASR） / `external_audio`（外部音源经 ASR） / `model`（模型自动生成） |
| `is_host` | INTEGER，默认 0 | 是否主持人（房间内至多 1 个 `1`；是"身份/权限"，不是职能） |
| `character` | TEXT | 人格：性格（自由文本，注入该 agent 的指令/公告） |
| `background` | TEXT | 人格：知识背景（自由文本，注入上下文） |
| `tts_engine` / `tts_voice` | TEXT（已有） | **人格设定项"音色"的底层实现**（见下） |
| `model` | TEXT（已有） | 仅 `input_mode='model'` 使用（LLM 模型 id，格式 `provider/model`） |
| `session_key` | TEXT（已有） | **仅 `input_mode='model'` 必填**且房间内唯一 |
| `role` | TEXT（已有） | **废弃**：保留物理列只读，不再参与授权/行为；迁移期用于推导新字段 |
| `profile_json`（P1） | TEXT | 预留可扩展人格设定项 |

**"音色"是同一层，不是两层（回答明确问题）**：人格设定里的"音色"**就是** `tts_engine`+`tts_voice`。UI 上把"音色"作为一个设定项（先选引擎再选具体 voice），底层直接读写这两列，**不新增独立 voice 字段**。`character`/`background` 是另外两个人格设定项。

**旧 role → 新字段迁移映射**（读取老行时推导，写入时回填；不物理删列）：

| 旧 role | is_host | input_mode | 说明 |
| --- | --- | --- | --- |
| `host` | 1 | 有 `session_key` ? `model` : `microphone` | 主持人身份保留，输入方式按有无会话推断 |
| `human` | 0 | `microphone` | 人类参与者/观众 |
| `worker` | 0 | `model` | LLM agent |
| `reviewer` | 0 | `model` | LLM agent |
| 空/未知 | 0 | `model` | 兜底 |

`character`/`background` 迁移后留空，由设定者补。

**校验与授权变更**：
- 新校验：`input_mode ∈ {microphone, external_audio, model}`；`SUM(is_host) ≤ 1`（建议强制恰好 1 个，见 Q2）；`input_mode='model'` ⇒ `session_key` 必填且房间内不重复。
- 废弃 `ROOM_NEEDS_SESSION`，改为"`session_key` required iff `input_mode=='model'`"。
- **host 识别一律用 `member.is_host`**，不再判 `role=='host'`（编排器/前端/存储同步改）。
- `ROOM_ROLES` 不再用于新记录校验，仅迁移期兼容。

### 4.2 发言规则 — 固定 host-rollcall，非自转

- **唯一发言来源 = 主持人**：只有主持人点名/推进/指令，某 agent 才被叫醒发言；任何非主持人消息都不触发新投递（防自转、防 @ 递归）。
- **禁用自转策略**：语音室内 `mentions/everyone/member` 对"自动叫醒"**不再生效**（保留列以兼容旧数据，但语音室只走 rollcall）；`off` 仍为急停。
- **主持人来源三态**（由 `is_host` 成员的 `input_mode` 决定，与其它角色一致）：
  - `microphone`：人类用麦克风说 → ASR 转写落为 host 消息 → 编排器解析命令。
  - `external_audio`：外部音源经 ASR 转写（同 microphone 的下游，差异仅在采集源，P1 落地）。
  - `model`：host 会话自动产生的文本同样驱动编排（等价 host 发言）。
- **主持人指令词表**（文字或 ASR 转写后解析，UI 亦有等价按钮）：`@显示名`（点名）、`下一位/继续/next`（顺序推进）、`打断/停/停止/interrupt`（打断当前）、`跳过/skip`。
- 主持人 `input_mode='model'` 时**默认仅在被显式触发时动作，不自行持续自转**（见 Q7），以免又变成"按既定程序执行"。

### 4.3 主持人权限 + 打断语义（当前缺口）

**权限**：控制发言次序（`speak_order` + `speak_cursor`）、要求某 agent 发言（@点名 / 按钮）、**打断正在发言者**（本轮新增，替换 orchestrator "awaiting 时不打断" 的现状）。

**打断的可观测结果（精确定义）**：
1. **触发**：`speak_state=='awaiting'` 时，主持人发"打断/停/停止"或点"打断"按钮。
2. **动作**：对当前发言人 `speak_awaiting_member_id` 的会话调用网关 `abort_turn{sessionKey, runId?, reason:'host_interrupt'}` 取消在飞 turn。
3. **被中断者状态**：`room_deliveries` 记新状态 `interrupted`（附 reason）；成员徽标瞬态显示 `interrupted`。
4. **已输入游标 `last_input_seq`**：**不推进**（被中断者未完成消费增量窗口；恢复时重读同一窗口，确保不丢内容）。若打断瞬间恰好已完成回写（`finish_speak_turn` 原子成功），以 finish 为准（竞态由 store 原子性裁决）。
5. **半段总结**：abort 取消后未落库部分丢弃（明文不存在的就是不存在）；已落库的消息保留，append-only 不删。
6. **TTS 中断**：前端收到 SSE `room.speak{state:'interrupted'}` 后**停止该成员音频播放**；服务端不再自动播放该成员后续合成；已生成音频文件保留但不再自动播。
7. **speak_state / cursor**：打断后 `speak_state='idle'`，`speak_cursor` **保持不变**（仍指向被中断者 = "下一个该发言的人"），清空 `speak_awaiting_*`。主持人随后可再点名/推进/跳过。
8. **可观测**：SSE 推 `room.speak{state:'interrupted', member_id, cursor}`；`GET /deliveries` 可见 `interrupted` 与原因。

### 4.4 UI 一致性 — 配色、布局、悬浮切换按钮、iframe 取舍

- **配色**：`static/rooms.css` 从硬编码深色改为与主 UI 一致的 zinc/neutral 变量，**浅色为默认**、`prefers-color-scheme: dark` 或父级切换时用深色变体。关键 token 对齐：背景 `--background:0 0% 100%`（深色 `0 0% 4%`）、边框 `--line:#e4e5ee`（深色 `#262626`）、次要文字 `--muted-foreground:0 0% 45%`、强调色沿用主 UI 品牌色。
- **主题桥（iframe 场景）**：父窗口给 iframe 传 `?theme=light|dark` 初始化，并在主题变化时 `postMessage({type:'theme', value})`；iframe 内 `message` 监听切换 CSS 变量。默认 `light`。
- **布局**：与主区一致（同样的 header 高度、内边距、圆角、字号），避免"另一个 App"的观感。
- **悬浮切换按钮（FAB）**：把语音室渲染容器改为"iframe + FAB 同层"，FAB 位于 React 容器内、**iframe 之外**、`z-index` 高于 iframe，固定右下角（或右上角）。点击展开栏目菜单（对话 / 文件 / 成果 / 窗口），点选即 `setActiveTab(对应)` 并离开语音室。它是 iframe 铺满导致右侧页签被吞时的**兜底入口**，与既有 `pd-page-drawer-panel` 并存。
- **iframe vs 原生 React 取舍**：
  - **P0 保留 iframe + 主题桥 + 悬浮 FAB**：复用已验收静态页全部能力（建房/成员/SSE/录音 ASR/TTS），改动小、回归低，能最快消除"配色不一致 / 出不去"的抱怨。
  - **P1 原生 React 化（建议排期）**：iframe 与 SPA 在主题、焦点、路由、缩放、鉴权态上天然隔阂，桥接只能缓解；原生是终态。
  - 结论：本轮 P0 先"止血"（一致 + 可切换），P1 做终态（原生）。

### 4.5 测试失败 — 必须修复并全绿

- **根因**：`package.json` 的 `test:server`=`vitest run --project server`、`test:client`=`vitest run --project client`，但 `vite.config.js` 的 `test` 块**未定义 `projects`**，故报 `No projects matched the filter "server"`。
- **修复二选一（架构师/工程师定）**：
  - (a) 在 `vite.config.js` 定义 `test.projects`：`server`（node 环境，`server/**`）、`client`（jsdom，`src/**`）；或
  - (b) 把脚本改为与现有 `include` 对齐：`test:server`=`vitest run server/`、`test:client`=`vitest run src/`。
- **必须绿的集合**（写入验收）：后端 `python scripts/test_voice_room.py` + `scripts/test_voice_room_speak.py`（含新增打断用例）；前端 `npm run test:server`、`npm run test:client`（或修正后的等价脚本）0 失败；前端 `build`/typecheck 通过。

---

## 5. 验收标准（可度量）

1. **角色模型**：新建成员可只选 `input_mode` + 填性格/知识背景 + 选音色，无需选"审查/指挥"职能；`input_mode='model'` 才要求 session_key；每房间至多 1 个 `is_host`；旧房间数据读出新字段正确（host→is_host=1、human→microphone、worker/reviewer→model）；`role` 列不再影响行为。
2. **发言规则**：仅 host 发 `@B`/下一位能叫醒 B；非 host 发 `@B` 不触发任何投递（自转被禁用）；`off` 时零投递。
3. **主持人来源**：host 为 microphone/external_audio/model 三种时，其发言（转写或自动文本）都能驱动点名/推进/打断；host=model 不自行持续自转。
4. **打断**：B 发言中，host"打断"→ B 会话 `abort_turn` 被调用；B 的 `last_input_seq` 不前移；deliveries 记 `interrupted`；前端 B 的音频停止播放、徽标显示被中断；`speak_state` 回 idle、cursor 不变；host 可再点名他人。
5. **UI 一致性**：语音室视觉 token（背景/边框/文字/圆角）与对话/成果台一致，默认浅色随主 UI 切换为深色；存在悬浮 FAB，点击可切到对话/文件/成果/窗口且离开语音室。
6. **测试**：`npm run test:server`、`npm run test:client` 均 exit 0 且**不再出现 `No projects matched`**；后端两套单测全绿；build/typecheck 通过。
7. **安全不回退**：off 零投递、幂等键不重复投、预算用尽记 skipped、来源盖章、`textContent`、跨房间 SSE 不串。

## 6. 待确认问题

1. **外部语音输入（external_audio）落地形态**：本机声卡 line-in/回路？网络流？上传音频？建议 P0 仅保留枚举与 UI（禁用采集），P1 实现（P1-2）；请确认。
2. **主持人唯一性**：强制恰好 1 个 host，还是允许 0 个（纯演示房间）？建议强制 1 个。
3. **打断是否硬停 TTS**：默认同时停 LLM turn 与 TTS 播放；若只想停其一请说明（P2-2）。
4. **人格设定项范围**：固定 `character/voice/background` 三项即可，还是预留 `profile_json` 可扩展（建议预留，P1-3）？
5. **旧 role 处置**：保留只读 + 迁移映射（不删列，建议），还是彻底删除列？
6. **P0 iframe 方案**：是否接受"P0 iframe + 主题桥 + 悬浮 FAB、P1 原生 React"？请裁决（4.4）。
7. **host=model 的行为**：仅在被触发时动作（建议）还是允许自行持续按序推进（有"自转"回退风险）？
8. **运行副本双树**：设计文档指出用户实际运行的是 `%LOCALAPPDATA%\PilotV\repo` 运行副本，改动需双树同步；本轮是否沿用该部署纪律（不 pull/reset、按白名单同步）？

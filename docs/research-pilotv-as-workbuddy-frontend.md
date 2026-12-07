# PilotV 作为 WorkBuddy 前端的技术可行性研究

> 结论日期：2026-11-16　｜　环境：Windows 11 + WorkBuddy 桌面版 5.11.3（CLI `@genie/agent-cli` 2.176.0）
> 本文所有"事实"均在**本机实测**过，实测方法见第 8 节，未验证项见第 9 节。
>
> **更正（同日后续实测）**：路线 C 原文假设"`cbc --serve` 自带可嵌入的 Web UI"，该假设**不成立**——本机 serve 首页明确写着 `Web UI is not built`，安装目录也无 `web-ui` 构建产物。路线 C 的可行实现改为"C0 并列窗口 + MCP"或"C1 自研薄会话页直连 ACP"。详见 [`route-c-implementation-research.md`](route-c-implementation-research.md)。第 5/7 节中涉及"嵌 Web UI"的表述以该文档为准。

## 1. 结论

**技术上成立，且比预期更彻底：WorkBuddy 可以完全脱离它自己的界面被外部驱动。**

WorkBuddy 的执行内核就是它内置的 CodeBuddy Code CLI（`codebuddy` / `cbc`），它同时提供四种程序化入口：headless 流式 JSON、HTTP 服务（REST + ACP over SSE）、stdio 版 ACP、以及内嵌 SDK。我用一个纯 curl 的客户端跑通了 `initialize → session/new → session/prompt → 流式事件 → 结果` 全链路（`session/new` 的成功不是稳定可复现的，见 3.3），唯一失败原因是**这个 CLI 进程没有登录**（与本机桌面端登录态分离），不是架构问题。

但要区分两件事：

| 问题 | 答案 |
|---|---|
| WorkBuddy 能不能被当成"执行内核"外挂？ | **能**，ACP 是公开标准，且实测可用 |
| PilotV 现有 UI 能不能直接改个配置就指向 WorkBuddy？ | **不能**，PilotDeck 前端与它自己的网关 WS 协议强耦合（约 66 类下行帧、前端侧约 157 个分支），中间必须有一层桥 |
| 值不值得做？ | 取决于目标是"替换对话界面"还是"让成果台接住 WorkBuddy 的产出"。**后者收益高、成本低，建议先做后者。** |

三档方案的取舍见第 5 节，推荐路线见第 7 节。一句话建议：**别换 PilotDeck 的对话面，把 PilotV 收敛成"成果台 + 网关"，让 WorkBuddy 通过 MCP 发布成果、通过 ACP 接收返工指令。**

## 2. 两侧到底是什么

### 2.1 PilotV 侧（本仓）

| 层 | 实现 | 与"执行内核"的关系 |
|---|---|---|
| 前端 | 上游 OpenBMB/PilotDeck Web UI，整份 vendor 进仓（`pilotdeck-mobile/upstream-official/`，AGPL-3.0） | 只是**客户端**，通过 WebSocket 帧与后端对话 |
| 后端 | PilotDeck 自带 agent 内核（`src/agent/loop/AgentLoop.ts`），`src/cli/createLocalGateway.ts` 是组装根（composition root） | 内核**自闭环**：自己的路由、上下文、工具调度、权限、会话 |
| 成果台 | 本仓自研 aiohttp + SQLite，37 条 REST（8799） | **与 agent 无关**，能被任何 agent 调用 |
| MCP 侧车 | `artifacts-mcp.mjs`（8801），4 个工具 | agent 侧标准入口 |
| 网关 | `service/pilotv_gateway.mjs`（5186），按 Cookie 转发到 `devices.json` 里的设备 | 与 agent 无关 |

关键判断：**`src/adapters` 是消息渠道适配（飞书/Slack/Telegram 等 16+ 个），不是"可插拔 agent 后端"。** PilotDeck 没有"换一个 CLI 来干活"的官方插槽。`AgentRuntimeDependencies` 确实是个依赖注入点，但 `AgentLoop` 的契约（`AgentEvent` / `AgentSession` / `AgentTurnResult`）很厚，要实现一个 ACP 支撑的 AgentLoop，等于改 vendor 代码——与上游升级直接冲突。

### 2.2 WorkBuddy 侧

安装位置：`C:\Program Files\WorkBuddy\`。内嵌 CLI 在
`resources/app.asar.unpacked/cli/`，包名 `@genie/agent-cli` v2.176.0，
bin 名 `codebuddy` / `cbc` / `codebuddy-code`。

`cbc --help` 暴露的能力（节选，均为原样）：

| 能力 | 参数 | 意义 |
|---|---|---|
| headless 单次 | `-p/--print` + `--output-format text\|json\|stream-json` | 可脚本化，含实时流 |
| 双向流 | `--input-format stream-json` | 可长驻喂输入 |
| **HTTP 服务** | `--serve`（Web UI + REST API + ACP over HTTP SSE） | WorkBuddy 桌面端自己就用它起 sidecar |
| **ACP** | `--acp`、`--acp-transport stdio\|streamable-http` | 公开标准协议（Zed 的 Agent Client Protocol） |
| 会话 | `--session-id`、`-r/--resume`、`--fork-session`、`-c/--continue` | 可复用/分叉已有会话 |
| 权限 | `--permission-mode default\|acceptEdits\|plan\|auto\|bypassPermissions\|dontAsk` | 前端可控制审批强度 |
| 扩展 | `--mcp-config`、`--agents`、`--plugin-dir`、`--settings` | 可注入 MCP 与自定义 agent |
| 隔离 | `--sandbox container\|<e2b url>` | 可容器化执行 |
| 鉴权 | `--auth password\|none`（serve） | 默认 password |

## 3. 实测证据（本机，2026-11-16）

启动一个独立探针实例：

```bash
node ".../cli/bin/codebuddy" --serve --port 18499 --auth none --no-session-persistence
```

### 3.1 发现的路由面

`/api/v1/*` 共 40+ 组，与"做一个前端"直接相关的：

```
/api/v1/acp/connect        POST   建立 ACP 连接 → {connectionId, sessionToken}
/api/v1/acp                POST   JSON-RPC over HTTP SSE（需 header acp-connection-id）
/api/v1/sessions           GET/POST  会话列表与创建
/api/v1/sessions/{id}      会话详情
/api/v1/sessions/{id}/history | /replay | /reply | /rename
/api/v1/sessions/live | /pins | /workspaces | /across-projects
/api/v1/jobs, /runs, /workers, /bus, /metrics, /traces
/api/v1/pty/*, /process/*, /fs/list, /fs/locate
```

### 3.2 ACP 握手成功

```http
POST /api/v1/acp/connect           → {"connectionId":"01a1e15b-...","sessionToken":"L9IF..."}
POST /api/v1/acp   (Accept: application/json, text/event-stream)
     {"method":"initialize","params":{"protocolVersion":1,...}}
```

返回的 `agentCapabilities`：

```json
{"promptCapabilities":{"image":true,"embeddedContext":true},
 "mcpCapabilities":{"http":true,"sse":true},
 "loadSession":true,"delegateToolsSupport":true,
 "mainAgentSupport":false,"multitaskSupport":true,
 "codeModeSupport":true,"metaPromptSupport":true}
```

`authMethods`：`iOA` / `external`（Google/Github）/ `internal`（微信）/ `selfhosted`（企业域名）。
**这很关键**：登录这件事 ACP 协议本身有 `authenticate` 方法，前端可以在自己界面里发起登录，不必逼用户去开终端。

### 3.3 会话创建：鉴权判定点不唯一（重要）

第一次试探时，`session/new` 直接返回了 `config_option_update`，带完整权限模式
`default(Always Ask)` / `acceptEdits` / `plan` / `auto(AI 分类器)` 等，看起来"未登录也能建会话"。
但在随后用脚本重跑（同样的 `--auth none` 实例、新的 connection）时，`session/new` 直接报
`Authentication required`。

这个不一致本身是结论的一部分：**鉴权可能在 initialize、session/new、session/prompt 三处中的任意一处触发，
不能依赖"某一步没拦就代表可用"。** 设计桥接层时必须三处都处理，且以首次真实 prompt 的结果为准。

### 3.4 发 prompt：全链路通，只差登录

`session/prompt` 正常流式返回 `session/update`（含 `agentPhase: idle→preparing` 等），最终：

```json
{"result":{"stopReason":"refusal",
  "_meta":{"codebuddy.ai/errorMessage":
    "{\"code\":-32000,\"message\":\"Authentication required\",
      \"details\":\"Authentication required. Please use /login command...\"}"}}}
```

即：**协议、会话、流式、错误上报全部正常工作，唯一缺口是 CLI 账号未登录。**

### 3.5 登录态为什么是独立的

- CLI 用 `~/.codebuddy/`（本次探针首次运行时新建），凭证在 `~/.gem/credentials`（本机不存在）。
- 桌面端用 `~/.workbuddy/`（`security/`、`settings.json` 等，加密存储）。
- 两者不互通。所以"桌面能聊天"不等于"CLI 能执行"，必须一次性 `cbc /login`。

另：`--auth none` 仍是**双重保险**——`/health` 无 Bearer 返回 401。这点对安全设计是好事。

## 4. 四条可对接的接口面

| 入口 | 稳定性 | 鉴权 | 并发/多会话 | 适配成本 | 适配建议 |
|---|---|---|---|---|---|
| **ACP stdio**（`cbc --acp`） | ★★★ 公开标准 | 进程级（登录态） | 一进程一连接 | 低 | 适合"一次性任务/CI 式调用" |
| **ACP over HTTP**（`--serve` + `--acp-transport streamable-http`） | ★★ 标准协议 + 私有承载 | Bearer password | 多会话、可复用 | 低 | **推荐**，长驻 daemon |
| **REST `/api/v1/*`** | ★ 内部/未公开 | Bearer password + connectionId | 强 | 中 | 只用于会话列表/历史等辅助能力 |
| **headless `-p --output-format stream-json`** | ★★★ 稳定 | 登录态 | 一次一进程 | 最低 | 返工唤醒、定时任务最省事 |

选型要点：**协议层用 ACP（标准、有版本号、别人也在维护），只在 ACP 覆盖不到的地方（会话目录、历史检索）回落到私有 REST。** 私有面加一层版本探测与降级，不要把业务逻辑挂上去。

## 5. 三条落地路线

### 路线 A：薄桥（PilotDeck UI ⇄ ACP）——"真·PilotV 当 WorkBuddy 前端"

```
浏览器 ──WS(gateway 协议)──> pilotv-agent-bridge ──ACP over HTTP──> cbc --serve ──> 模型/工具
```

- 改造点：新增独立 Node 服务，一端实现 PilotDeck 网关的 WS 帧，一端做 ACP client。**不碰 vendor 代码** → 上游升级零冲突。
- 难点：帧对齐。PilotDeck 下行帧约 66 类，前端分支约 157 个。但这些不是都要，**MVP 只需 ~12 类**：
  `hello/hello_ok`、`message_start`、`assistant_text_delta`、`assistant_thinking_delta`、
  `message_end`、`permission_request`、`agent_status`、`config_changed`、
  `model_selection_changed`、`plan_mode_changed`、`error`、`cancelled`。
- 降级策略：`elicitation_request`（ask-user）、`subagent_model_event`、`context_budget`、`steer_*` 先按"忽略/默认值"处理，UI 会退化成"少了几个高级功能"而不是崩。
- 工作量：MVP 单人 1–2 周；覆盖度高一些再 1 周。**这是三条路线里唯一能拿到"PilotV 界面 + WorkBuddy 内核"完整体验的**。

### 路线 B：换内核（在 PilotDeck 里实现 ACP 版 AgentLoop）

- 改造点：改 `src/cli/createLocalGateway.ts` 装配 + 实现一套满足 `AgentEvent/AgentSession/AgentTurnResult` 的循环。
- 优点：UI 侧零改动，所有帧天然正确。
- 代价：动 AGPL vendor 代码；每次同步上游都要合并冲突；PilotDeck 的上下文/压缩/工具调度/权限全都作废。
- 结论：**不推荐**。投入产出比最差，且永久背上合并负担。

### 路线 C：组合式（PilotV 当"成果台壳"，对话用 WorkBuddy 自己的界面）

- 做法：PilotV 保留网关 + 成果台 + 品牌壳；对话区直接嵌 `cbc --serve` 的 Web UI（或跳转 WorkBuddy 桌面端）。
- 优点：**几天就能用**，100% 保真（权限、plan、子 agent、elicitation、附件全都在），零逆向。
- 缺点：两个 UI 拼在一起，品牌与交互不统一；会话模型两套。
- 结论：作为**过渡与兜底**性价比极高，尤其是想让团队先用起来的时候。

### 路线 D（增量，非替代）：WorkBuddy 作为"执行器"接入现有闭环

这是与 A/C 正交的一条，也是我认为**最该先做**的：

```
成果台(8799) ──MCP(4 tools)──> WorkBuddy 发布成果 / 读返工意见
成果台 /apply ──dispatch──> cbc -p --resume <session> "按意见返工：..."
```

- 现状：PilotV 的 `/apply` 三通道已含"dispatch 唤醒 agent"，把目标从"PilotDeck 自己的 agent"换成"cbc headless 进程"即可。
- 成果台本身 agent 无关，**任何执行者都能接**，这是 PilotV 真正的护城河。
- 工作量：天级。

## 6. 能力差距（PilotDeck UI 需要 vs ACP 能给）

| PilotDeck UI 概念 | ACP 对应 | 覆盖 |
|---|---|---|
| 文本流 / 思考流 | `agent_message_chunk` / `agent_thought_chunk` | ✅ |
| 工具调用与状态 | `tool_call` / `tool_call_update` | ✅ |
| 权限审批 | `session/request_permission` | ✅ |
| 计划模式 | `session/set_mode` + `plan` 更新 | ✅ |
| 模型/模式切换 | `models` / `modes` / `config_option_update` | ✅ |
| 会话恢复 | `session/load`（`loadSession:true`） | ✅ |
| 斜杠命令 | `available_commands_update` | ✅ |
| 图片/嵌入上下文 | `promptCapabilities.image/embeddedContext` | ✅ |
| ask-user 表单（elicitation） | 无直接对应 | ⚠️ 需降级 |
| 子 agent 模型事件 | 部分（`delegateToolsSupport`） | ⚠️ 部分 |
| 上下文预算/压缩提示 | 无 | ❌ 自算或省略 |
| 打断/转向（steer） | `session/cancel` 可覆盖"停"，细粒度 steer 无 | ⚠️ 部分 |

结论：**核心对话体验可 1:1；高级能力会有可见缺失，但不致命。**

## 7. 推荐路线（分阶段）

**阶段 0（半天，已完成 80%）**：用 `scripts/acp_probe.mjs` 验证登录后的完整往返。补 `cbc /login` 一次即可。

**阶段 1（天级）路线 D**：让 WorkBuddy 通过 MCP 发布成果、通过 `cbc -p --resume` 接返工。
此时 PilotV 已是"WorkBuddy 的成果台"，价值立刻兑现，且不赌任何私有协议。

**阶段 2（1–2 周）路线 C**：对话区先嵌 `cbc --serve` 的 Web UI，让"一个入口里既有对话又有成果台"成立。

**阶段 3（1–2 周）路线 A**：若品牌/交互统一成为刚需，再写薄桥把对话面换成 PilotDeck UI。
到这一步 ACP 已被阶段 0 验证过、WorkBuddy 侧行为也被阶段 2 摸清了，风险最低。

**不做的**：路线 B。

## 8. 复现方法

```bash
# 1) 起一个 daemon（仅回环，务必带 password）
node "<WorkBuddy>/resources/app.asar.unpacked/cli/bin/codebuddy" \
  --serve --port 18499 --auth password --host 127.0.0.1 --no-session-persistence

# 2) 用探针跑 ACP 往返
node scripts/acp_probe.mjs --base http://127.0.0.1:18499 --password <pwd> \
  --cwd C:/Users/music/projects/pilotv --prompt "只回复 POC-OK"

# 3) 私有 REST 观察
curl -H "Authorization: Bearer <pwd>" http://127.0.0.1:18499/api/v1/sessions
```

## 9. 关键约束与风险

| # | 约束 | 影响 | 应对 |
|---|---|---|---|
| 1 | **CLI 登录态与桌面端分离**（`~/.gem/credentials` vs `~/.workbuddy`） | 不登录则 `stopReason:"refusal"`，任务全失败 | daemon 侧一次性 `cbc /login`；或在桥里调 ACP `authenticate` 走网页登录 |
| 2 | **`--serve` REST 为内部协议，无公开文档** | WorkBuddy 升版可能变 | 只作辅助；主协议走 ACP；加版本探测 + 降级 |
| 3 | **`@genie/agent-cli` 不在 npm 公开**（registry 404） | NAS（Linux）/jx88 无法 `npm i -g` 装 CLI | 执行节点限定 win/mac 桌面机；`devices.json` 语义要从"能跑 PilotDeck"改为"装了 WorkBuddy" |
| 4 | pilotdeck 前端协议厚（66 帧 / 157 分支） | 桥的工作量集中在这 | 只映射 12 类核心帧 + 降级表；不追求全量 |
| 5 | **AGPL-3.0**（vendor 的 PilotDeck） | 改 vendor 即需开源 | 桥做**独立进程**、走网络协议，不构成衍生作品（需法务确认） |
| 6 | `--serve` 本质是**本地 RCE 入口** | 任何本地进程可执行命令/读写文件 | 必须 `password`、仅绑回环、token 由 PilotV 网关于**服务端**持有，**绝不下发浏览器** |
| 7 | ACP 的写者接管（`takeWriter`） | 多前端同时连同一会话会互斥 | 一个会话只允许一个前端持有 writer；网关侧加会话锁 |
| 8 | 单账号并发与配额 | 多设备同时重活会排队/限流 | 每台执行设备一个 daemon + 独立账号，避免共享 |

## 10. 未验证项（诚实清单）

1. **登录后的真实模型往返**——本机未登录，未能跑到 `agent_message_chunk`。这是唯一的"最后一公里"未验证。
2. Linux/macOS 能否跑同一份 CLI 运行时（`@genie/agent-cli` 未公开；桌面端只发 win/mac）。
3. `--serve` 的多会话并发上限、内存占用、长驻稳定性（未压测）。
4. ACP `authenticate` 的完整交互流程（扫码/浏览器回调）在第三方客户端里的可行性。
5. AGPL 边界需法务判断（桥接进程走网络协议是否构成衍生）。
6. WorkBuddy 桌面端 `wbipc` 管道（`\\.\pipe\wbipc-*`）能否用于"接管桌面端已有会话"——本次未尝试，也不建议依赖。

## 11. 一句话总结

PilotV 当 WorkBuddy 的前端**不是能不能的问题，是接哪一层的问题**：
接"对话层"要写桥（1–2 周，可控）；接"成果层"几乎零成本（天级，收益最大）。
**先把成果台这条接上——它本来就不关心谁来干活。**

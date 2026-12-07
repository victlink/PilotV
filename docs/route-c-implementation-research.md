# 路线 C 实施方案与功能边界（PilotV 外壳 + WorkBuddy 执行）

> 2026-11-16 本机实测。本文修正上一份研究报告里对路线 C 的一个错误前提。

## 0. 先修正一个前提：没有可嵌入的 WorkBuddy Web UI

上一版报告写的是"对话区直接嵌 `cbc --serve` 的 Web UI"。**这条在本机版本不成立。**

启动 `--serve` 后访问首页，原文是：

```
<h1>CodeBuddy Gateway</h1>
<p>Web UI is not built. Use the API endpoints directly, or build the Web UI:</p>
<p><code>cd src/node/remote-gateway/web-ui && npm run build</code></p>
```

并且安装目录里确实没有 `web-ui` 构建产物（`resources/app.asar.unpacked/cli/` 下无相关目录）。
`--open` 打开的也是这个占位页。`resources/app.asar` 里的 renderer 是 **Electron 专用**构建，
依赖桌面端 preload/IPC，不能塞进浏览器 iframe。

顺带验证：WorkBuddy 桌面端的两个 Remote Control 端口（本机 60191 / 55041）首页也只是同款占位页，不是可嵌入的会话界面。

**结论：路线 C 仍然可做，但"嵌入官方 Web UI"这条路不存在。可行的是下面 C0 / C1 两种。**

## 1. 实测到的可用 API 与两个坑

### 1.1 两条执行接口

| 接口 | 形态 | 实测结果 |
|---|---|---|
| `POST /api/v1/acp/connect` + `POST /api/v1/acp` | JSON-RPC over SSE | ✅ 全链路通（initialize / session/new / session/prompt 都拿到事件），有状态、可续接 |
| `POST /api/v1/runs` + `GET /api/v1/runs/{runId}/stream` | 简化"发一条→看流" | ⚠️ 能拿到 `runId`，但只适合即发即看 |

### 1.2 坑一：`runs` 的文档与实现不一致

内嵌 OpenAPI 写的是 `{text, sender}`，实际请求被拒：

```
{"error":{"code":"BAD_REQUEST","message":"Invalid generic message format: missing required fields (id, type)"}}
```

真实可用的 body：

```json
{"id":"m1","type":"user","text":"只回复 POC-OK","sender":{"id":"pilotv","name":"PilotV"}}
```

### 1.3 坑二：`runs` 的 SSE 不重放

跑完后立刻再开 `GET /api/v1/runs/{runId}/stream` 得到
`{"error":{"code":"RUN_NOT_FOUND","message":"Run not found or already completed"}}`。
也就是**流必须随发随开，错过就没了**；刷新页面、断线重连都会丢结果。
→ 有状态的会话界面必须用 ACP，不能用 `runs`。

### 1.4 坑三：`--base-path` 对 API 无效

实测 `--base-path /buddy` 后 `GET /buddy/` 返回 `No mapping found: GET /buddy/`。
所以想让 cbc 挂在 PilotV 网关的 `/buddy/` 下面，**必须在网关侧剥前缀**，不能指望 cbc 自己接。

## 2. 路线 C 的三种实现方式

| 方式 | 做法 | 开发量 | 保真度 | 判断 |
|---|---|---|---|---|
| **C0 · 并列窗口** | WorkBuddy 桌面端照常用，PilotV 只当成果台；WorkBuddy 经 MCP 发布/读返工意见 | 0（只需装 MCP） | WorkBuddy 100% | 今天就能用，但不是"一个界面" |
| **C1 · 自研薄会话页** | PilotV 外壳不变，新增一个"WorkBuddy"页，直接说 ACP over HTTP | 约 3–7 天 | 核心对话 100%，高级能力需取舍 | **推荐**，比路线 A 少一个量级 |
| C2 · 嵌官方 Web UI | 无 UI 可嵌 | — | — | 不可行 |

**为什么 C1 比路线 A 便宜**：路线 A 要在自研桥里**模拟 PilotDeck 的 66 类 WS 帧**（前端有 ~157 个分支要喂饱）；
C1 是新增一个独立页面，**自己定义状态模型**，不需要兼容 PilotDeck 的任何帧。
代价是 PilotDeck 的会话列表、项目树、审批中心等不会自动出现在新页面上。

## 3. C1 的具体实施步骤（到文件级）

### 3.1 网关：`service/pilotv_gateway.mjs`

1. `classifyPath()` 增加一类：
   ```js
   if (pathname === '/buddy' || pathname.startsWith('/buddy/')) return 'workbuddy';
   ```
   **必须排在 `/api` 判断之前**，否则会被当成 PilotDeck 后端流量。
2. 新增配置 `workbuddyTarget`（默认 `http://127.0.0.1:18499`），以及每台执行机的映射
   `workbuddyTargets`（仿 `artifactsPerDevice` / `resolveArtifactsOrigin()`）。
3. 转发时剥掉 `/buddy` 前缀，并用 `forward(request, response, upstream, '/api/v1/...', token, true)`：
   第六个参数 `stripCallerAuth=true` 很关键——它会先摘掉浏览器带来的 Authorization/Cookie，
   再换成网关自己持有的 Bearer 令牌，**令牌不下发浏览器**（与现有成果台同一套安全模式）。
4. `injectRuntime()` 增加 `workbuddyUrl: '/buddy'`（或直接复用同源代码路径，无需绝对路径）。
5. SSE 长连接已有兜底：`UPSTREAM_IDLE_MS=600s`，`forward()` 原样 pipe，不需要改。
6. 单测补 `pilotv_gateway.test.mjs`：`classifyPath('/buddy/api/v1/acp') === 'workbuddy'`、前缀剥离、令牌注入。

### 3.2 前端：`pilotdeck-mobile/upstream-official/ui/src/`

1. `components/app-shell/pilotvRuntime.ts`：interface 加 `workbuddyUrl`，`FALLBACK` 加默认值，仿 `weknoraBaseUrl()` 写 `workbuddyBaseUrl()`。
2. 新增 `components/main-content-v2/WorkBuddyArea.tsx`，**照抄 `WeKnoraArea.tsx` 的外壳模式**：
   - 进页面前先用 `/buddy/api/v1/health` 探活（5s 超时），不通就显示"WorkBuddy 未启动/未登录"和修复步骤；
   - 探活通过后直接出内容，不要盖一层等 `load` 的转圈（长连接会让 load 一直不触发）；
   - 提供"重新加载"和"新标签打开"两个按钮。
3. 内容部分不是 iframe，是一个 ACP client：
   - `POST /buddy/api/v1/acp/connect` → `connectionId`
   - `POST /buddy/api/v1/acp`，带 `Accept: application/json, text/event-stream` 与 `acp-connection-id`
   - 解析 SSE：把 `session/update` 里的 `agent_message_chunk` / `agent_thought_chunk` / `tool_call` / `request_permission` 渲染出来
   - 可直接移植 `scripts/acp_probe.mjs` 里的 `rpc()` 与 `summarize()`（浏览器用 fetch 即可）
4. `MainArea.tsx` / `Sidebar.tsx` 注册入口；**保留 `ArtifactsConsolePane`**——这是 PilotV 的差异化价值，不要动。
5. 未登录态：ACP `initialize` 返回的 `authMethods` 有 iOA / external / internal / selfhosted，
   界面上给出"先在 daemon 机器上执行一次 `cbc /login`"的明确引导，不要让用户对着空页面猜。

### 3.3 执行机侧

每台要跑 WorkBuddy 的机器：装 WorkBuddy 桌面版（提供 CLI）、执行一次 `cbc /login`、
起一个常驻 daemon（`--serve --port 18499 --auth password --host 127.0.0.1`）。
密码由网关配置文件持有，**不要写进前端、不要写进仓库**。

### 3.4 成果闭环（复用现有能力，无需新写）

- WorkBuddy 侧接入已有 MCP 侧车（`artifacts-mcp.mjs`，8801）：`publish_artifact` / `get_artifact_feedback` / `wait_artifact_rework`。
- `/apply` 的 dispatch 通道改为 `cbc -p --resume <sessionId>` 唤醒返工（或直接用 ACP `session/prompt`）。
- 这样"对话在 WorkBuddy、成果在 PilotV、评审意见回到 WorkBuddy"的闭环成立。

## 4. 功能可用 / 不可用矩阵

图例：✅ 可用　⚠️ 可用但形态不同/需适配　❌ 不可用

| 功能 | 现有 PilotDeck 连接 | 路线 C1（WorkBuddy） | 说明 |
|---|---|---|---|
| 对话文本流式 | ✅ WS `assistant_text_delta` | ✅ ACP `agent_message_chunk` | 形态不同，体验等价 |
| 思考过程展示 | ✅ | ✅ ACP `agent_thought_chunk` | — |
| 工具调用展示 | ✅ | ✅ `tool_call/update` | 工具**名称与实现不同** |
| 权限审批 | ✅ `permission_request` + 审批中心 | ✅ ACP `request_permission` | 审批中心 UI 不保留，只有会话内弹窗 |
| Plan 模式 | ✅ | ✅ ACP modes | — |
| 模型切换 | ✅ 设置页 | ✅ ACP `models` / `config_option_update` | 界面需自绘 |
| 斜杠命令 | ✅ | ✅ `available_commands_update` | 命令集是 WorkBuddy 的，不是 PilotDeck 的 |
| 会话历史/恢复 | ✅ 项目树 + timeline | ✅ `session/load` + `/sessions/{id}/history` | 两套存储，互不通用 |
| 取消/打断 | ✅ `abortTurn` | ✅ `session/cancel` | 细粒度 steer ❌ |
| ask-user 表单 | ✅ `elicitation_request` | ❌ ACP 无对应 | 需降级成普通文本问答 |
| 子 agent 事件 | ✅ `subagent_model_event` | ⚠️ 仅 `delegateToolsSupport` | 可视化会变粗 |
| 上下文预算显示 | ✅ `context_budget` | ❌ | 可自算，但不准确 |
| **成果台面板** | ✅ 内置 | ✅ **保留**（PilotV 外壳自带） | 核心优势不变 |
| **资料页 WeKnora** | ✅ iframe | ✅ 原样保留 | 与执行内核无关 |
| **设备切换** | ✅ Cookie/header + `devices.json` | ⚠️ 需另建 `workbuddyTargets` | 只有装了 WorkBuddy 的机器能当目标 |
| **手机扫码配对** | ✅ `/pair` + 7 天 JWT | ❌ WorkBuddy 无对应能力 | 这是 PilotDeck 后端签发的，换内核就丢 |
| 多窗口 / embed 模式 | ✅ `embed/sidebar/view/window` 参数 | ⚠️ 新页面需自行支持 | 不是自动继承 |
| Shell / PTY | ✅ `/shell` 隧道 | ⚠️ cbc 有 `/api/v1/pty`、`/process/*`，协议不同 | 不能直接复用现有终端 UI |
| 飞书/Telegram 等渠道 | ✅ PilotDeck adapters | ❌ WorkBuddy `channels` 是另一套 | 数据与配置不互通 |
| 定时任务 / cron | ✅ PilotDeck cron | ⚠️ `/api/v1/scheduled-tasks`（另一套） | 任务不会互相看见 |
| PilotV skills（如 artifacts-console） | ✅ `~/.pilotdeck/skills` | ❌ 不自动可用 | 成果发布靠 MCP 补上 |
| Bitwarden secrets MCP | ✅ 已配 | ⚠️ 需在 WorkBuddy 侧重新注册 MCP | 配置位置不同 |
| 专家 / 连接器 / 知识库 / 文档表格 | ❌ | ⚠️ 桌面端有，CLI+ACP 侧入口不全 | 薄会话页里不一定有入口 |
| 会话归属 | 3001 的 PilotDeck 会话 | `~/.codebuddy/sessions` | **完全独立，不互通** |
| 登录态 | 宿主 Cookie | 独立 `cbc /login` | 最大运维差异 |

## 5. 与现有连接 PilotDeck 的本质区别

| 维度 | 现有：PilotV → PilotDeck | 路线 C1：PilotV → WorkBuddy |
|---|---|---|
| 传输 | WebSocket 长连接（`/ws`、`/shell`）+ REST | HTTP POST + SSE（ACP）；无 WS |
| 路径 | 同源相对路径 `/api`、`/ws`，网关透明转发 | 必须新增 `/buddy/*` 命名空间，剥前缀后转发 |
| 设备路由 | `?d=` → `x-pilotv-device` 头 → `pdv_backend` Cookie，三级优先 | 需新增一套 `workbuddyTargets`；现有设备路由对它无效 |
| 协议所有权 | 本仓 vendored（有 `patches/0004` 等），我们自己能改 | WorkBuddy 内部实现；ACP 是标准，但承载 REST 是私有的 |
| 会话存储 | PilotDeck 后端（3001） | `~/.codebuddy/sessions`（每台执行机一份） |
| 鉴权 | 宿主登录 Cookie + `ARTIFACTS_TOKEN` | Bearer password + CLI 独立登录 `~/.gem/credentials` |
| 工具/技能 | `.pilotdeck/skills` + PilotV MCP 侧车 | WorkBuddy 自带工具 + 需重装 MCP；`--plugin-dir` 可注入 |
| 执行位置 | 任何能跑 PilotDeck 的设备（含 NAS/Linux、jx88） | 只有装了 WorkBuddy 的 win/mac 机器（CLI 未公开，Linux 装不了） |
| 前端改动 | 无（现成前端直接用） | 新增一个 Area + 网关路由 + 运行时字段 |
| 失败模式 | 3001 挂 → 对话不可用，成果台仍可用 | daemon 挂/未登录 → 新页不可用，PilotDeck 对话与成果台仍可用 |

**最重要的一条**：现有连接里，"前端"和"执行内核"是同一个项目的两层，设备清单、
会话、技能、审批、手机配对都共享一套身份；换成 WorkBuddy 后，**这些身份全部要重新建立映射**。
这也是为什么建议 C0/C1 阶段把成果台当主界面、把 WorkBuddy 对话当"新增能力"，而不是整体替换。

## 6. 风险与未验证

1. **登录态**：所有执行机都要 `cbc /login`；ACP 的 `authenticate` 能否在第三方页面上完成扫码登录尚未验证。
2. **私有 REST**：`/api/v1/acp/connect`、`/api/v1/runs` 无公开文档，且本次已发现文档与实现不一致；WorkBuddy 升版可能变化。
3. **并发**：ACP 有写者接管（`takeWriter`），一个会话同时被 PilotV 与 WorkBuddy 桌面端打开会互斥。
4. **SSE 穿透**：网关现有 600s 静默超时够用，但需实测移动端/Tailscale 路径上的长连接保活。
5. **AGPL**：新增独立 Area 属于对 vendored 前端的修改，若对外分发需按 AGPL-3.0 处理（法务确认）。
6. 未验证：登录后真实的 `agent_message_chunk` 流转、C1 页面在手机窄屏下的可用性、`runs` 流式在正常登录时的完整事件序列。

## 7. 建议

- **今天**：做 C0——WorkBuddy 桌面端正常干活，接上已有 MCP 侧车把成果送进 PilotV。零开发、零风险。
- **本周**：做 C1 的网关部分（`/buddy/*` 路由 + 令牌注入），先把 `/buddy/api/v1/health` 和 ACP 握手跑通；再加一个最小会话页。
- **不要做**：C2（无 UI 可嵌）；也不要为了路线 C 去改 PilotDeck 的 66 帧协议——那是路线 A 的工作，和 C1 目标不同。

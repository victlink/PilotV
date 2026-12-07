# WorkBuddy 作为 PilotV 的执行工具 —— 接入路径研究

> 调研日期：2026-11-17　｜　环境：Windows 11 + WorkBuddy 5.x（内嵌 CLI `@genie/agent-cli` 2.176.0）
> 视角：**PilotV 是主体，WorkBuddy 是被调用的执行工具/执行器**——与另外三份文档的方向相反。
> 配套（方向相反，请先读）：[`research-pilotv-as-workbuddy-frontend.md`](research-pilotv-as-workbuddy-frontend.md)、
> [`research-pilotv-as-workbuddy-package.md`](research-pilotv-as-workbuddy-package.md)、
> [`route-c-implementation-research.md`](route-c-implementation-research.md)。
> 事实均标注了来源（文件路径+行号）或标为「推断」；未验证项见 §7。

---

## 0. 先厘清「执行工具」的三种语义（决定成本差一个数量级）

「把 WorkBuddy 接入 PilotV 当执行工具」至少有三种理解，落地成本和改造面完全不同：

| 层 | 语义 | WorkBuddy 扮演 | 改造面 | 成本 |
|---|---|---|---|---|
| **L1 工具化** | PilotV 的 agent 遇到任务时，**调用** WorkBuddy 去执行 | 一个普通工具（`workbuddy_execute`） | 新增一个 MCP server + 注册；**零改 vendor** | 天级 |
| **L2 成果执行器** | WorkBuddy 生产成果/接返工，成果进 PilotV 评审闭环 | 成果的来源之一 | 复用已有 MCP 侧车 | 天级（已有文档路线 D） |
| **L3 内核化** | 用 WorkBuddy **替换/接管** PilotV 的对话执行内核 | 完整 agent 内核 | 网关 + 前端新页面 + ACP 客户端 | 1–2 周（已有文档路线 A/C1） |

**推荐：先做 L1。** 它最贴合「执行工具」的字面（agent 可调用），成本最低，且是三份旧文档**完全没有覆盖**的增量路径。L2/L3 已在旧文档里研究透彻，本文只做索引，不重复展开。

---

## 1. 结论

**技术上成立，且比换内核便宜得多。** PilotDeck 自带完整的 MCP 工具加载机制，会把 MCP server 的工具注册进 agent 的工具集。因此只要把一个 stdio MCP server 注册到 `~/.pilotdeck/mcp.json`，PilotV 的 agent 就多了一个 `workbuddy_execute` 工具——调用它即 spawn 一个 `cbc -p` headless 进程，把任务外包给 WorkBuddy，结果回到 agent 上下文，后续发布/返工继续走 PilotV 现成的成果台闭环。

需要先解决三件事（按阻塞程度）：① CLI 登录态；② `cbc -p` headless 的工具预授权；③ 结果结构化解析。都不涉及架构改动。

---

## 2. 关键发现：PilotDeck 原生加载 MCP 工具（本文最重要增量）

这是把 WorkBuddy 变成「工具」而非「内核」的支点，实测证据链：

1. **配置发现**：`src/mcp/config/loadMcpServerConfig.ts:21-39` 读取两处配置并合并——
   - 全局：`resolve(pilotHome, "mcp.json")` → `~/.pilotdeck/mcp.json`（:13-15）
   - 项目级：`resolve(projectRoot, ".pilotdeck", "mcp.json")`（:17-19）
2. **现成先例**：本机 `~/.pilotdeck/mcp.json` 里已注册 `secrets` server——一个**零依赖手写 stdio 协议壳**（源码 `cli/secrets-mcp.mjs`）。证明「写一个 node 脚本当 MCP 工具」这条路在本仓库已经跑通。
3. **注册进 agent**：`src/cli/createLocalGateway.ts` 在 :1426 调 `loadMcpServerConfig()`，:1454 `new McpRuntime(sharedServers)`，:1466 `createMcpToolDefinitionsFromRuntime(mcp)` 把 MCP 工具转成 agent 工具定义；每会话还会单独建 `McpRuntime`（:1595）。

**含义**：不需要改 `AgentLoop`、不需要碰 AGPL vendor 代码、不需要写 ACP 桥。写一个 MCP server 文件 + 加一条配置，WorkBuddy 就成了 PilotV agent 的原生工具。

补充事实（避免重复造轮子）：
- PilotDeck 另有插件机制可声明 MCP（`interfaces.AgentRuntimeDependencies` / `runtime.pluginRuntime.mcpServers()`，:1432），但走 `~/.pilotdeck/mcp.json` 最简单，被 `:1426` 直接读。
- `cbc` 侧也支持 `--mcp-config` / `--strict-mcp-config`（`cbc --help` 实测），即**反向**也能把 PilotV 成果台 MCP 注入 WorkBuddy——但那是 L2，不是本文重点。

---

## 3. 诚实校正 Explore 的两处误报

调研中一度出现的两个说法，经核对源码**不成立**，特此更正，避免后续被误导：

| 误报 | 实测事实 |
|---|---|
| 「`artifacts-mcp.mjs` 暴露 `list_artifacts`/`annotate_artifact` 等 8 个工具」 | 实际 **7 个**：`publish_artifact` / `get_artifact_feedback` / `wait_artifact_rework` / `compare_artifact_versions` / `post_room_message` / `read_room_messages` / `wait_room_message`（`artifacts-mcp.mjs:88,132,150,172,190,209,222`）。无 `list_artifacts`、无 `annotate_artifact`。 |
| 「最近的回退链提交是在做执行器/agent 路由」 | 实际是**模型降级链**：`src/router/fallback/runFallbackChain.ts` 的 `planFallback()` 按 `default/subagent/explicit` 场景返回候选 `RouterModelRef[]`，只在限流/计费/模型不存在等错误时切换 provider/model。**与执行器无关**。提交 `ac3c3cb` 只改设置页 UI。 |

结论不变：PilotV **没有**现成的「执行器路由层」，但这不阻碍 L1——L1 走的 MCP 工具层是现成的。

---

## 4. L1 落地方案（到文件级）

### 4.1 新增 MCP server：`cli/workbuddy-mcp.mjs`

形态照抄 `cli/secrets-mcp.mjs`：手写约 60 行 stdio JSON-RPC 壳，**不 import MCP SDK**（SDK 依赖不可移植是旧文档已记录的坑）。Node 22+ 内置即可跑。

暴露工具（建议最小集）：

| 工具 | 入参 | 内部动作 |
|---|---|---|
| `workbuddy_execute` | `prompt`（必填）、`cwd?`、`sessionId?`、`resume?`、`permissionMode?`、`timeoutMs?` | spawn `cbc -p --output-format json [--resume <id>] [-y]`，收集输出，返回 `{text, sessionId, filesChanged?}` |
| `workbuddy_status` | 无 | 探活：CLI 是否存在、是否已登录、版本 |

实现要点：
- **进程调用**：`spawn(<cbc 绝对路径>, ["-p","--output-format","json", ...], {cwd, env})`；`cbc` 路径取 `C:/Program Files/WorkBuddy/resources/app.asar.unpacked/cli/bin/codebuddy`（实测存在，v2.176.0）。
- **预授权**：`cbc --help` 明确「Headless tool use must be pre-authorized (for example with -y)」。headless 里工具调用要带 `-y` 或 `--permission-mode acceptEdits/bypassPermissions`，否则文件编辑类任务会被拦。默认建议 `acceptEdits`，危险操作留给人审批。
- **session 复用**：`--session-id <uuid>` 可指定，`-r/--resume <id>` 续接，`--resume-create-missing` 可容灾。把 `sessionId` 作为工具返回值，让多轮返工复用同一 WorkBuddy 会话。
- **超时与取消**：`timeoutMs` 到点 kill 子进程；stdio 解析要容忍超时前的部分流。
- **输出解析**：`--output-format json` 是单次结果（`stream-json` 是实时流）。工具化场景用 `json` 即可；**其确切字段结构未实测**（CLI 未登录，见 §5），落地第一步先跑一次真实 prompt 抓样本再写解析。

### 4.2 注册工具

在 `~/.pilotdeck/mcp.json` 的 `mcpServers` 增加一项（与 `secrets` 并列）：

```json
"workbuddy": {
  "command": "<node 绝对路径>",
  "args": ["C:/Users/music/projects/pilotv/cli/workbuddy-mcp.mjs"],
  "env": { "PILOTDECK_HOME": "C:/Users/music/.pilotdeck" }
}
```

重启 PilotV agent 网关（supervisor 会拉起）后，`loadMcpServerConfig()` 自动加载。

### 4.3 告诉 agent 何时用：配一个 Skill

新增/扩展 `~/.pilotdeck/skills/`，写清触发词：
- 「让 WorkBuddy 来做 / 用 WorkBuddy 执行 / 交给 WorkBuddy」→ 调 `workbuddy_execute`
- 需要 WorkBuddy 独有生态（桌面端连接器、专家、computer-use）时优先外包
- 用完把结果 `publish_artifact` 登记进成果台，形成闭环

### 4.4 验收用例（最小闭环）

1. `cbc /login` 一次（见 §5）→ `workbuddy_status` 返回已登录。
2. 在 PilotV 对话里说「让 WorkBuddy 写个 hello.txt」→ agent 调 `workbuddy_execute` → 文件落盘。
3. 把产物 `publish_artifact` → 人在成果台标注 → `/apply` → agent 调 `workbuddy_execute(resume:true)` 返工 → 发新版本。

---

## 5. 硬约束与风险（按阻塞程度）

| # | 约束 | 证据 | 应对 |
|---|---|---|---|
| 1 | **CLI 未登录**（本机实测 `~/.gem/credentials` 不存在） | 本次探测；旧文档 §3.5 | 在**执行机**上一次性 `cbc /login`；与桌面端登录态（`~/.workbuddy`）不互通 |
| 2 | **CLI 仅 win/mac 桌面端** | 旧文档 §9：`@genie/agent-cli` 未在 npm 公开 | 执行节点限定装了 WorkBuddy 的机器；NAS/Linux/jx88 当不了 L1 执行器 |
| 3 | headless 工具调用需预授权 | `cbc --help` 实测 | `-y` 或 `--permission-mode acceptEdits`；危险操作不自动放行 |
| 4 | `--serve` 是本地 RCE 入口 | 旧文档 §9 | L1 用 `cbc -p` 不经 `--serve`，风险面更小；若将来用 `--serve` 必须回环+password+token 不下发浏览器 |
| 5 | `json` 输出结构未实测 | CLI 未登录 | 落地第一步抓真实样本再定解析器 |
| 6 | 双内核身份不互通 | 旧文档 §5 | 会话、登录态、技能两套；L1 只借用执行，不强求身份统一 |
| 7 | 多会话并发/配额 | 旧文档 §9 | 每个执行机一个 daemon/CLI，避免共享账号并发限流 |

---

## 6. 三种语义的能力/成本对比

| 维度 | L1 工具化 | L2 成果执行器 | L3 内核化 |
|---|---|---|---|
| WorkBuddy 角色 | agent 的一个工具 | 成果生产者/返工者 | 完整执行内核 |
| 对话面 | PilotDeck 不变 | 无（WorkBuddy 自己聊） | 换成 WorkBuddy/新页 |
| 成果台闭环 | 复用 | 复用 | 复用 |
| vendor 改动 | 零 | 零 | 新增 Area / 桥 |
| 硬阻塞 | CLI 登录 + 预授权 | CLI 登录 | 登录 + 私有 REST + ACP takeWriter |
| 成本 | 天级 | 天级（旧文档已设计） | 1–2 周（旧文档已设计） |
| 适合 | 「让 PilotV 的 agent 能调动 WorkBuddy」 | 「让 WorkBuddy 的产物进 PilotV 评审」 | 「用 WorkBuddy 替换 PilotDeck 对话」 |

---

## 7. 未验证项（诚实清单）

1. `cbc -p --output-format json` 在**已登录**状态下的确切输出字段结构。
2. `-y` 参数是否就是 help 里提到的预授权开关（help 正文提到但未在参数表单列）。
3. `--session-id` / `--resume` 在连续两次 `workbuddy_execute` 之间能否稳定续接。
4. headless spawn 在 Windows 上的 stdin/stdout 编码与中文输出是否正常。
5. 若 L1 与 L3 并存，同一 WorkBuddy 账号的会话目录是否冲突（L3 走 `~/.codebuddy/sessions`）。

---

## 8. 一句话总结

把 WorkBuddy 接成 PilotV 的**执行工具**，最短路径不是换内核、也不是写 ACP 桥，而是**利用 PilotDeck 现成的 MCP 工具加载机制**：写一个零依赖 stdio MCP server 把 `cbc -p` 包装成 `workbuddy_execute` 工具，注册到 `~/.pilotdeck/mcp.json`。零改 vendor、天级落地，PilotV 的 agent 立刻多一个能干重活的执行工具，成果与返工继续走现成闭环。唯一必须先解决的是 `cbc /login`。

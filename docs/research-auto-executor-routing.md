# PilotV 按工作类型自动分配执行工具 + 模型 —— 可行性研究

> 调研日期：2026-11-17　｜　承接 [`research-workbuddy-as-pilotv-executor.md`](research-workbuddy-as-pilotv-executor.md) 的 L1 结论
> 需求：编码任务自动走 opencode，调研类任务自动走 workbuddy，且自动选中合适模型，并真正执行。
> 事实均来自本机源码（文件+行号）与实测命令输出；推断单独标注。未验证项见 §7。

---

## 0. 一句话结论

**能做，而且一半已经现成。** PilotDeck 已内置一套「用 Judge 模型判断任务类型 → 按类型选模型」的路由（`tokenSaver`），本机已启用。缺的只是「按类型选**执行工具**」这一层。把 opencode / workbuddy 各包成一个 MCP 执行工具（L1），让现有 Judge 分类器多输出一个"该用哪个执行工具"的维度，就能形成「类型 → 执行工具 + 模型 → 真正执行」的完整链路。**核心改造零改 vendor 代码，天级可落地。**

---

## 1. 需求拆成两个独立问题

| 问题 | 现状 | 结论 |
|---|---|---|
| 按工作类型自动**选模型** | ✅ 已实现并启用（`tokenSaver` Judge 分类） | 无需开发，扩配置即可 |
| 按工作类型自动**选执行工具** | ❌ 无现成机制 | 用 MCP 工具 + 分类器扩展补上 |
| 按分配结果**真正执行** | ✅ MCP 工具调用即执行；两个 CLI 都有 headless 输出 | 落地一个薄 MCP server 即可 |

关键认知：**PilotDeck 的 router 是「模型路由」，不是「执行器路由」**（事实：`RouterDecision` 产物是 `provider`+`model`，见 `src/router/protocol/decision.ts:49-59`；`execute()` 走 `modelRuntime.stream()`，见 `RouterRuntime.ts:1332`）。所以不要指望改配置就让它选 opencode/workbuddy——但有两个现成扩展点可用（§3）。

---

## 2. 现成的「按类型选模型」是怎么工作的（可直接复用）

本机 `~/.pilotdeck/pilotdeck.yaml:110-140` 实测配置：

```yaml
router:
  enabled: false              # 场景路由主开关（当前关）
  scenarios:
    default: MiniMax/MiniMax-M3.1-Flash
  tokenSaver:                 # ← 这个开着
    enabled: true
    judge: oMlx/Qwen3.8-27B   # 用 27B 小模型当分类器
    defaultTier: complex
    judgeTimeoutMs: 15000
    subagent: { policy: judge }
    rules:
      - complex is ONLY for tasks that need sub-agent orchestration...
      - Multi-file operations ... should be reasoning
      - Simple file creation or single code generation is medium
      - Trivial confirmations ... is simple
    tiers:
      simple:   { model: oMlx/Qwen3.8-27B,        label: 简单任务 }
      medium:   { model: VICTLINK/gpt-6-luna,     label: 常规任务 }
      complex:  { model: MiniMax/MiniMax-M3.1-Flash, label: 复杂任务 }
      reasoning:{ model: VICTLINK/gpt-6.1-sol }
```

工作链路（源码事实）：
1. `tokenSaver/classifyAndRoute.ts:43-309` 抽最后一条用户消息（:57）→ 生成 judge prompt（:67）→ 调 judge 模型（:125-128）→ 解析 `<tier>NAME</tier>`（:180）→ 映射到 `tiers[tier].model`（:213）。
2. 有 3 次重试、15s 超时、失败降级 defaultTier（:81-82, :97, :288-294），并有防抖：短确认消息（"好/继续/go"）继承上一轮 tier（:364-382 `isShortContinuation`）。
3. Judge prompt 由 `tokenSaver/generateJudgePrompt.ts` 生成，tier 描述和 rules 全部可读可配。

**含义**：「按类型选模型」不是一个待开发功能，而是一份待扩展的配置。它现在按"复杂度"分档（simple/medium/complex/reasoning），你要的"编码/调研"是**另一个分类维度**，可以并列加进去（见 §4）。

---

## 3. 两个现成的执行器扩展点（事实）

### 3.1 customRouter —— 官方留的自定义路由插槽

`src/router/customRouter/customRouter.ts:13-16` 定义了干净的接口：

```typescript
export type PilotDeckCustomRouter = {
  id: string;
  decide(input: CustomRouterDecideInput): Promise<Partial<RouterDecision> | undefined>;
};
```

- input 带完整请求与上下文（`RouterDecisionInput` + `context: {sessionId, isMainAgent, scenarios}`，:3-11）。
- 返回 `Partial<RouterDecision>`——可以覆盖模型、注入 mutations/requestPatch。
- 通过 `CustomRouterRegistry.lookupRouter(extensionId)` 查找（:18-24），默认 `noopCustomRouterRegistry`。
- **关键**：它目前只有类型定义和空实现，是一个"留白"的扩展点。可以用它做"分类 → 决定调哪个执行工具"的决策，但要注意 `RouterDecision` 里**没有 executor 字段**（:49-59），要落"选执行器"需要配合注入 systemPrompt/tools（requestPatch）引导 agent，而不是纯改字段。

### 3.2 MCP 工具注册 —— 已跑通的"外部程序变工具"通道

`src/mcp/config/loadMcpServerConfig.ts:21-39` 从 `~/.pilotdeck/mcp.json`（全局）+ `<project>/.pilotdeck/mcp.json`（项目级）加载 server；`createLocalGateway.ts:1426/1454/1466` 转成 agent 工具。本机 `secrets` 即是零依赖 stdio MCP 的现成范例（`cli/secrets-mcp.mjs`）。

### 3.3 两个执行工具的 CLI 都是 headless-ready（实测）

| 执行工具 | 二进制 | headless 调用 | 会话续接 | 结构化输出 | 自动授权 |
|---|---|---|---|---|---|
| **workbuddy** | `C:/Program Files/WorkBuddy/resources/app.asar.unpacked/cli/bin/codebuddy`（v2.176.0） | `cbc -p --output-format json` | `-r/--resume <id>`、`--session-id` | `json` / `stream-json` | `-y`、`--permission-mode` |
| **opencode** | `C:/Users/music/AppData/Local/Programs/ai.opencode.desktop/resources/opencode-cli.exe`（v2.3.0） | `opencode run --format json` | `-s/--session <id>`、`-c/--continue` | `--format json` | `--auto` |

两者形态对称，都能被同一套 MCP 包装模式纳管。**注意**：opencode CLI 不在 PATH，但绝对路径稳定可用（桌面版自带），注册 MCP 时写绝对路径即可。

---

## 4. 推荐方案：三层组合（不改 vendor）

```
用户任务
   │
   ▼
[第 1 层] 类型分类 —— 复用 Judge（tokenSaver），扩展分类维度
   │  输出：{ 工作类型: coding|research|general, 复杂度: tier, 建议执行工具 }
   ▼
[第 2 层] 分派决策 —— Skill 规则（软） + customRouter/请求注入（硬）
   │
   ▼
[第 3 层] 执行 —— MCP 工具 workbuddy_execute / opencode_execute（真正 spawn CLI）
   │
   ▼
成果回灌：publish_artifact → 成果台评审闭环（已有能力）
```

### 第 1 层：扩展分类器（复用现成 Judge）

把现有 tier 分类从"单一复杂度维度"扩成"复杂度 + 工作类型"两个维度。两种做法：

- **做法 A（零改 vendor，推荐先用）**：不改 Judge 代码，扩展 `pilotdeck.yaml` 的 `tokenSaver.rules`，加入类型判别规则（如 "code implementation / bug fix / refactor → coding；web research / investigation / 调研 → research"），并在 tier 描述里带上偏好执行工具。Judge 的 `<tier>` 输出仍是复杂度，工作类型靠 agent 读 skill 规则判断。
- **做法 B（精确，需改 vendor）**：扩展 `generateJudgePrompt.ts` 让它输出 `<type>coding|research</type>`，并在 `RouterDecision` 加 `executorHint` 字段。改 AGPL vendor 代码，有升级合并负担——**不推荐**，除非 A 的准确性不够。

### 第 2 层：分派规则（Skill，小时级）

新增 `~/.pilotdeck/skills/executor-router/SKILL.md`（仿现有 `artifacts-console` 技能格式，扫描机制见 `src/extension/skills/SkillManager.ts`）：

```markdown
description: 按任务类型选执行工具——编码/改 bug/重构优先 opencode_execute；
  联网调研/资料搜集/开放式研究优先 workbuddy_execute；简单问答不外包。
```

要点：
- 技能是"建议"不是"强制"（agent 读 description 自主决定是否 `read_skill`，工具调用靠模型看 tool description 自主决策，无硬编码规则引擎——事实：§Explore 报告 + 内置工具注册机制）。
- 要"硬"分配，用 customRouter 在 `decide()` 里根据输入 `requestPatch` 注入/裁剪工具集（保留选中的执行工具，屏蔽另一个），迫使模型只能用指定工具。这是不改 vendor 的"软强制"。

### 第 3 层：执行工具（MCP，天级）

在 L1 基础上再加一个 `opencode_execute`，共用一套包装模式：

| 工具 | 入参 | 内部调用 |
|---|---|---|
| `workbuddy_execute` | prompt, cwd?, sessionId?, permissionMode? | `cbc -p --output-format json [-r <id>] [-y/--permission-mode]` |
| `opencode_execute` | prompt, cwd?, sessionId?, model? | `opencode-cli.exe run --format json [-s <id>] [--auto] [-m <model>]` |

注册到 `~/.pilotdeck/mcp.json`，两个 server 并列（一个 node 脚本可同时暴露两个工具，减少进程）。

**关于"并能够执行执行模型"**：理解为"按分配结果真正跑起来 + 用指定模型跑"。三点保障：
1. 执行工具 spawn CLI 就是真正执行（非模拟）。
2. **模型**有两个层面：PilotV 侧由 Judge 选的对话模型；外包给 CLI 时，CLI 用**它自己的模型配置**（opencode `-m provider/model` 可指定，workbuddy 用其 settings 默认模型）。两层模型**不互通**——这是必须接受的现实（事实：CLI 独立配置，与 PilotV 的 `~/.pilotdeck/` 模型池不同源）。
3. 若要"执行时用和分配一致的模型"，需在调用 CLI 时显式传模型：opencode 用 `-m`，workbuddy 用 `--agent`/settings；可做映射表，但要维护两套模型 ID 的对应。

---

## 5. 三种"自动化程度"的取舍

| 方案 | 分派可靠性 | 改造量 | 改 vendor | 适用 |
|---|---|---|---|---|
| **B：Skill 规则 + 双 MCP 工具** | 中（模型自主，可能选错） | 小时~天级 | 否 | **推荐起步**，够用且零负担 |
| **C：customRouter 注入工具集** | 高（屏蔽未选中的工具） | 天级 | 否（用扩展点） | 要"硬"分配、减少误选时 |
| **D：改 Judge 输出 executorHint** | 最高（原生字段） | 中~高 | 是（AGPL） | 前两者准确性不够、愿担升级成本 |

**推荐节奏**：先 B（Skill + 两个 MCP 工具）跑起来验证准确率；不够再用 C（customRouter 裁剪工具集做软强制）；D 作为最后手段。

---

## 6. 关键风险与约束

| # | 风险 | 证据 | 应对 |
|---|---|---|---|
| 1 | workbuddy CLI 未登录 | 实测 `~/.gem/credentials` 缺失 | 执行机 `cbc /login`，与桌面端登录态不互通 |
| 2 | 双 CLI 各有独立模型体系 | 事实：opencode `-m` / workbuddy settings 与 PilotV 模型池不同源 | 做模型 ID 映射表，或接受"各用各的默认模型" |
| 3 | 分类靠模型判断，非 100% 准确 | Judge 有 3 次重试+降级，仍可能误判（`classifyAndRoute.ts:97,288`） | 提供手动指定执行工具的入口兜底（用户说"用 opencode"就强制） |
| 4 | Skill 是软建议 | agent 自主决定是否读技能 | 配合 customRouter 工具集裁剪做硬约束 |
| 5 | 两个 CLI 并发/配额 | 旧文档记录共享账号限流 | 每执行机独立会话；`--session/-s` 复用避免重复起会话 |
| 6 | opencode CLI 不在 PATH | 实测 | MCP 配置写绝对路径 `.../resources/opencode-cli.exe` |
| 7 | AGPL 边界 | vendor 为 AGPL-3.0 | B/C 方案不改 vendor，规避衍生争议；D 需法务确认 |

---

## 7. 未验证项（诚实清单）

1. `opencode run --format json` 的**确切 JSON 输出结构**（未跑过真实 prompt，需登录后抓样本；workbuddy 同理）。
2. Judge 当前配置 `router.enabled: false`——需确认 tokenSaver 在场景路由关闭时仍独立生效（从配置看两者独立，但未端到端验证一次分类事件）。
3. customRouter 的 `lookupRouter()` 由谁注册、extension 如何提供实现——接口存在但**未找到实际注册方**（默认 noop），落地 C 方案前需查清插件侧注册路径。
4. `--auto`（opencode）/ `-y`（workbuddy）是否覆盖所有需授权操作；危险操作是否仍应人工确认。
5. 双层模型映射（PilotV tier 模型 ↔ CLI 模型）的可行性与维护成本。

---

## 8. 落地清单（最小可用版，方案 B）

1. 写 `cli/executor-mcp.mjs`：一个零依赖 stdio MCP server，暴露 `workbuddy_execute` + `opencode_execute` 两个工具，内部 spawn 两个 CLI 的 headless 命令。
2. `~/.pilotdeck/mcp.json` 注册该 server（绝对路径指 node 与脚本）。
3. 写 `~/.pilotdeck/skills/executor-router/SKILL.md`，定义"编码→opencode、调研→workbuddy、简单→不外包"规则。
4. `cbc /login` 一次（workbuddy 前置）。
5. 验收：分别发"写个 Python 函数"和"调研 X 并给报告"，看 agent 是否调用对应工具；产物 `publish_artifact` 进成果台。

## 9. 一句话总结

PilotV 已经会「按类型选模型」（tokenSaver Judge，本机已启用），你只需补上「按类型选执行工具」：把 opencode / workbuddy 包成两个 MCP 执行工具（两者 CLI 都 headless-ready），再用一个 Skill 定义分派规则。**零改 vendor、天级落地**；要更强的硬约束就上 customRouter 裁剪工具集。唯一必须先做的是 `cbc /login`。

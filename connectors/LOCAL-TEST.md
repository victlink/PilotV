# 在本机 WorkBuddy 里接入 PilotV 成果台（MCP + Skill）

本机已验证通过。照着做，5 分钟内能在自己的会话里用上成果台工具。

---

## 零、怎么"进成果台"：点一下面板

`publish_artifact` 和 `list_artifacts` 带界面声明（`_meta.ui.resourceUri = ui://pilotv/console`），
WorkBuddy 调完会把**成果台面板直接嵌进对话**（沙箱 webview），不用另开浏览器。

在会话里说：

> 打开成果台

模型调不带参数的 `list_artifacts`，面板就出来了。同理，任何一次 `publish_artifact`
之后面板也会跟着出现，刚登记的东西就在里面。

### 为什么不是侧边栏那个按键

想要「侧边栏常驻一个 PilotV 按钮」，WorkBuddy 目前对第三方**不开放**，三条路都堵着：

| 想加的位置 | 状态 | 依据 |
|---|---|---|
| 侧边栏一级入口 | 只能调整顺序/分组，不能新增 | 官方侧边栏文档 |
| 首页卡片区 | 只认应用**内置** marketplace 的 `mcp-app` | `resolveBuiltinMarketplaceRoot()`、`isEligibleManifest` 要求 `category:"mcp-app"` |
| 自定义扩展加路由/按钮 | 扩展是 Ed25519 签名、腾讯 CDN 分发 | `extension.wbext` + `signature.json`（`keyId: wbext-release-2026-09-v4`） |

所以能落地的只有三处：**对话内嵌面板**（本项目采用）、**内置浏览器标签页**、
**连接器卡片 + 去对话**。面板是其中最接近「原生按钮」的形态。

---

## 一、已经替你配好的两项

| 项 | 落点 | 状态 |
|---|---|---|
| MCP 服务器 | `C:\Users\music\.workbuddy\mcp.json` | 已写入，宿主侧探活 `✓ Connected` |
| 技能 | `C:\Users\music\.workbuddy\skills\pilotv-artifacts\SKILL.md` | 已就位 |
| 数据目录 | `C:\Users\music\AppData\Local\PilotV\connector-data` | 首次调用自动建 |

配置内容：

```json
{
  "mcpServers": {
    "pilotv-artifacts": {
      "command": "node",
      "args": ["C:\\Users\\music\\projects\\pilotv\\connectors\\pilotv-artifacts\\server\\mcp-stdio.mjs"],
      "env": {
        "PILOTV_ARTIFACTS_DATA": "C:\\Users\\music\\AppData\\Local\\PilotV\\connector-data",
        "NODE_NO_WARNINGS": "1"
      }
    }
  }
}
```

> 为什么是**用户级**而不是项目级：桌面端 `getMcpConfigPath()` 返回 `~/.workbuddy/mcp.json`，
> 这条路径我用 `CODEBUDDY_CONFIG_DIR` 指过去实测过，能读到、能连上。项目级那份
> `.workbuddy/mcp.json` 也留着了（同内容），属于双保险，两边同时定义时宿主按名字去重、跳过重复项，不报错。

---

## 二、你需要亲手做的三步

### 第 1 步：让 WorkBuddy 重载配置

MCP 配置是**启动时读取**的，我写文件时应用已经在跑，所以现在还没生效
（旁证：`~/.workbuddy/mcp-tool-list.json` 里还没有 `publish_artifact`）。

任选一种：

- **重开应用**（最稳）；或
- 侧边栏 **插件** → 右上角 **MCP 服务器** → **配置 MCP**，页面会重新读盘。

### 第 2 步：确认状态灯是绿的

在 MCP 页面找到 `pilotv-artifacts`：

- 🟢 **成功** —— 接入完成；
- 🔴 **异常** —— 看下面的排错表。

### 第 3 步：在会话里真调一次

新开一个会话，说：

> 把 `docs/handoff-20261116-artifacts-connector-and-display-fix.md` 登记到成果台，给我评审链接。

期望：模型先命中 `pilotv-artifacts` 技能（它会在工具名前挂在 `mcp__pilotv-artifacts__`），
然后调 `publish_artifact`，返回一个 `http://127.0.0.1:8799/...` 的评审地址。
打开这个地址就是成果台网页，能框选批注。

---

## 三、8 个工具

| 工具 | 干什么 |
|---|---|
| `publish_artifact` | 登记交付物，返回成果 id + 评审地址 |
| `list_artifacts` | 列表，可按类型/状态/项目/关键词过滤 |
| `get_artifact` | 单件详情：状态、文件、有无可显示内容、标注 |
| `get_artifact_text` | 取文本正文（报告、说明、网页正文） |
| `get_artifact_feedback` | 取评审意见，含未解决项 |
| `wait_artifact_rework` | 阻塞等评审人打回返工（最长 120 秒） |
| `compare_artifact_versions` | 两版对比，看哪些意见没解决 |
| `annotate_artifact` | 以评审人身份写一条批注 |

后端是**内置**的：连不上已有成果台就在本进程起一个（端口 8799，占用则顺延最多 20 个），
所以不需要先装任何东西。

---

## 四、排错对照表

| 现象 | 原因 | 处理 |
|---|---|---|
| MCP 页面看不到 `pilotv-artifacts` | 应用没重载配置 | 重开应用，或进「配置 MCP」页刷新 |
| 灯是红的，日志里 `spawn node ENOENT` | `node` 不在宿主进程 PATH 里 | 把 `command` 改成 node 绝对路径，见下 |
| 灯是红的，`Cannot find module ...mcp-stdio.mjs` | 路径含反斜杠转义写错 | 用本文件里的双反斜杠写法，或改成正斜杠 |
| 灯绿的，但会话里模型不调工具 | 技能没被识别 | 说「用 pilotv-artifacts 技能」，或检查 `SKILL.md` 是否在 `~/.workbuddy/skills/pilotv-artifacts/` |
| 端口一直顺延、旧数据看不见 | 数据目录换了 | 检查 `PILOTV_ARTIFACTS_DATA` 是否被改过 |

`node` 找不到时，把它换成绝对路径（本机在）：

```json
"command": "C:\\Users\\music\\.workbuddy\\binaries\\node\\versions\\22.22.2-6\\node.exe"
```

---

## 五、想测「别人从市场装」那条路

插件包和市场包都已打好：

| 产物 | 用途 |
|---|---|
| `connectors/dist/pilotv-artifacts-1.0.0.zip` | 插件包，外层带 `pilotv-artifacts/` 目录 |
| `connectors/dist/pilotv-marketplace-1.0.0.zip` | 市场包，根目录即市场根，插件在 `plugin/` |

市场包布局照抄官方 `workbuddy-wecom-unified`（本机 `~/.workbuddy/plugins/marketplaces/` 可对照）：

```
.codebuddy-plugin/marketplace.json   { name, version, owner, plugins: [{ source: "./plugin" }] }
.marketplace-version
plugin/                              插件本体
```

在 **插件 → +** 里试。**还没验证过**客户端认哪种入参（本地目录 / zip 路径 / http URL）——
这是本次唯一没打通的一环，需要你在界面上看一眼才知道。

重新打包：`node connectors/build-package.mjs`

---

## 六、这次验证拿到了什么证据

不是"应该能用"，是实测：

```
PASS  marketplace.json 版本与 plugin.json 一致  —— 1.0.0 vs 1.0.0
PASS  skills/<name>/SKILL.md 存在
PASS  mcp.json 通过宿主校验规则
PASS  A: initialize + tools/list + tools/call 全通  —— 8 个工具
PASS  .mcp.json 未误用 AGP 占位符
PASS  B: initialize + tools/list + tools/call 全通  —— 8 个工具
=== 15/15 通过 ===
```

MCP App 面板链路（`tools/verify-mcp-app.mjs`，13 项全过）：

```
PASS  存在带 _meta.ui.resourceUri 的工具  —— publish_artifact / list_artifacts → ui://pilotv/console
PASS  资源 mimeType 是 mcp-app  —— text/html;profile=mcp-app
PASS  resources/read 返回非空 text  —— 7430 字符
PASS  HTML 注入了 <base href>  —— http://127.0.0.1:8800
PASS  CSP 放行了成果台源  —— connectDomains/resourceDomains 均含 http://127.0.0.1:8800
PASS  接口带 CORS 放行头  —— *
PASS  OPTIONS 预检通过  —— HTTP 204
```

```
$ codebuddy mcp list          # 配置目录指向 ~/.workbuddy
pilotv-artifacts: node ...\server\mcp-stdio.mjs - ✓ Connected
```

复跑：`node connectors/pilotv-artifacts/tools/verify-plugin.mjs`
　　　`node connectors/pilotv-artifacts/tools/verify-mcp-app.mjs`

---

## 七、三个坑，写下来免得再踩

**1. 插件里的 MCP 文件名有两个，占位符不一样。**

| 文件 | 谁读它 | 占位符 |
|---|---|---|
| `mcp.json` | AGP 规范加载器（官方 `ima-mcp`、`tencent-docs` 就这么写） | `${PLUGIN_ROOT}` |
| `.mcp.json` | Claude 兼容加载器（官方内置 `mcp-miora`、`weixinpay` 就这么写） | `${CODEBUDDY_PLUGIN_ROOT}` |

两个都放，各用对的占位符。谁先加载都能跑；同名 server 冲突时宿主记一条 warn 然后跳过，
不会崩。**别把 `${PLUGIN_ROOT}` 写进 `.mcp.json`** —— 那条路径只展开 `CODEBUDDY_`/`CLAUDE_` 前缀。

**2. `codebuddy` CLI 和桌面端读的不是同一份配置。**

CLI 读 `~/.codebuddy.json`（按项目分组），桌面端读 `~/.workbuddy/mcp.json`。
用 CLI 验桌面端配置，要加 `CODEBUDDY_CONFIG_DIR=~/.workbuddy`，否则会误判成"没配置"。
另外 CLI 跑 `-p` 需要登录态，桌面端登录不共享给 CLI。

**3. 端口探活把「有响应但不是我们」的端口判成了空闲。**

`portIsTaken()` 原来写 `if (!r.ok) return false` —— 端口上有人但返回 404/500 时被判成空闲，
接着 `listen()` 抛 `EADDRINUSE`；而 `onError` 在重试前把自己的错误监听器摘掉了，
没人接这个 error 事件，Node 直接把进程打挂。表现就是**成果台时好时坏、面板偶发白屏**。
本机 8801 上跑着仓库的 `artifacts-mcp.mjs`，正好踩中。

现在：有响应就算占用（除非健康接口明确答 `service: "pilotv-artifacts"`），
`onError` 不再摘监听器、最多重试 20 次。

**4. 内嵌面板要同时满足三件事，缺一就白屏。**

- HTML 里注入 `<base href="http://127.0.0.1:PORT/">`（相对取数才会指回成果台，而不是宿主网关）
- `content._meta.ui.csp` 的 `connectDomains` + `resourceDomains` 放行成果台源
- 成果台响应带 `Access-Control-Allow-Origin`（面板源是宿主网关，属跨源）

三件都在 `server/http.mjs` + `server/mcp-stdio.mjs` 的 `resources/read` 里实现，
`tools/verify-mcp-app.mjs` 逐条验。

# 成果台打包为 WorkBuddy 连接器 + 本地显示问题修复

日期：2026-11-16
分支：main（HEAD `ac3c3cb`）

---

## 一、本地显示问题：已修复并验证

### 用户报告
> 只能看到一部分三维模型，图纸和图片、文本类内容看不到

### 真正根因（前端折叠逻辑，与后端无关）

后端数据一直是完整的（2468 条全 ready）。问题出在
`ui/src/components/app-shell/artifactRounds.ts` 的 `finalArtifacts()`。

它的本意是「一轮只留最后一份」—— 收起 agent 一口气发出的草稿/预览/切片。
但分组键只用了 `run_id + ts`，而**成果台的 ts 只有秒级精度**。于是：

* 同一秒发布的 `model3d` / `drawing` / `image` / `doc` 被当成「同一轮」，
  只保留排第一的那份，其它类型整类消失；
* 只加 `kind` 仍不够 —— 真实数据里一个 CAD 会话会在同一秒发布多个**不同零件**：
  `rot.step` / `plate.step` / `cyl.step` / `cube.step`，
  `C_概念方案_车顶架.stl` / `C_概念方案_车尾架.step` / `D_深化方案_车尾帐.stl`。
  这些是并列成果，不是阶段，按 kind 折叠照样吃掉。

**实测对比（全库 2468 条）**

| 类型 | 总数 | 旧逻辑可见 | 修复后可见 |
|---|---|---|---|
| 三维模型 model3d | 1279 | **185** | 1279 |
| 图片 image | 806 | **239** | 804 |
| 图纸 drawing | 168 | **26** | 167 |
| 网页 page | 115 | **47** | 108 |
| 文档 doc | 94 | **48** | 94 |
| 视频 video | 6 | **2** | 6 |
| **合计** | **2468** | **547（22%）** | **2458（99.6%）** |

旧逻辑下 78% 的成果在前端被吞掉 —— 与用户描述逐项吻合。

### 修复
`artifactRounds.ts`：分组键改为 `run_id ^@ ts ^# kind ^% 文件名|标题|id`。

只有**同一个文件**在同一秒被重复发布才算重复。原则是「宁可多显示一份，
不能少显示一份」—— 少显示的代价是用户认为成果丢了。

### 第二处修复：类型筛选不再跨会话记忆

`ArtifactsConsolePane.tsx` 原先把类型筛选存进 `localStorage`
（`pdconsole.artifacttype.v1`）。用户点过一次「三维模型」后，
以后每次打开成果台都只看得到模型 —— 这也是「只有三维模型」的一部分成因。

改为：打开就是「全部类型」，当次可筛，重开回到全部；同时清掉旧的 localStorage 值，
自动帮老用户解卡。测试 `ArtifactsConsolePane.test.tsx` 同步更新。

### 验证
* `npx tsc --noEmit` 通过；`eslint` 仅一个与本次无关的既有 warning。
* 构建产物 `dist/assets/App-CDbdBPfF.js` 已确认包含新分组键
  `^@${ts}^#${kind}^%${identity}`。
* 3001 端口已伺服新产物（入口 `index-BcnPhk_.js`），无需重启（静态读盘）。
* 部署副本 `C:\Users\music\AppData\Local\PilotV\repo\...\ui\dist` 已同步，
  assets 数量与源码树一致（223），旧 chunk 已清理。

> 注：浏览器页面本身需要登录（401），未做登录态截图验证；
> 结论基于 API 全量数据 + 产物字节码校验。

---

## 二、成果台连接器：已构建并端到端验证

### 位置
```
connectors/pilotv-artifacts/            ← 源目录
connectors/pilotv-artifacts-1.0.0.zip   ← 分发包（约 36 KB）
```

### 结构（符合 Agent Plugins 1.0.0 + WorkBuddy 连接器约定）
```
pilotv-artifacts/
├── .codebuddy-plugin/
│   ├── plugin.json          # 清单：$schema / name / version / extensions.ai.workbuddy
│   └── marketplace.json     # 市场索引（plugins[].source = "."）
├── mcp.json                 # stdio：command=node, args=${PLUGIN_ROOT}/server/mcp-stdio.mjs
├── ai.workbuddy/assets/icon.svg
├── skills/pilotv-artifacts/SKILL.md
├── server/
│   ├── mcp-stdio.mjs        # 零依赖手写 JSON-RPC（8 个工具）
│   ├── http.mjs             # 内置成果台（REST + Web UI）
│   ├── store.mjs            # node:sqlite 存储
│   └── thumb.mjs            # 纯 JS PNG 缩略图（zlib 解/编）
└── README.md
```

### 关键技术决策（都有实测依据）

1. **零依赖手写 MCP 协议壳**。官方市场 567 个连接器全走 npm/pypi 单包分发；
   引 `@modelcontextprotocol/sdk` 就得让用户装依赖树或打包 SDK。
   `cli/secrets-mcp.mjs` 已有同样先例。
2. **自带后端，不连 127.0.0.1:8799**。指向用户机器上不存在的服务 = 装上就是死的。
   侧车自己起内置后端，数据落 `PLUGIN_DATA`。
3. **`command: "node"` + `args: ["${PLUGIN_ROOT}/..."]`**。
   规范明确：占位符展开只对 `args`/`env`/`cwd` 生效，**不适用于 `command`**，
   且 `command` 必须是单个可执行 token。Windows 上无法直接 exec `.mjs`，
   所以用 `node` 起解释器、路径放 args。这是跨平台的唯一正解。
4. **端口主动探测避让**。Windows 上 `0.0.0.0:8799`（本机 Python 版）与
   `127.0.0.1:8799` 可以**同时绑定**且不报 EADDRINUSE，两个成果台抢同一端口号。
   改为监听前先探活，被占则顺延（实测从 8799 正确避到 8800）。

### 8 个工具（全部实测通过）
`publish_artifact` / `list_artifacts` / `get_artifact` / `get_artifact_text` /
`get_artifact_feedback` / `wait_artifact_rework` / `compare_artifact_versions` /
`annotate_artifact`

### 修复过程中发现的真实 bug
| 问题 | 现象 | 修法 |
|---|---|---|
| Windows 路径 | `import('C:\\...')` 报 `Received protocol 'c:'` | 用 `pathToFileURL()` |
| 路由顺序 | `/api/artifacts/wait-rework` 被 `/:id` 抢先匹配，报「成果不存在」 | 静态路径注册在 `/:id` 之前 |
| 同步阻塞 | `waitRework` 用 `Atomics.wait` 卡死事件循环，永远等不到唤醒 | 改 `async` + `setTimeout` 让出循环（实测 1.6s 唤醒） |
| 缩略图永远是占位 | 列表一列灰块，分不清哪件是哪件 | `thumb.mjs` 纯 JS 解码 PNG + 盒式缩放 + 重编码 |
| 后端字段差异 | Python 版 list 返回 `artifacts`，内置版返回 `items` | `listItems()` 双向兼容 |
| Python 的 aux 过滤 | 正常文件被 409 拒 | 捕获 `verdict === 'aux'` 自动补 `deliverable:"final"` 重试 |

### 验证记录
* zip 解压 → 设 `PLUGIN_ROOT`/`PLUGIN_DATA` → `initialize` / `tools/list` / 8 工具全通。
* 四类成果（model3d / drawing / image / doc）全部 `displayable=true`。
* 跨进程持久化：新进程能读回正文与列表。
* Web UI 截图确认：缩略图各不相同、Markdown 正文完整渲染。

---

## 三、未验证项（诚实清单）

1. **官方市场提交入口与审核标准**：Agent Plugins 规范明确「分发由客户端管理」，
   站点无提交表单。WorkBuddy 侧需内部渠道确认。
2. **`${PLUGIN_ROOT}` 在 WorkBuddy 实现里的展开行为**：规范有，但本机未实测
   「WorkBuddy 加载这个 mcp.json 后子进程收到的 args」。
3. **官方市场 567 个连接器无自带脚本先例**（全是 npm/pypi/远端 URL）。
   本包属于新形态，可能被审核约束。备选：把 server 发布成 npm 包，
   `mcp.json` 改 `npx -y pilotv-artifacts-mcp`。
4. **AGPL-3.0 边界**：本连接器不含任何 Python 代码，规避了
   `pilotdeck-mobile/upstream-official` 的许可传染。若日后把 Python 成果台
   源码打进发行物，需重新评估。
5. **连接器未与 PilotV 主仓共库**：`connectors/` 是新增目录，尚未提交。

---

## 四、改动文件清单

### 本次新增
```
connectors/pilotv-artifacts/**            （10 个文件）
connectors/pilotv-artifacts-1.0.0.zip
docs/handoff-20261116-*.md                （本文）
docs/research-pilotv-as-workbuddy-package.md（前序调研）
```

### 本次修改（前端显示修复）
```
ui/src/components/app-shell/artifactRounds.ts          分组键按身份
ui/src/components/app-shell/ArtifactsConsolePane.tsx   类型筛选不持久化
ui/src/components/app-shell/ArtifactsConsolePane.test.tsx  测试同步
```

### 前序会话已修改（同一主题，一并留档）
```
artifacts_store.py                    materialize_done 状态推进与 error 解耦
artifacts_console.py                  Materializer 队列无上限 + 启动自愈 + force_status
ui/src/.../artifactsMedia.ts          artifactAvailability()
ui/src/.../ArtifactStage.tsx          missing/pending 提示块
```

### 未触碰（他人未提交改动，按 AGENTS.md 约定）
`README.md`、`cli/pilotv.mjs`、`deploy/dist-manifest.sha256`、`deploy/release.json`

---

## 五、下次接手先看

1. `connectors/pilotv-artifacts/README.md` —— 连接器的技术选择与本地验证命令。
2. `docs/research-pilotv-as-workbuddy-package.md` —— 打包路线的调研依据。
3. 若要提交：`connectors/` 与前端三个文件可以一起提；
   注意 `deploy/` 下的改动不是本次的。

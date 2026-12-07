# PilotV 打包成 WorkBuddy 技能 / 连接器 / 应用 —— 落地规范

> 调研日期：2026-11-16　｜　环境：Windows 11 + WorkBuddy 桌面版 5.11.3
> 全部结论均来自本机实读文件与官方在线 schema/文档，来源逐条标注（文件路径+行号，或 URL）。
> 配套文档：[`research-pilotv-as-workbuddy-frontend.md`](research-pilotv-as-workbuddy-frontend.md)、[`route-c-implementation-research.md`](route-c-implementation-research.md)

---

## 0. 一句话结论

**PilotV 有三个可发布单元，且优先级明确：**

| 单元 | 形态 | 可复用资产 | 阻塞项 |
|---|---|---|---|
| **① 成果台连接器** | Connector（MCP，streamable-http 或 stdio） | `artifacts-mcp.mjs` 的 7 个工具、`cli/secrets-mcp.mjs` 的无依赖 stdio 协议壳 | SDK 依赖不可移植（需自包含）；鉴权方案未定 |
| **② 成果台操作技能** | Skill（知识 + 脚本） | `cli/secrets-skill/SKILL.md` 的写法、`README.md:117-131` 的 37 条 REST 清单、`cli/pilotv.mjs` 命令骨架 | SKILL.md frontmatter 字段不全；**硬依赖 PilotV 私有 MCP/CLI 路径，脱离仓库即失效** |
| **③ 成果台 Web 应用** | 应用（`workbuddy_sites_deploy`） | `pilotdeck-mobile/upstream-official/ui` 的成果台面板与三维查看器 | AGPL-3.0 + 沙箱无数据库，双重阻塞，建议最后做 |

**`plugins-src/gateway-keeper/` 不能直接发布** —— 它的 `manifest.json` 是 PilotDeck 宿主的私有插件格式，与 WorkBuddy 的 `.codebuddy-plugin/plugin.json` 完全不同（详见 §3.5）。

**最大的信息缺口**：官方文档（Skills-Market / Plugins / Connector 三页）**均未写明"提交到官方市场"的入口、提交流程与审核标准**。详见 §7.3。

---

## 1. Skill 规范

### 1.1 目录结构

权威来源：内置 `skill-creator` 技能，`C:/Users/music/.workbuddy/plugins/cache/workbuddy-builtin/skill-skill-creator/5.11.3-wb.43806934.gecace0f7.ha395516167d4/SKILL.md:31-42`

```
skill-name/
├── SKILL.md          (必需) — YAML frontmatter + Markdown 正文
├── scripts/          (可选) — 可执行代码，重复重写或需确定性的场景
├── references/       (可选) — 按需载入上下文的参考文档
└── assets/           (可选) — 输出用的模板/图标/字体
```

### 1.2 SKILL.md frontmatter 字段

**硬性校验规则**（`scripts/quick_validate.py`，同目录）：脚本是打包前的实际校验器，规则是硬编码的。

| 字段 | 必需性 | 规则 | 来源 |
|---|---|---|---|
| `name` | **必需** | 必须匹配 `^[a-z0-9-]+$`（仅小写字母/数字/连字符）；不能以 `-` 开头或结尾；不能含 `--` | `quick_validate.py:43-46` |
| `description` | **必需** | **不能包含尖括号 `<` 或 `>`** | `quick_validate.py:53-54` |
| `version` | 可选 | 语义化版本 | `freecad-cad/SKILL.md:4` |
| `display_name` | 可选 | 展示名 | `freecad-cad/SKILL.md:5` |
| `display_name_en` | 可选 | 英文展示名 | `freecad-cad/SKILL.md:6` |
| `description_zh` | 可选 | 中文描述 | `freecad-cad/SKILL.md:7` |
| `description_en` | 可选 | 英文描述 | `freecad-cad/SKILL.md:8` |
| `agent_created` | 强烈建议 | 设为 `true` 后 `skill_manage` 才能修改/删除该技能 | `skill-creator/SKILL.md:48` |
| `license` | 可选 | 许可证 | `skill-creator/SKILL.md:4` |
| `allowed-tools` | 可选 | 限定工具 | `skill-creator/SKILL.md:5` |
| `disable` | 可选 | 置 `false` 启用 | `skill-creator/SKILL.md:6` |

**本机 7 个已安装用户技能的实测字段集**（`C:/Users/music/.workbuddy/skills/*/SKILL.md`）：

| 技能 | 额外字段 |
|---|---|
| `blender-operation` | `version, display_name, display_name_en, description_zh, description_en` |
| `delivery-no-pseudoblock` | 同上 + `agent_created` |
| `freecad-cad` | 同上 |
| `freecad-expert` | `displayName, slug, summary, license, category` |
| `ima-skills` | `homepage, visibility` |
| `image-to-blender-3d` | `version, display_name*, description_zh/en, agent_created` |
| `threejs-3d-scene` | 仅 `display_name` |

结论：**`name` + `description` 是唯一强制项**；`version` + `display_name` + `display_name_en` + `description_zh` + `description_en` 是上架市场的实际惯例（7/7 都有其中大部分）。

### 1.3 渐进式披露（决定 SKILL.md 该写多长）

`skill-creator/SKILL.md:81-89`：

1. **Metadata（name + description）** —— 永远在上下文里（约 100 词）
2. **SKILL.md 正文** —— 技能触发时载入（**< 5k 词**）
3. **Bundled resources** —— 按需（无限，脚本可不读入上下文直接执行）

### 1.4 安装路径（注意与官方文档不一致）

- `skill-creator/SKILL.md:144-148` 写：`~/.codebuddy/skills/skill-name/`（用户级）、`.codebuddy/skills/skill-name/`（项目级）
- **本机实测**：WorkBuddy 实际装在 `C:/Users/music/.workbuddy/skills/`（7 个技能全部在此）
- 结论：以 `~/.workbuddy/skills/` 为准；`skill-creator` 文档沿用了 CodeBuddy 的旧路径。

### 1.5 打包分发

打包脚本：`skill-creator/scripts/package_skill.py`

```bash
python package_skill.py <path/to/skill-folder> [output-dir]
```

行为（`package_skill.py:47-78`）：
1. 先调 `validate_skill()` 校验，**不通过则不产出 zip**（:49-53）
2. 输出 `{skill-dir-name}.zip`（:64）
3. zip 内 arcname = 相对 skill 目录的**父目录**，即 zip 内是 `my-skill/SKILL.md` 这样**带一层技能名目录**（:73）

### 1.6 市场安装元数据

技能从市场安装后，目录内会多出 `_skillhub_meta.json`（BuiltinMarket / SkillHub 来源）或 `_knot_meta.json`（Knot 来源）。实测样例 `freecad-cad/_skillhub_meta.json`：

```json
{
  "name": "3D模型生成", "installedAt": 1794780059931,
  "source": "marketplace", "version": "1.0.0",
  "skillId": "skill_2115327388651663360", "pay_mode": 0,
  "description_zh": "...", "description_en": "...",
  "iconSource": "https://openplatform-cdn.codebuddy.cn/...",
  "iconLocalPath": "...\\_icon.png"
}
```

**这些是服务端安装时生成的，作者不需要提供**（`skillId`、`pay_mode`、`installedAt` 都是服务端字段）。作者要提供的是 `_icon.png`（市场卡片图标，实测 5/7 技能带此文件）。

编辑已安装的市场技能后，必须写 `"userModified": true` 到 `_skillhub_meta.json`，否则市场更新会静默覆盖用户改动（`skill-creator/SKILL.md:236-256`）。

### 1.7 官方文档：技能市场

来源：https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Skills-Market

- **技能市场**分「推荐 / SkillHub / 套件」三类，按**综合、使用量、安装量、更新**四维排序
- **安装技能**：
  - 技能页 + 号
  - 对话安装（**仅支持市场内技能**）
  - **上传技能**：拖拽或选择本地技能包 → "自行上传的技能包需通过「上传技能」导入"（明确排除对话安装路径）
  - **创建技能**：输入任务描述，WorkBuddy 自动生成
  - **查找技能**：输入描述自动检索安装
- **管理**：启用/关闭（开关状态存用户全局配置，**多端同步**，不改动技能原文件）；卸载（彻底删除技能+开关记录）
- **安全提示**：非官方 Skill 可能有提示词注入、越权访问、后门；安装第三方前应查权限申请、来源说明、脚本内容

---

## 2. 插件（Plugin）规范 —— WorkBuddy Code 插件体系

权威来源：官方市场内的 `plugin-dev` 技能包
`C:/Users/music/.workbuddy/plugins/marketplaces/codebuddy-plugins-official/plugins/plugin-dev/skills/plugin-structure/SKILL.md`

### 2.1 目录结构

（`plugin-structure/SKILL.md:24-37`）

```
plugin-name/
├── .codebuddy-plugin/
│   └── plugin.json      # 必需：插件清单
├── commands/            # 斜杠命令（.md）
├── agents/              # 子 agent 定义（.md）
├── skills/
│   └── skill-name/
│       └── SKILL.md     # 每个技能必需
├── hooks/
│   └── hooks.json       # 事件钩子
├── .mcp.json            # MCP 服务器定义
└── scripts/             # 辅助脚本
```

**三条硬规则**（`plugin-structure/SKILL.md:39-44`）：
1. `plugin.json` **必须**在 `.codebuddy-plugin/` 目录
2. 组件目录（commands/agents/skills/hooks）**必须在插件根层级**，不能嵌在 `.codebuddy-plugin/` 里
3. 只创建实际用到的组件目录；一律 kebab-case 命名

### 2.2 plugin.json 字段

（`plugin-structure/SKILL.md:50-98` + 实测 `plugins/github/.codebuddy-plugin/plugin.json`、`plugins/plugin-dev/.codebuddy-plugin/plugin.json`）

```json
{
  "name": "pilotv-artifacts",          // 必需，kebab-case，全局唯一
  "version": "1.0.0",                  // 建议，语义化
  "description": "一句话说明插件用途",
  "author": { "name": "...", "email": "...", "url": "..." },
  "homepage": "https://...",
  "repository": "https://github.com/...",
  "license": "MIT",
  "keywords": ["cad", "review", "artifacts"],
  "category": "development",
  "commands": "./custom-commands",     // 可选：自定义组件路径（补充默认目录，非替换）
  "agents": ["./agents", "./specialized-agents"],
  "hooks": "./config/hooks.json",
  "mcpServers": "./.mcp.json"
}
```

### 2.3 JSON Schema（权威）

`https://agent-plugins.org/schemas/1.0.0/plugin.schema.json`

| 字段 | 类型 | 约束 | 必需 |
|---|---|---|---|
| `$schema` | const | `https://agent-plugins.org/schemas/1.0.0/plugin.schema.json` | **是** |
| `name` | string | 1–64 字符，`^(?!.*(?:--\|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$` | **是** |
| `version` | string | — | 否 |
| `description` | string | — | 否 |
| `author` | object | `{name?, email?, url?}`，`additionalProperties: false` | 否 |
| `homepage` | string | — | 否 |
| `repository` | string | — | 否 |
| `license` | string | — | 否 |
| `keywords` | string[] | — | 否 |
| `extensions` | object | 按反向域名命名空间键控的客户端专属数据 | 否 |

**注意 `additionalProperties: false`** —— `displayName`、`category`、`lspServers` 这些在 marketplace.json 里能见到，但**不在 plugin.json schema 内**（属于市场清单字段）。

### 2.4 可移植路径

插件安装位置随安装方式变化，**必须**用 `${CODEBUDDY_PLUGIN_ROOT}`，禁止硬编码绝对路径、`./scripts/...`（相对 CWD）、`~/plugins/...`（`plugin-structure/SKILL.md:256-301`）。

### 2.5 MCP 配置（插件侧用 `.mcp.json`，**带点**）

（`plugin-dev/skills/mcp-integration/SKILL.md:23-58`）

```json
{
  "mcpServers": {
    "database-tools": {
      "command": "${CODEBUDDY_PLUGIN_ROOT}/servers/db-server",
      "args": ["--config", "${CODEBUDDY_PLUGIN_ROOT}/config.json"],
      "env": { "DB_URL": "${DB_URL}" }
    }
  }
}
```

也可内联在 `plugin.json` 的 `mcpServers` 字段（`:44-59`）。

### 2.6 MCP 工具命名

`mcp__plugin_<plugin-name>_<server-name>__<tool-name>`（`mcp-integration/SKILL.md:190-200`）。

**这解释了 PilotV `secrets-skill/SKILL.md:9` 里的 `mcp__secrets__secret_*`** —— 那是**独立 MCP 配置**（非插件内）的命名，与插件内命名不同。

### 2.7 市场清单 `.codebuddy-plugin/marketplace.json`

实测三个市场都有这个文件：

- `C:/Users/music/.workbuddy/plugins/marketplaces/codebuddy-plugins-official/.codebuddy-plugin/marketplace.json`
- `C:/Users/music/.workbuddy/plugins/marketplaces/workbuddy-connector-plugins-official/.codebuddy-plugin/marketplace.json`
- `C:/Users/music/.workbuddy/plugins/marketplaces/experts/.codebuddy-plugin/marketplace.json`

顶层结构（实测 `experts` 版，最简）：

```json
{
  "name": "experts",
  "description": "experts marketplace (auto-generated)",
  "plugins": [
    { "name": "cad-master-ai", "source": "./plugins/cad-master-ai",
      "description": "...", "version": "1.0.0" }
  ]
}
```

官方版带 `owner`（`codebuddy-plugins-official/.codebuddy-plugin/marketplace.json:4-7`）：

```json
"owner": { "name": "CodeBuddy", "email": "codebuddy@tencent.com" }
```

**插件条目完整字段集**（实测 `codebuddy-plugins-official` 市场，涵盖 200+ 条目）：

| 字段 | 说明 |
|---|---|
| `name` | 必需，kebab-case |
| `source` | 必需，**相对市场根目录**的路径，如 `./plugins/foo`、`./external_plugins/foo` |
| `description` / `description_en` | 中英描述 |
| `version` | 语义化 |
| `author` | `{name, url}` 或 `{name, email}` |
| `homepage` / `repository` | string 或 `{url, type}` |
| `license` | 字符串，也可用 `"未声明"` |
| `category` | 分类 |
| `keywords` | string[] |
| `strict` | 布尔，`false` 表示放宽校验（社区插件常用） |
| `tags` | string[]，如 `["community-managed"]` |
| `lspServers` | LSP 服务器配置（见 `marketplace.json:1466-1476`） |

**示例条目**（`marketplace.json:23-36`，godot-mcp）：

```json
{
  "name": "godot-mcp",
  "description": "Godot 4 MCP 集成插件...",
  "description_en": "Godot 4 game development MCP integration...",
  "version": "1.0.1",
  "source": "./plugins/godot-mcp",
  "category": "game-development",
  "author": { "name": "anengyuki", "url": "https://github.com/anengyuki/Godot-mcp" },
  "homepage": "https://github.com/anengyuki/Godot-mcp",
  "repository": "https://github.com/anengyuki/Godot-mcp",
  "license": "MIT"
}
```

### 2.8 官方文档：插件系统

来源：https://www.workbuddy.cn/docs/workbuddy/Plugins

- **五种插件类型**：Skill / MCP / Hook / Agent / Rule
- **安装**：插件页 → 浏览内置列表 → 安装
- **管理**：已安装 → 管理 → 查看详情 / 卸载
- **添加第三方插件市场**：插件页 → **+** → 输入市场地址 → 确认后浏览安装
  ← **这是第三方发布的关键入口**

---

## 3. Connector（连接器）规范

### 3.1 实测规模与结构

本机已装官方连接器市场：`C:/Users/music/.workbuddy/plugins/marketplaces/workbuddy-connector-plugins-official/`

- **567 个连接器**，每个一个目录
- 标准结构（以 `connectors/24haowan-space/` 为例）：

```
connectors/<name>/
├── .codebuddy-plugin/
│   └── plugin.json        # 必需
├── mcp.json               # MCP 配置（480/567 有）
├── .mcp.json              # 另一种写法（13/567 有），两者不共存
├── ai.workbuddy/
│   └── assets/
│       └── icon.svg       # 卡片图标
└── skills/
    └── <skill-name>/
        └── SKILL.md       # 教模型何时/怎么用这个连接器
```

**`mcp.json` vs `.mcp.json` 的实测分布**：
- 官方**连接器**市场用 **`mcp.json`（无点）**：480 个
- 官方**插件**市场用 **`.mcp.json`（有点）**：如 `plugins/github/.mcp.json`
- 无一个连接器同时有两份

### 3.2 plugin.json 字段（连接器专用扩展）

权威 schema：`https://agent-plugins.org/schemas/1.0.0/plugin.schema.json`（`$schema` + `name` 必需，其余同上）

官方连接器的实际内容（实测 `connectors/24haowan-space/.codebuddy-plugin/plugin.json`）：

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "description": "...",
  "extensions": {
    "ai.workbuddy": {
      "display": {
        "name": "活页",
        "name_en": "LivePage",
        "name_zh": "活页",
        "description_en": "...",
        "description_zh": "...",
        "examples_en": ["... 3-5 条典型提问 ..."],
        "examples_zh": ["... 3-5 条典型提问 ..."]
      },
      "policy": {
        "minWorkbuddyVersion": "4.24.0",
        "visible_in": ["internal", "iOA", "cloudhosted", "selfhosted"]
      },
      "schemaVersion": "1.0.0"
    }
  },
  "keywords": ["mcp", "skills"],
  "name": "24haowan-space",
  "version": "1.18.0+wb.7af2245ad5255157"
}
```

**`extensions.ai.workbuddy` 子字段汇总**（实测 567 个连接器 + schema 交叉验证）：

| 字段 | 必需性 | 说明 | 来源 |
|---|---|---|---|
| `display.name` / `name_zh` / `name_en` | 建议 | 卡片名称 | `24haowan-space/plugin.json:23-25` |
| `display.description_zh` / `description_en` | 建议 | 卡片描述 | `:8-9` |
| `display.examples_zh[]` / `examples_en[]` | 建议 | 3–5 条典型自然语言提问，**这是连接器被模型正确选中的关键** | `:9-22` |
| `policy.minWorkbuddyVersion` | 可选 | 最低 WorkBuddy 版本 | `:28` |
| `policy.visible_in[]` | 可选 | 可见范围，取值 `internal`/`iOA`/`cloudhosted`/`selfhosted`；实测 148 个连接器全量声明 | `ai-hive/plugin.json:31-36` |
| `setup.mcpServers.<key>.preAuth` | 可选 | 预认证方式，实测 6 个连接器用 `"cli"` | `ai-hive/plugin.json:39-49` |
| `setup.mcpServers.<key>.runtime` | 可选 | `{type:"node", version:">=20.19.0"}` | `ai-hive/plugin.json:43-46` |
| `schemaVersion` | 建议 | `"1.0.0"` | `24haowan-space/plugin.json:30` |

**实测覆盖率**：`display` 字段 554/567 个连接器有（97.7%）；`visible_in` 148 个声明。

### 3.3 mcp.json 三种 server 类型

权威 schema：`https://agent-plugins.org/schemas/1.0.0/mcp.schema.json`
（`$schema` + `mcpServers` 必需；每个 server 是 `oneOf[stdio | streamable-http | sse]`，`additionalProperties: false`）

**stdio**（实测 `connectors/ai-hive/mcp.json`）：

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  "mcpServers": {
    "ai-hive": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@infimind-next/ai-hive-mcp@latest"]
    }
  }
}
```

schema 允许的 stdio 字段：`type`(const `stdio`)、`command`(必填)、`args[]`、`env{}`、`cwd`
- `env` 的 **propertyNames 禁止** `PLUGIN_ROOT` / `PLUGIN_DATA`
- `cwd` **必须**匹配 `^(?:\./|\$\{PLUGIN_ROOT\}(?:/|$)|\$\{PLUGIN_DATA\}(?:/|$))`

**streamable-http**（实测 `connectors/24haowan-space/mcp.json`、`connectors/ima-mcp/mcp.json`）：

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  "mcpServers": {
    "24haowan-space": {
      "type": "streamable-http",
      "url": "https://space.24haowan.com/mcp"
    }
  }
}
```

**sse**（legacy）：`{type:"sse", url, headers}`

### 3.4 连接器自带的 SKILL.md

每个连接器自带 `skills/<name>/SKILL.md`，教模型**何时**用、**怎么**用。实测 `connectors/24haowan-space/skills/24haowan-space/SKILL.md:1-9` 的 frontmatter：

```yaml
---
name: 24haowan-space
description: 用户说「分享到微信」「推送到我微信」...时使用：...
metadata:
  ai.workbuddy.description_zh: ...
  ai.workbuddy.description_en: ...
  ai.workbuddy.version: 1.37.0
  ai.workbuddy.author: 24好玩
---
```

**注意**：连接器里的 SKILL.md frontmatter 用的是 `metadata.ai.workbuddy.*` 命名空间（与 §1.2 顶层字段不同）。`description` 里必须写**触发词**（用户会说的原话）。

### 3.5 官方文档：连接器

来源：https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Connector

- **两种实现形态**：**MCP + CLI**（标准化协议）、**Skill + CLI**（内置脚本）
- **添加连接器**：侧边栏「专家·技能·连接器」→ 连接器页签 → 卡片右上角 **+** → 完成登录/授权
- **三种使用方式**：连接器页「去对话」/ 新建任务时 `+ > 连接器` / 执行任务中按需连接（弹「连接引导卡片」）
- **授权失效处理**：输入框上方出现「连接器需要重新连接」卡片，点「重新连接」→ 授权成功后**自动重试刚才失败的那一步**（只重试一次）
- **停止使用 vs 解绑**：停止使用 = 关开关；解绑 = 断开连接
- **自定义连接器**：连接器管理页右上角「**自定义连接器**」按钮 → 安装自定义 MCP 服务 → "配置方式与 MCP 配置类似"
- **权限边界**（审核重点）：每个连接器独立授权 / **不主动定时抓取** / 不超出用户已有权限范围
- **信息收集四类**：第三方账号标识、授权凭据、第三方业务数据、用户写入数据（后者"非必要"）

### 3.6 PilotV 的 `plugins-src/gateway-keeper/` —— 格式不匹配

`C:/Users/music/projects/pilotv/plugins-src/gateway-keeper/manifest.json`（完整内容）：

```json
{
  "name": "gateway-keeper",
  "displayName": "Gateway Keeper",
  "version": "1.0.0",
  "description": "Keeps exactly one agent-gateway supervisor alive...",
  "author": "PilotV",
  "icon": "Activity",
  "type": "module",
  "slot": "tab",
  "entry": "index.js",
  "server": "server.mjs",
  "permissions": []
}
```

这是 **PilotDeck 宿主**的插件格式（`slot: "tab"` 表示在宿主里占一个标签页，`entry`/`server` 是宿主加载约定）。对照 WorkBuddy：

| 维度 | gateway-keeper | WorkBuddy 连接器 | WorkBuddy 插件 |
|---|---|---|---|
| 清单路径 | `manifest.json`（根） | `.codebuddy-plugin/plugin.json` | `.codebuddy-plugin/plugin.json` |
| UI 入口 | `entry: index.js` + `slot: tab` | 不支持（无此概念） | 不支持（无此概念） |
| 后端 | `server: server.mjs`（宿主拉起进程，读 stdout 报 `{"ready":true,"port":N}`） | 由 MCP 传输层接管 | `.mcp.json` / `mcpServers` |

`index.js:1-8` 自己写明了加载方式："宿主把这份文件当文本取回来，包成 Blob URL 再 import()"，并要求导出 `mount`/`unmount`。**WorkBuddy 侧没有这个插槽**。

**且它的功能本身是内部运维件**（保证 PilotDeck 的 supervisor 存活），对外分发无用户价值。

**结论：`gateway-keeper` 不能直接发布，也不建议改造发布。** 若确实要留一份 WorkBuddy 侧的状态面板，应重写为一个 `skills/` 技能（读 `pilotv_gateway.mjs` 的 `/health`），而不是移植插件格式。

---

## 4. 应用（可发布链接的 Web 界面）

### 4.1 工具契约

`workbuddy_sites_deploy` 的完整 schema 已通过 ToolSearch 获取。关键约束：

| 约束 | 内容 |
|---|---|
| 端口 | **只暴露一个公共端口**，经反向代理域名访问；端口由 `PORT` 环境变量注入 |
| 绑定 | 服务**必须**监听 `PORT` 并绑 **0.0.0.0** |
| 静态站 | **不要**手写 Node 服务，用 `python3 -m http.server "$PORT" --bind 0.0.0.0` |
| Vite 系 | 必须 `server.host = "0.0.0.0"` 且 `server.allowedHosts: true`，否则报 "Blocked request. This host is not allowed." |
| 沙箱能力 | 只有 Node.js / Python / Go / 静态站；**无数据库、缓存、消息队列** |
| 直接拒绝 | Java/Maven/Gradle 项目；需要 MySQL/PostgreSQL/Redis/MongoDB/Kafka 的项目（返回 `sites_deploy_unsupported`） |
| 入口缺失 | `package.json` 无 `start`/`serve`/`dev` script、无 `main`、根目录无 `server.js`、且非静态站 → `no-start-entry` |
| 必填参数 | `directory`（绝对路径）、`domainPrefix`（≤32 字符，小写字母/数字/连字符，ASCII slug） |
| 同意机制 | `userAskedToPublish` **只在用户最新一条消息明确要求发布时才置 true**；否则对已有线上链接的目录会返回 `sites_deploy_needs_confirmation` |
| 覆盖语义 | 发布**总是覆盖**：按 `directory` 定位应用，链接不变、线上内容被替换；无"创建第二个应用"参数 |

### 4.2 官方文档：网站应用开发与发布

来源：https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/App-Publishing/Web-App

- **与「轻量发布」的选择**：轻量发布 = 把页面快速发成在线链接；网站应用 = 用 HTML 和 CSV 做持续维护的看板/台账/工作台，**需要注册登录、提交信息或上传文件时选网站应用**
- **云服务四件套**：云数据库（保存用户提交的信息）、身份认证（登录并区分数据/权限）、文件存储（图片/附件）、数据统计（用户数与注册趋势）
- **发布**：预览区工具栏「分享」，或对话中说「发布」「上线」→ 获得独立网站链接。**发布后任何获得链接的人都能访问**
- **更新**：改完线上不会自动变。分享面板点「更新」或说「更新发布」，**链接保持不变**
- **下线**：分享面板点「下线」或说「下线这个应用」→ 原链接打不开，但应用与云服务数据保留
- **管理**：设置 > 数据管理 > 应用（集中查看、查看发布链接、管理云服务与发布状态）
- **发布前自查**：登录是否正常、提交数据是否落库、不同角色看到的权限是否符合、**页面与展示数据是否适合对外公开**（避免敏感信息随应用发布）

### 4.3 对 PilotV 的直接含义（关键阻塞）

PilotV 成果台是 **Python + aiohttp + SQLite**（`README.md:12`，37 条 REST，`artifacts_console.py`），而 `workbuddy_sites_deploy` 沙箱：

1. **无数据库** → SQLite 也不可靠（沙箱文件系统不保证持久），且工具明确拒绝 MySQL/PG 等
2. **AGPL-3.0** → vendor 的 PilotDeck 前端（`pilotdeck-mobile/upstream-official/`，`README.md:11`）对外分发需按 AGPL 处理（`research-pilotv-as-workbuddy-frontend.md:243`，`route-c-implementation-research.md:175` 均记为"需法务确认"）
3. **单端口 + 反代域名** → 现有前端 + 网关 5186 + 成果台 8799 + PilotDeck 3001 的多端口拓扑需压平成一个

---

## 5. PilotV 资产盘点

### 5.1 `cli/secrets-skill/SKILL.md` —— 技能雏形评估

**位置**：`C:/Users/music/projects/pilotv/cli/secrets-skill/SKILL.md`（110 行）

**已具备**：
- frontmatter 含 `name: secrets` + 完整 `description`（含触发词与硬规则）✅
- 正文结构优秀：硬规则 4 条 → 工具表 → 命名规范 → 典型用法 → 失败处理表 → CLI 兜底 → 边界
- 明确"不回显""不落盘""不要主密码"的安全约束（:12-20）
- 有 CLI 兜底路径（:92-101），不强制 MCP

**离可发布还差**：

| 缺口 | 具体 | 严重度 |
|---|---|---|
| frontmatter 字段不全 | 缺 `version`、`display_name`、`display_name_en`、`description_zh`、`description_en` | 中 |
| 目录位置不对 | 在 `cli/secrets-skill/` 下，而技能应是**独立目录**，且 `name: secrets` 与目录名 `secrets-skill` 不一致（`quick_validate.py` 不校验目录名，但 `init_skill.py:302` 要求 "Must match directory name exactly"） | 中 |
| **平台耦合（致命）** | :9 写"本会话若已加载 `secrets` MCP，工具名是 `mcp__secrets__secret_*`"；:83-101 的 CLI 路径是 `node cli/pilotv.mjs secrets ...`（相对 PilotV 仓库根）。**脱离本仓库发布后，MCP 与 CLI 两条路都断** | **高** |
| 依赖外部 CLI | 需要 `bw` CLI + `~/.pilotdeck` 布局（`cli/secrets-mcp.mjs:15-24`），第三方用户没有 | **高** |
| 无 scripts/references/assets | 110 行正文偏长但未超 5k 词，可接受；但 `bw` 命令细节适合进 `references/` | 低 |
| 无图标 | 官方市场技能卡片带 `_icon.png`（5/7 实测） | 低 |
| 未打包 | 没有 zip | 低 |

**结论**：`secrets` 技能本身质量高，但**它不是"PilotV 打包"的好起点** —— 它是通用 Bitwarden 技能，只是恰好长在 PilotV 里。若要发布，应该**去 PilotV 化**：
- 工具名改成通用描述（不要绑定 `mcp__secrets__*`）
- CLI 兜底改成通用 `bw` 命令或独立脚本
- 明确前置条件：`bw` CLI 已安装并已登录

### 5.2 `plugins-src/gateway-keeper/` —— 格式不匹配

见 §3.6。结论：**不能直接发布，不建议改造**。

### 5.3 `artifacts-mcp.mjs` —— 最有价值的资产

**位置**：`C:/Users/music/projects/pilotv/artifacts-mcp.mjs`（**实测 383 行**；README 写"313 行"，已过时）

**工具清单（实测 7 个，README 说 4 个 —— 文档不一致）**：

| 工具 | 行号 |
|---|---|
| `publish_artifact` | :88 |
| `get_artifact_feedback` | :132 |
| `wait_artifact_rework` | :150 |
| `compare_artifact_versions` | :172 |
| `post_room_message` | :190 |
| `read_room_messages` | :209 |
| `wait_room_message` | :222 |

> `README.md:135-136` 写"暴露 4 个工具：publish_artifact、get_artifact_feedback、wait_artifact_rework、compare_artifact_versions"，漏了 3 个 room 工具。发布时应一并修正。

**传输形态**：StreamableHTTP，端口 8801，路径 `/api/artifacts-mcp`（:60-63）→ **正好匹配 connector 的 `streamable-http` 类型**

**致命阻塞：SDK 依赖不可移植**（`artifacts-mcp.mjs:37-53`）

```js
const SDK_CANDIDATES = [
  process.env.PILOTDECK_SRC,
  path.join(os.homedir(), "PilotDeck-src"),
  path.join(os.homedir(), "src", "PilotDeck"),
  "/opt/PilotDeck",
].filter(Boolean);
const SDK_SUFFIX = "node_modules/@modelcontextprotocol/sdk/dist/esm";
```

找不到就 `process.exit(1)`。**这是为「不铺依赖树」做的设计，但发布到市场就完全不可用**（用户机器上没有 PilotDeck-src）。

**已踩过的 5 个坑（注释里写明"别改回去"，:9-16）**，改造时必须保留：
1. `registerTool` 的 inputSchema 用裸 JSON Schema 会抛 → 用低阶 API `new Server()` + `setRequestHandler`
2. 复用同一 protocol 实例 → "Already connected to a transport" → 必须 stateless，每请求新建实例
3. zod 不是顶层依赖 → 低阶 API 完全绕开
4. `listTools` 返回项字段是 `toolName`/`wireName`，不是 `name`
5. 8799 被 console 占用 → 侧车用 8801

**改造方案**：把 `@modelcontextprotocol/sdk` 作为**真实依赖**打进包（`node_modules` 或 `npm pack` 后安装），或参考 `cli/secrets-mcp.mjs` 的做法 —— **手写约 60 行 stdio 协议壳**（`cli/secrets-mcp.mjs:10-13`："协议壳手写（约 60 行），不 import SDK：这样脚本在任何一台装了 node 的机器上都能跑"）。

**这是最高价值的复用点**：`secrets-mcp.mjs` 已经证明了「零依赖 stdio MCP」在 PilotV 里是可行的。

### 5.4 `cli/secrets-mcp.mjs` —— 可直接移植的 stdio 模式

- 传输：stdio（`cli/secrets-mcp.mjs:2-6` 说明为什么不用 HTTP：无共享状态、不占端口、失败模式简单）
- 协议壳手写约 60 行，不 import SDK
- 安全约束三条：① 不接受会话密钥/主密码作为工具参数 ② 写条目走 stdin 不进 argv ③ `secret_run` 回流把密文替换成 `***`

**这三条安全约束是「发布到市场」时审核最看重的部分**，应作为 PilotV MCP 的通用基线。

### 5.5 `service/pilotv_gateway.mjs` —— 网关

- 端口 5186，`classifyPath()` 返回 4 类路由：`room` / `artifacts` / `backend` / `socket` / `static`（:159-176）
- `buildAllowlist()`（:179-181）—— **只有清单里的地址才允许被转发，浏览器无法自带任意目标，不是开放代理**
- 令牌由服务端持有，`stripCallerAuth=true` 时先摘掉浏览器的 Authorization/Cookie 再换成网关自己的 Bearer

**这段安全设计是 connector 鉴权方案的现成模板。**

### 5.6 两份调研文档中与「打包成 WorkBuddy 技能/应用」直接相关的结论

**`research-pilotv-as-workbuddy-frontend.md`：**

| 行号 | 结论 | 对打包的直接影响 |
|---|---|---|
| :22 | **"别换 PilotDeck 的对话面，把 PilotV 收敛成『成果台 + 网关』，让 WorkBuddy 通过 MCP 发布成果、通过 ACP 接收返工指令"** | 决定了「打包」的对象是**成果台能力**，不是对话前端 |
| :32 | 成果台「**与 agent 无关**，能被任何 agent 调用」 | 成果台可作为独立可发布单元，不绑定任何执行内核 |
| :33-34 | MCP 侧车 4 工具（8801）、网关（5186）「与 agent 无关」 | 这两个是打包的天然边界 |
| :174-185 | **路线 D（增量）：WorkBuddy 作为"执行器"接入现有闭环**，工作量天级 | 「WorkBuddy 经 MCP 发布成果」= 打包后的第一场景 |
| :210 | 阶段 1（天级）= 让 WorkBuddy 通过 MCP 发布成果、通过 `cbc -p --resume` 接返工 | 打包后 0 开发即可验证 |
| :244 | **`--serve` 本质是本地 RCE 入口**：必须 password、仅绑回环、token 由网关服务端持有，**绝不下发浏览器** | **连接器鉴权设计的硬约束** |
| :261 | "**先把成果台这条接上——它本来就不关心谁来干活**" | 打包优先级依据 |

**`route-c-implementation-research.md`：**

| 行号 | 结论 | 对打包的直接影响 |
|---|---|---|
| :7-23 | **`cbc --serve` 没有可嵌入的 Web UI**（"Web UI is not built"），C2 不可行 | 「把 WorkBuddy 界面嵌进 PilotV」这条路不存在 → 应用路线只能自己写前端 |
| :64 | **C0 并列窗口**：WorkBuddy 桌面端照常用，PilotV 只当成果台；**WorkBuddy 经 MCP 发布/读返工意见**，开发量 0 | **这就是"打包成连接器"后能达到的状态，且今天就能做** |
| :65 | C1 自研薄会话页，约 3–7 天 | 若要"一个界面"，需自研前端（不是嵌官方） |
| :74-88 | 网关加 `/buddy` 路由、`workbuddyTargets`、`stripCallerAuth=true` | 「成果台应用」的网关改造点已规划 |
| :112-116 | 成果闭环复用现有能力，无需新写 | 4 个 MCP 工具已足够支撑闭环 |
| :138 | 设备切换需另建 `workbuddyTargets` | 多设备场景的扩展点 |
| :175 | **AGPL**：新增独立 Area 属对 vendored 前端的修改，对外分发需按 AGPL-3.0 处理 | 应用路线的法务阻塞 |
| :180-182 | 建议：**今天做 C0**；本周做 C1 网关部分；**不要做 C2** | 落地节奏 |

---

## 6. 分步落地方案

### 阶段 0（今天，0 开发）—— 本地验证

不等发布，先在 WorkBuddy 里把 PilotV MCP 侧车注册上，验证「WorkBuddy 发布成果 → PilotV 成果台收到 → 人评审 → agent 读反馈」闭环。

- 依据：`route-c-implementation-research.md:180`（"今天：做 C0"）、`research-pilotv-as-workbuddy-frontend.md:210`
- 这同时是打包后的验收用例

### 阶段 1 —— 做 Connector（最优先）

**为什么先做这个**：
- 成果台「与 agent 无关，能被任何 agent 调用」（`research:32`）→ 天然是连接器
- 传输已是 StreamableHTTP，正好匹配 connector schema 的 `streamable-http` 类型
- C0 场景 0 开发可达（`route-c:64`）
- 4 个核心工具 + 3 个 room 工具已实现

**目录结构**：

```
connectors/pilotv-artifacts/
├── .codebuddy-plugin/
│   └── plugin.json        # 含 extensions.ai.workbuddy.display / policy
├── mcp.json               # streamable-http 或 stdio
├── ai.workbuddy/
│   └── assets/
│       └── icon.svg
├── skills/
│   └── pilotv-artifacts/
│       └── SKILL.md       # 触发词 + 工具用法
├── server/                # 若走 stdio
│   └── artifacts-mcp.mjs  # 改造后（SDK 自包含 或 手写协议壳）
├── references/
│   ├── api.md             # 37 条 REST 清单（复用 README.md:117-131）
│   └── artifact-kinds.md  # 6 种 kind（README.md:115）
└── README.md              # 前置条件、环境变量、故障排查
```

**plugin.json 要点**：

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "description": "把 agent 做完的成果发布到可评审的成果台，支持标注与返工闭环。",
  "extensions": {
    "ai.workbuddy": {
      "display": {
        "name": "成果台",
        "name_en": "PilotV Artifacts",
        "name_zh": "成果台",
        "description_zh": "把 agent 做好的 CAD、图纸、图片、文档发到成果台，供人工评审、标注与返工。",
        "description_en": "Publish CAD, drawings, images and docs produced by agents to a review board for human annotation and rework.",
        "examples_zh": [
          "把这个 STEP 模型发到成果台，等评审意见",
          "看看我刚才那个图纸的评审反馈",
          "把这份 HTML 报告发上去，然后等返工通知"
        ],
        "examples_en": [
          "Publish this STEP model to the artifacts board and wait for review",
          "Show me the review feedback on my latest drawing",
          "Publish this HTML report and wait for rework"
        ]
      },
      "policy": { "minWorkbuddyVersion": "5.0.0", "visible_in": ["internal", "iOA", "cloudhosted", "selfhosted"] },
      "schemaVersion": "1.0.0"
    }
  },
  "keywords": ["mcp", "skills", "cad", "review"],
  "name": "pilotv-artifacts",
  "version": "0.1.0"
}
```

**两种 MCP 形态的取舍**：

| 形态 | mcp.json | 适合 | 问题 |
|---|---|---|---|
| **stdio**（推荐首发） | `{"type":"stdio","command":"node","args":["${PLUGIN_ROOT}/server/artifacts-mcp.mjs"]}` | 单机自用，用户本地跑 PilotV | 用户仍需自己装 PilotV 运行时 |
| **streamable-http** | `{"type":"streamable-http","url":"https://pilotv.example.com/api/artifacts-mcp"}` | 团队共享成果台 | 需要公网可达 + 鉴权（schema 的 streamable-http 支持 `headers`） |

**必须解决的 4 件事**：

1. **SDK 依赖自包含** —— 二选一：
   - (a) 把 `@modelcontextprotocol/sdk` 作为真实依赖打包
   - (b) 参考 `cli/secrets-mcp.mjs:10-13` 手写 stdio 协议壳（**已验证可行**）
2. **鉴权** —— streamable-http 形态下必须走 `headers` 传令牌。**照抄网关的安全模型**（`service/pilotv_gateway.mjs` 的 `buildAllowlist` + `stripCallerAuth` 思路，`research:244` 要求 token 绝不下发浏览器）
3. **连接器自带的 SKILL.md** —— `description` 写触发词原话；正文讲清 7 个工具的取舍（`publish_artifact` 的 `deliverable:"aux"` 语义尤其要说，否则模型会漏收成果 —— 见 `artifacts-mcp.mjs:110-118`）
4. **`ai.workbuddy/assets/icon.svg`** —— 卡片图标

### 阶段 2 —— 做 Skill（知识 + 脚本）

**不要**把 `cli/secrets-skill/SKILL.md` 原样发出去（它依赖 PilotV 私有 MCP 与仓库路径，§5.1）。要发的是**去 PilotV 化**的成果台操作技能：

```
skills/pilotv-artifacts-cli/
├── SKILL.md               # 名称/描述/触发词
├── scripts/
│   └── pilotv-artifacts.mjs   # 独立 CLI（零依赖，node 内置 fetch）
└── references/
    ├── rest-api.md        # 复用 README.md:117-131 的 37 条 REST 清单
    └── artifact-kinds.md
```

**SKILL.md frontmatter 至少**：`name`、`description`、`version`、`display_name`、`display_name_en`、`description_zh`、`description_en`

**写作要求**（照 `skill-creator` 的规范）：
- description 用**第三人称**并含触发场景（`skill-creator:46`）
- 正文用**祈使句/不定式**，不用第二人称（`skill-creator:182`）
- 正文 < 5k 词，细节下沉到 `references/`（`skill-creator:81-89`）
- 若脚本需确定性行为，放 `scripts/`（`skill-creator:52-59`）

**打包**：`python package_skill.py skills/pilotv-artifacts-cli ./dist` → `pilotv-artifacts-cli.zip`（内部为 `pilotv-artifacts-cli/SKILL.md` 一层目录）

**分发**：
- 自用/小范围：技能页「添加技能 > 上传技能」拖 zip（官方文档明确支持）
- 上架：见 §7.3 的信息缺口

### 阶段 3 —— 做应用（最后，且要先解法务）

**先做三个判断**：

1. **AGPL-3.0** —— vendor 的 PilotDeck 前端对外分发必须按 AGPL 处理（`route-c:175`、`research:243`，两份文档都标注"需法务确认"）。**这是阻塞项，不是工程项。**
2. **沙箱无数据库** —— 成果台是 SQLite（`README.md:12`），必须把数据搬到 `workbuddy_cloud_service` 的云数据库，或接受"应用只读、写入仍回本地"。
3. **单端口约束** —— 现有 5186（前端+网关）/ 8799（成果台）/ 8801（MCP）/ 3001（PilotDeck）四端口拓扑要压平成一个。

**若法务放行，推荐落地形态**（不是全量成果台，而是**成果评审单页**）：

```
app/
├── package.json          # "start": "node server.js"
├── server.js             # 单端口，读 PORT，绑 0.0.0.0
├── public/
│   ├── index.html
│   └── artifacts/        # 成果台前端面板（从 upstream-official/ui 抽离）
└── requirements.txt      # 若走 python
```

**工具调用**：
```
workbuddy_sites_deploy({
  action: "deploy",
  directory: "<abs path to app/>",
  language: "node",
  port: 3000,
  startCmd: "npm start",
  appName: "成果台",
  domainPrefix: "pilotv-artifacts",
  userAskedToPublish: true     // 仅当用户最新消息明确要求发布
})
```

**三维预览器的复用**：`README.md:23` 提到 `ArtifactModelViewer.tsx` + `artifactModel3d.ts` 是统一三维展示台（旋转/平移/缩放/全屏/爆炸图/隐藏零件/透明度/行程动画）。**这是 PilotV 最有差异化的前端资产**，若做应用应优先抽这一块，而不是整个 PilotDeck 前端。

**CAD 转换的沙箱问题**：`artifacts_cad.py` 的 STEP/IGES/STL → GLB 转换跑在**隔离 venv 子进程**里（`README.md:22`），依赖本机 CAD 转换器 —— 沙箱里跑不了。应用侧要么预转换（发布时在本地转好再上传），要么接受只支持已缓存 GLB 的成果。

### 阶段 4 —— 修文档不一致

发布前必改（会影响用户预期）：

| 位置 | 问题 |
|---|---|
| `README.md:135-136` | 说 MCP 侧车 4 个工具，实际 7 个（漏 `post_room_message`/`read_room_messages`/`wait_room_message`）；`README.md:70` 提到 `/api/artifacts/rooms` 路由但没提这三个工具 |
| `README.md:14` | 说侧车"313 行"，实测 **383 行** |
| `cli/secrets-skill/SKILL.md:9` | 绑死 `mcp__secrets__*` 工具名前缀，脱离 PilotV 即失效 |
| `cli/secrets-skill/SKILL.md:83-101` | CLI 路径 `node cli/pilotv.mjs secrets ...` 依赖仓库根 |

---

## 7. 风险与信息缺口

### 7.1 已确认的硬约束

| # | 约束 | 来源 |
|---|---|---|
| 1 | `artifacts-mcp.mjs` 的 SDK 依赖不可移植，发布必炸 | `artifacts-mcp.mjs:37-53` |
| 2 | `gateway-keeper` 插件格式与 WorkBuddy 不兼容 | §3.6 |
| 3 | PilotDeck 前端是 AGPL-3.0，对外分发需法务 | `route-c:175`、`research:243` |
| 4 | `workbuddy_sites_deploy` 沙箱无数据库，SQLite 不可靠 | 工具 schema |
| 5 | `--serve` 是本地 RCE 入口，token 绝不下发浏览器 | `research:244` |
| 6 | 插件内 MCP 工具名为 `mcp__plugin_<plugin>_<server>__<tool>`，独立 MCP 为 `mcp__<server>__<tool>` | `mcp-integration:190-200` |
| 7 | `mcp.json` 的 `env` 禁止 `PLUGIN_ROOT`/`PLUGIN_DATA`；`cwd` 必须插件内相对路径 | mcp schema |

### 7.2 已验证的坑（改造时别踩）

1. `registerTool` + 裸 JSON Schema → 抛 "inputSchema must be a Zod schema"，走低阶 API（`artifacts-mcp.mjs:9-11`）
2. 复用同一 protocol 实例 → "Already connected to a transport"，必须 stateless（`:12-13`）
3. zod 不是顶层依赖 → 低阶 API 绕开（`:14`）
4. `listTools` 返回 `toolName`/`wireName` 而非 `name`（`:15`）
5. `cbc --serve` 的 `runs` SSE 不重放，错过就没了（`route-c:49-53`）
6. `--base-path` 对 API 无效，网关侧必须剥前缀（`route-c:55-58`）
7. 鉴权可能在 initialize / session/new / session/prompt 三处任一触发（`research:102-110`）

### 7.3 信息缺口 —— 官方文档未覆盖"上架官方市场"

**已抓取的三个官方页面均未写明**：
- 提交到官方技能市场的入口与流程
- 提交到官方连接器市场的流程
- 审核标准、材料清单、审核时长、驳回原因

已知的间接线索：
- 市场里的 skillId 形如 `skill_2115327388651663360`（`freecad-cad/_skillhub_meta.json:6`），是服务端生成
- 官方市场是 zip 分发（`known_marketplaces.json` 里 `source.source = "zip"` + CDN url），第三方市场可**直接填地址**添加（`Plugins` 文档"四、添加插件市场"）
- `pay_mode` 字段存在（`_skillhub_meta.json:7`），说明官方市场支持付费/免费模式区分

**因此最务实的路径是**：
1. **先做「私有市场」** —— 自建一个 zip（含 `.codebuddy-plugin/marketplace.json`），用 `Plugins` 文档的「+ → 输入市场地址」安装。**这条路完全有据可依，且立刻可用**
2. **官方上架需联系官方** —— 走内部渠道询问提交入口与审核标准；在拿到答复前，不要按猜测设计流程

### 7.3.1 私有市场的完整目录结构（实测基准）

以本机最小的 `experts` 市场为模板（`C:/Users/music/.workbuddy/plugins/marketplaces/experts/`）：

```
<market-name>/
├── .codebuddy-plugin/
│   └── marketplace.json          # 市场清单（必需）
└── plugins/
    └── pilotv-artifacts/
        ├── .codebuddy-plugin/
        │   └── plugin.json        # 插件清单（必需）
        ├── README.md              # 必需（每个专家插件都有）
        ├── .downloaded_at         # 安装时由客户端写入，源码里不需要
        ├── mcp.json               # MCP 配置
        ├── ai.workbuddy/assets/icon.svg
        ├── skills/
        │   └── pilotv-artifacts/SKILL.md
        └── server/
            └── artifacts-mcp.mjs
```

**marketplace.json**（照 `experts/.codebuddy-plugin/marketplace.json` 的实测最小形态）：

```json
{
  "name": "pilotv-market",
  "description": "PilotV 成果台私有插件市场",
  "owner": { "name": "PilotV", "email": "<你的邮箱>" },
  "plugins": [
    {
      "name": "pilotv-artifacts",
      "source": "./plugins/pilotv-artifacts",
      "description": "把 agent 做好的成果发到成果台，供人工评审、标注与返工。",
      "version": "0.1.0",
      "author": { "name": "PilotV" },
      "license": "MIT",
      "keywords": ["mcp", "cad", "review"]
    }
  ]
}
```

**打包与安装**：
- 打包成 zip（zip 根目录即市场根，内含 `.codebuddy-plugin/marketplace.json`）
- 客户端：插件页 → **+** → 输入 zip 的可访问 URL（或本地目录路径）→ 确认后浏览安装
- 本机市场注册表 `known_marketplaces.json` 显示支持 `type: "zip"`（带 `source.path` + `source.url`）与 `type: "directory"`（`source.path` 为本地目录）两种来源
- `experts` 市场实测就是 `type: "directory"`，`source.path` 指向本地目录 —— **本地目录方式最快，适合自测**

**市场安装后的落盘位置**（实测 `known_marketplaces.json` + `installed_plugins.json`）：
- 市场解压到 `~/.workbuddy/plugins/marketplaces/<market-name>/`
- 插件实体装到 `~/.workbuddy/plugins/cache/<market-name>/<plugin-name>/<version>-<hash>/`
- `installed_plugins.json` 记 `{version, plugins: {"<plugin>@<market>": [{scope, installPath, version, installedAt, lastUpdated, dependencies?}]}}`

**注意 `dependencies` 字段**：实测 `welcomemode-design@workbuddy-builtin` 声明了 `dependencies: ["miora", "ardot"]` —— 若你的连接器依赖另一个插件，要在此声明。

### 7.3.2 私有市场与官方市场的差距

| 项 | 私有市场（可自建） | 官方市场 |
|---|---|---|
| 提交入口 | **自己写 marketplace.json + zip，填地址即可** | **文档未写明**（§7.3） |
| 审核 | 无 | 未知，但官方文档对 Skill/Connector 的**安全提示**（"非官方 Skill 可能存在恶意提示词注入、越权访问、后门程序"）暗示有安全审查 |
| 隐私条款 | 不涉及 | 官方文档明说："**新增连接器后，相关隐私协议条款将同步更新**"（Connector 文档）→ 上架需配合隐私条款申报 |
| 付费 | 无 | `_skillhub_meta.json` 有 `pay_mode` 字段 |
| 可见范围 | 本地/自建 URL | `policy.visible_in` 控制（internal/iOA/cloudhosted/selfhosted） |

### 7.4 时间与顺序建议

| 顺序 | 动作 | 阻塞 |
|---|---|---|
| 1 | 阶段 0（C0 本地闭环验证） | 无 |
| 2 | 阶段 1（Connector）+ 私有市场自测 | SDK 依赖改造 |
| 3 | 阶段 2（Skill 打包 + 上传自用） | 去 PilotV 化 |
| 4 | 阶段 4（修文档不一致） | 无，可并行 |
| 5 | 官方上架 | 需官方答复（§7.3） |
| 6 | 阶段 3（应用） | AGPL 法务 + 云数据库 |

---

## 8. 来源索引

**本机文件**
- `C:/Users/music/.workbuddy/skills/{blender-operation,delivery-no-pseudoblock,freecad-cad,freecad-expert,ima-skills,image-to-blender-3d,threejs-3d-scene}/SKILL.md`
- `C:/Users/music/.workbuddy/skills/freecad-cad/_skillhub_meta.json`
- `C:/Users/music/.workbuddy/plugins/cache/workbuddy-builtin/skill-skill-creator/5.11.3-.../{SKILL.md,scripts/quick_validate.py,scripts/package_skill.py,scripts/init_skill.py}`
- `C:/Users/music/.workbuddy/plugins/cache/workbuddy-builtin/skill-expert-manager/5.11.3-.../references/plugin-json-spec.md`
- `C:/Users/music/.workbuddy/plugins/cache/workbuddy-builtin/skill-sites/5.11.3-.../SKILL.md`
- `C:/Users/music/.workbuddy/plugins/marketplaces/codebuddy-plugins-official/.codebuddy-plugin/marketplace.json`
- `C:/Users/music/.workbuddy/plugins/marketplaces/codebuddy-plugins-official/plugins/plugin-dev/skills/{plugin-structure,mcp-integration,command-development}/SKILL.md`
- `C:/Users/music/.workbuddy/plugins/marketplaces/codebuddy-plugins-official/plugins/{github,hot-skills,plugin-dev}/`
- `C:/Users/music/.workbuddy/plugins/marketplaces/workbuddy-connector-plugins-official/{.codebuddy-plugin/marketplace.json,connectors/*/}`
- `C:/Users/music/.workbuddy/plugins/{known_marketplaces.json,configured-plugins.json,installed_plugins.json}`
- `C:/Users/music/projects/pilotv/{README.md,artifacts-mcp.mjs,cli/secrets-skill/SKILL.md,cli/secrets-mcp.mjs,plugins-src/gateway-keeper/*,service/pilotv_gateway.mjs,docs/*.md}`

**在线**
- https://www.workbuddy.cn/docs/workbuddy/Overview
- https://www.workbuddy.cn/docs/workbuddy/Plugins
- https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Skills-Market
- https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Connector
- https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/App-Publishing/Web-App
- https://agent-plugins.org/schemas/1.0.0/plugin.schema.json
- https://agent-plugins.org/schemas/1.0.0/mcp.schema.json

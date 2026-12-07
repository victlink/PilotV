# PilotV 成果台（WorkBuddy 连接器）

把做好的交付物登记成**可评审的成果**：人在网页上框选批注，改完发新版本自动继承意见。

面向三维模型、CAD 图纸、图片、视频、网页和文本文档 —— 装完即用，不依赖任何本地服务。

---

## 它解决什么问题

Agent 做完东西，通常只在对话里贴一个路径。人要评审时：
- 打不开、没上下文、意见散在聊天记录里；
- 改完之后，之前的意见没人翻；
- 同一份东西的多个版本混在一起，分不清哪个是哪个。

成果台把这三件事收拢：登记 → 评审 → 带意见返工 → 闭环。

## 目录结构

```text
pilotv-artifacts/
├── .codebuddy-plugin/
│   ├── plugin.json          # 连接器清单（Agent Plugins 1.0.0）
│   └── marketplace.json     # 市场索引
├── mcp.json                 # MCP 服务配置（stdio）
├── ai.workbuddy/assets/
│   └── icon.svg             # 图标
├── skills/pilotv-artifacts/
│   └── SKILL.md             # 模型读的操作手册
└── server/
    ├── mcp-stdio.mjs        # MCP 侧车（手写 JSON-RPC，零依赖）
    ├── http.mjs             # 内置成果台（REST + Web UI）
    └── store.mjs            # 存储层（node:sqlite）
```

## 技术选择

**为什么零依赖手写 MCP 协议。**
官方市场里 567 个连接器都走 npm/pypi 单包分发。引入 `@modelcontextprotocol/sdk`
意味着用户要装一棵依赖树，或者把 SDK 打包进 zip。手写 stdio 的 JSON-RPC 壳约 80 行，
帧格式就是「一行一个 JSON」，没有坑。`cli/secrets-mcp.mjs` 里已有同样的先例。

**为什么自带后端而不是连 127.0.0.1:8799。**
如果 `mcp.json` 指向一个用户机器上并不存在的服务，连接器装上就是死的。
所以侧车自己起一个内置后端（`server/http.mjs`），数据落在 `PLUGIN_DATA`。
本机若已有 Python 版成果台在跑，内置后端会自动顺延端口，互不干扰。

**为什么用 `node:sqlite`。**
Node 22 内置，不需要编译原生模块，也不需要用户装 Python 环境。
存储语义与仓库里的 `artifacts_store.py` 对齐（同一套状态机、字段名、流转规则），
成果在两边来回搬不会出现「一边能读一边读不了」。

**为什么文件要复制进插件数据目录。**
只记一个外部路径的话，源文件一被移动或清理，成果就变成打不开的空壳 ——
这正是「成果台里只显示一部分」最常见的成因。

## 环境变量

| 变量 | 作用 | 默认 |
|---|---|---|
| `ARTIFACTS_API` | 连到已有的成果台（显式设置才复用） | 不复用，起内置 |
| `PILOTV_ARTIFACTS_PORT` | 内置后端端口 | `8799`（占用则顺延） |
| `PILOTV_ARTIFACTS_DATA` | 内置后端数据目录 | `${PLUGIN_DATA}/data` |

## 本地验证

```bash
# 协议层
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | node server/mcp-stdio.mjs

# 端到端
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"publish_artifact","arguments":{"kind":"doc","title":"测试","path":"/abs/path/file.md"}}}' \
  | node server/mcp-stdio.mjs
```

## 安装

**私有市场（zip 分发）**

1. 打包：`zip -r pilotv-artifacts.zip pilotv-artifacts/`
2. 上传到任意可访问的 HTTPS 地址
3. 在 WorkBuddy「插件」页 →「+」→ 输入市场地址 → 添加 → 找到 `pilotv-artifacts` → 连接

**本地调试**

把目录放进 `~/.workbuddy/plugins/cache/` 下对应位置，或在连接器管理页手动添加。

## 工具清单

| 工具 | 用途 |
|---|---|
| `publish_artifact` | 登记交付物，返回 id 与评审地址 |
| `list_artifacts` | 列成果，按类型/状态/项目/关键词过滤 |
| `get_artifact` | 成果详情：状态、文件、可显示性、标注 |
| `get_artifact_text` | 读文本类成果的正文 |
| `get_artifact_feedback` | 取评审批注 |
| `wait_artifact_rework` | 阻塞等返工派发 |
| `compare_artifact_versions` | 比两版本：意见解决情况 |
| `annotate_artifact` | 补一条批注 |

## 许可

连接器代码可自由使用。**若要打包仓库里的 Python 版成果台源码进发行物，需注意其
AGPL-3.0 许可**（`pilotdeck-mobile/upstream-official` 为上游 vendor）。
本连接器不包含任何 Python 代码，规避了该边界。

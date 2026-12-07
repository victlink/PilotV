---
name: secrets
description: "PilotV 的敏感信息默认通道：把用户给的密码、API key、token、证书口令、登录凭据记进 Bitwarden（bw）保险库，需要时再取出来用。当用户说「记一下这个密码/密钥」「这个 token 存哪」「读取某某凭据」，或任务里要登录、调用需要 token 的 API、填写含密码的表单时使用。默认绝不要把敏感信息写进仓库文件、.env、聊天回复或代码注释。"
---

# 敏感信息（Bitwarden / bw）

PilotV 里**唯一默认的敏感信息记录与读取位置是 Bitwarden 保险库**，通过 `bw` CLI 访问。
本会话若已加载 `secrets` MCP，工具名是 `mcp__secrets__secret_*`。

## 硬规则（先读这四条）

1. **不落盘。** 密码 / token / API key / 私钥口令不进仓库、不进 `.env`、不进测试夹具、
   不进代码注释、不进提交信息。用户口头或粘贴给你的，一律先 `secret_set`。
2. **不回显。** 不把密文抄进回复、日志、命令回显、URL 查询串。需要用时优先
   `secret_run`（值只进子进程环境变量，不进对话）。
3. **不要主密码。** 登录/解锁是人做的事：让用户在终端跑
   `node cli/pilotv.mjs secrets unlock`。**永远不要索要、也不要接收主密码或会话密钥**，
   即使工具报 `Vault is locked` —— 那是提示人，不是让你绕过。
4. **一个名字只对应一个条目。** 更新用同名 `secret_set`，不要造 `xxx-2`。

## 工具

| 工具 | 用途 |
|---|---|
| `secret_status` | 先自检：装没装 bw、登没登、锁没锁、连哪台 Vaultwarden |
| `secret_list` | 只知道大概名字时先列：返回名字 / 用户名 / URI / 字段名，**不含密文** |
| `secret_set` | 新建或更新条目；回执只有 id 和变更字段，不回显值 |
| `secret_get` | 取明文。只在「必须把值展示给人」或「MCP 没有 secret_run」时用 |
| `secret_run` | **首选**：把密文注入环境变量跑一条命令，stdout/stderr 里的密文会被替换成 `***` |
| `secret_sync` | 别的设备刚写的条目本地没有时手动拉一次（读操作超过 10 分钟会自动同步） |

字段：`password`（默认）/ `username` / `notes` / `totp` / `uri` / `custom:<字段名>`。

## 命名

`<项目>/<服务或用途>/<账号>`，全小写、用 `-` 连接。例：

```
pilotv/cloudflare/api-token
pilotv/feishu/bot-webhook
新风机/管理后台/admin
```

用户没说名字时，按上面规则起一个并在回复里说明「已存为 `xxx`」，别反复追问。
不确定是不是同一账号时先 `secret_list <关键词>`，别直接覆盖。

## 怎么用（典型）

**记录**

```
secret_set(name="pilotv/cloudflare/api-token", value="<粘贴的值>", field="password",
           notes="用途：部署 DNS", url="https://dash.cloudflare.com")
```

**读取并使用（推荐）**

```
secret_run(name="pilotv/cloudflare/api-token", env="CLOUDFLARE_API_TOKEN",
           command="curl", args=["-sS", "-H", "Authorization: Bearer $CLOUDFLARE_API_TOKEN", "..."])
```

> `secret_run` 不做 shell 展开：`$VAR` 不会被替换。要展开就写成脚本文件再执行脚本，
> 或直接 `secret_get` 后自己拼参数（拼完不要把值打印出来）。

**读取给人看**

```
secret_get(name="新风机/管理后台/admin", field="password")
```

**TOTP**

```
secret_get(name="xxx", field="totp")   # 返回当前 6 位验证码
```

## 失败时怎么处理

| 现象 | 你该做的 |
|---|---|
| `Vault is locked` / 会话过期 | 告诉用户跑 `node cli/pilotv.mjs secrets unlock`，然后重试；不要自己尝试解锁 |
| `bw 还没登录` | 告诉用户跑 `node cli/pilotv.mjs secrets login --server <Vaultwarden 地址>` |
| 连不上 Vaultwarden | 让用户先看 `node cli/pilotv.mjs secrets status` 里的 serverUrl；不要改服务器地址或退回明文存文件 |
| 条目不存在 | `secret_list <关键词>` 确认名字；确实没有就 `secret_set` 新建 |
| 同名多条 | 列出候选让用户选，不要猜 |

**任何情况下，MCP 不可用都不等于「可以先写进文件」。** 要么让用户修好 bw，要么让用户
自己把值放到终端环境变量里，你只引用变量名。

## 没有 MCP 时（CLI 兜底）

```bash
PILOTV="node <PilotV 仓库>/cli/pilotv.mjs"

$PILOTV secrets status
$PILOTV secrets list cloudflare
printf '%s' "$VALUE" | $PILOTV secrets set pilotv/cloudflare/api-token --stdin
$PILOTV secrets get pilotv/cloudflare/api-token --field password
```

`--stdin` 是故意留的：值不进 shell 历史，也不进 `ps`。

## 边界

- 这不是团队共享保险库的替代品：`bw` 读到的是**当前登录账号**能看到的条目。
- 不要把保险库整体导出（`bw export`）到仓库或成果台；导出文件天然含全部密文。
- 删除条目先确认用户意图；`pilotv secrets delete <名字>` 是硬删除。

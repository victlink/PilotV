# PilotV 语音聊天室 — 现状诊断 + 增量架构设计 + 有序任务分解（2026-12-08）

- 架构师：高见远（Gao）
- 输入：`docs/voice-room-prd-20261208.md`、`docs/room-plan.md`、用户原始需求、仓库 `C:\Users\music\projects\pilotv` 实测
- 性质：**增量设计**。不新增技术栈；所有约定以"工程师能一次写完"为粒度给出。
- 交付边界：本文是设计与任务分解；**不修改任何源码**。

---

## 0. 结论先行（给工程师的 5 句话）

1. 用户看不到入口的直接原因不是功能没写，而是**入口被放在折叠的"探索"区、且 MainArea 没有在"对话/文件/成果/窗口"那一排渲染页签**；后端和静态房间页其实都已存在。
2. **用户当前实际看到的服务来自 `C:\Users\music\AppData\Local\PilotV\repo`（运行副本），不是 `C:\Users\music\projects\pilotv`（开发树）**。只改开发树不生效，必须按第 7 节做双树同步 + 构建 + 重启。
3. `/rooms` 现在返回的是 SPA 的 `index.html`（不是房间页），因为 5186 网关把 `/rooms` 判给静态资源；要新增正确的路由链（5186 → 8799）。
4. `room_members.model/tts_engine/tts_voice` 只是**存下来了**；编排器投递时没用 `model`，TTS 也没在"总结回写"这一刻按成员配置合成。这是本期要补的核心闭环。
5. `post_room_message` 的 MCP 工具**没有 `member_id` 参数**，agent 回写时无法稳定识别身份 → 必须在存储层做"作者名 → member_id"兜底解析，并给 MCP 工具加可选 `member_id`。

---

## 1. 现状诊断

### 1.1 加载链路查证结论（关键前提，已实测）

查证时间：2026-12-08 08:0x（本机时间）。证据与结论如下。

| 组件 | 端口 | 当前进程/来源 | 证据 | 改完什么才生效 |
| --- | --- | --- | --- | --- |
| 前端 + 反代 | **5186**（HTTPS，用户入口） | PID 14604 `node service/pilotv_gateway.mjs`；配置来自运行副本的 `service/stack-watch.ps1`，`PILOTV_DIST=<运行副本>\pilotdeck-mobile\upstream-official\ui\dist` | `curl -sk https://127.0.0.1:5186/` 返回 19015B；HTTP 明文探测 000；计划任务 `PilotV-StackWatch` 的动作指向 `C:\Users\music\AppData\Local\PilotV\repo\service\stack-watch.ps1` | 静态 dist 按请求读盘，构建+同步后**强刷浏览器**即可；无需重启 5186（除非改了 `pilotv_gateway.mjs`） |
| Web/API | **3001** | PID 41540 `node --import tsx server/index.js`，cwd = `<运行副本>\pilotdeck-mobile\upstream-official\ui` | 运行副本 `.run/web.log.1` 栈帧全部是 `C:\Users\music\AppData\Local\PilotV\repo\...\node_modules\.pnpm\...` | 改 `ui/server/**` 后必须**重启 3001** |
| Agent 网关 | **18789** | PID 26864，父进程 39144 = `C:\Users\music\AppData\Local\PilotV\repo\.run\agent-supervisor.mjs` | supervisor 第 45/226 行：`UPSTREAM=<ROOT>\pilotdeck-mobile\upstream-official`，`cwd: UPSTREAM` → 运行副本；PID 26864 的 PPID 就是 39144 | 改网关 TS（`src/gateway/**`）后需让 18789 重启（supervisor 会拉起）；本期不改网关 TS |
| 成果台 API（含房间编排器） | **8799** | `python service/serve_artifacts.py`，cwd = `<运行副本>` | `curl /artifacts/rooms`、`/api/artifacts/voice/engines` 均 200 且来自运行副本 `static/` | 改 `artifacts_store.py / artifacts_console.py / room_orchestrator.py / voice_tts.py` 后必须**重启 8799** |
| MCP 侧车 | 8801 | `artifacts-mcp.mjs` | stack-watch 第 5 项 | 改 `artifacts-mcp.mjs` 后重启 8801 |

补充实测：

- 两份代码树**不是 junction/symlink**，是各自独立的真实目录（PowerShell 查 `Attributes=Directory`、`LinkType` 为空）。
- 开发树与运行副本的 `dist/index.html`、271 个 dist 文件**当前逐字节相同**（sha256 全等），因此不能用 HTTP 探针区分；区分靠进程父链、日志栈帧、计划任务动作。
- 历史记忆里"3001 伺服 projects 的 dist"（2026-11-17）与"网关直跑开发树"两条记录**已被 2026-12-07 引入的 `service/stack-watch.ps1` + 计划任务推翻**：当前五组件统一从运行副本起。
- 路由探测：

  | 路径 | 5186(https) | 3001 | 8799 | 说明 |
  | --- | --- | --- | --- | --- |
  | `/rooms` | 200 / 19015B | 200 / 18559B | **404** | 当前是 SPA 回退，**不是房间页** |
  | `/artifacts/rooms` | 200 / 4806B | 200 / 4806B | 200 / 4806B | 真正的房间页，sha256 与 `static/rooms.html` 一致 |
  | `/artifacts-static/rooms.js` | 200 | 200 | 200 | 静态页资源 |
  | `/api/artifacts/voice/engines` | 200 | 200 | 200 | TTS 引擎发现 |

- 运行副本里 `ui/src/**` **已经有**与主理人描述一致的 5 处未提交改动（`voice-room` 出现在 `MainArea.tsx:414`、`Sidebar.tsx:245`、`types/app.ts:9`、两份 sidebar.json:46），且后端 6 个关键文件与开发树 sha256 全等。**因此工程师必须同时改两棵树，并且绝不 `git pull/reset`（运行副本有 60+ 本地改动）**。

### 1.2 入口不可见的根因链

```
.workbuddy 未提交改动把 'voice-room' 加入 EXPLORE_ENTRIES（Sidebar.tsx:245）
  → exploreExpanded 默认 false（Sidebar.tsx:374）
  → 顶层 primary-actions <nav> 是空的（Sidebar.tsx:1325-1332 只有注释）
  → 侧栏默认完全看不到语音室
MainArea.tsx 只在 activeTab==='voice-room' 时返回 iframe（第 414 行）
  → 但 355-372 行的 pd-page-drawer-panel 只渲染「对话/文件/成果/窗口」四个按钮
  → 没有任何 UI 能触发 setActiveTab('voice-room')（EXPLORE_ENTRIES 在折叠区里也需展开才能点）
  → 即便点开，iframe src='/artifacts/rooms' 也不是规范路径 /rooms
```
结论：**不是"功能丢了"，是"入口没接上"**。P0 只需把这两处接上并保留既有未提交改动。

### 1.3 后端已有能力清单

| 能力 | 文件 / 位置 | 状态 |
| --- | --- | --- |
| 房间/成员/消息/投递四张表 + SQLite WAL + 审计 + EventBus | `artifacts_store.py:306-423,1141-1625` | 已有 |
| `respond_policy`：mentions/everyone/member/rollcall/off；off 急停留痕 | `room_orchestrator.py:524-654` | 已有 |
| rollcall 点名：host @ 谁投谁；未点名记 `listening` 不投 | `room_orchestrator.py:561-598,644-654` | 已有 |
| gateway 连接退避重连；离线消息记 failed 不重放 | `room_orchestrator.py:467-507` | 已有 |
| active_turn_snapshot 判忙 → steer；空闲 → submit + final 记账 | `room_orchestrator.py:656-732` | 已有 |
| 幂等键 `(room, seq, member)`、消息幂等键、内容指纹去重 | `artifacts_store.py:1383-1440,1548-1577` | 已有 |
| 房间终身投递预算 20 次 | `room_orchestrator.py:62,637-642` | 已有 |
| SSE 房间过滤 + Last-Event-ID 重放 | `artifacts_console.py:2849-2885` | 已有 |
| 成员 `model / tts_engine / tts_voice` 列与表单持久化 | `artifacts_store.py:326-328,1215-1272`；`static/rooms.js:442-460` | 已有（**但未生效**） |
| TTS 三引擎（windows-sapi / edge-tts / qwen3-remote）+ 站内音频 URL | `voice_tts.py`；`artifacts_console.py:3073-3120,3123-3145` | 已有 |
| `/api/artifacts/voice/engines` 动态引擎/音色发现 | `artifacts_console.py:2949` | 已有 |
| 静态房间页：建房、成员表单、转录、SSE、录音 ASR、音频自动播放 | `static/rooms.{html,js,css}` | 已有 |
| `/artifacts/rooms` 与 `/artifacts-static/*` 路由 | `artifacts_console.py:3583-3584`；`service/pilotv_gateway.mjs:165-168`；`ui/server/services/pilotvArtifactsProxy.js:38-42` | 已有 |
| 规范 `/rooms` 路由 | — | **缺失**（当前 SPA 回退 / 8799 404） |
| 每成员独立模型在投递时生效 | — | **缺失** |
| 总结回写时按成员引擎/音色合成并写回消息行 | — | **缺失** |
| 顺序表、轮次指针、下一位/跳过/超时/一轮边界 | — | **缺失** |
| per-agent 增量游标 `last_input_seq` + 明文裁窗 | — | **缺失** |
| 状态（listening/waiting/speaking/done/skipped）前端渲染 | — | **缺失** |
| MCP `post_room_message` 带 `member_id` | `artifacts-mcp.mjs:190-206` | **缺失**（阻塞身份识别） |

---

## 2. 实现方案与框架选型

**不新增技术栈、不新增依赖包。**

- 前端：沿用 Vite + React + MUI + Tailwind；P0 用 `<iframe src="/rooms">` 复用已验收静态页，避免原生化回归。
- 后端：沿用 Python 3 + aiohttp + SQLite（`artifacts_store.py`）、`room_orchestrator.py` 的 asyncio 订阅模型、`voice_tts.py` 引擎注册制。
- 网关：沿用 `service/pilotv_gateway.mjs` 的 `classifyPath` 路由分类，只加一条 `/rooms` → `artifacts`。
- 架构模式：仍为"存储层（明文 append-only + 游标）→ 编排器（裁窗/路由/记账，不总结不盖章）→ 成员会话（自己总结并回写）→ 存储层（TTS 合成 + URL 回填）→ SSE → 静态页"。
- 失败语义统一 **fail-loud**：不可用引擎、忙会话 + 绑定模型、配置缺失都在 `room_deliveries.reason` / API 响应里写明，不静默降级、不悄悄换模型。

### 2.1 关键设计决策（已按主理人裁决执行）

| 决策 | 取值 |
| --- | --- |
| 入口承载 | P0 iframe → `/rooms`；`/artifacts/rooms` 仅兼容别名。页签在 `pd-page-drawer-panel` 内并列，Sidebar 顶层 `primary-actions` 内常驻 |
| ASR | 保持房间/全局级，不做 per-agent |
| 顺序表位置 | room 表字段 `speak_order_json` + `speak_cursor`（**不给 room_members 加 position 列**） |
| 总结消息 | 复用 `kind='text'` + `audio_path/audio_engine/audio_voice`，**不新增 kind=summary** |
| 超时 | 默认 60s，常量 `PILOTV_ROOM_SPEAK_TIMEOUT_SEC`；一轮内同成员只发言一次，显式再次点名除外 |
| 多端 | 单机验收，不上 NAS 中心服务 |
| 未提交改动 | 原样保留；在其基础上把入口移到顶层、iframe src 改 `/rooms` |

---

## 3. 完整文件列表（相对 `C:\Users\music\projects\pilotv`）

> 标注 **【双树】** 的文件必须同步到 `%LOCALAPPDATA%\PilotV\repo\` 下同名相对路径。运行副本有 60+ 本地改动，**只覆盖清单内文件，禁止 pull/reset/clean**。

### 3.1 前端（UI 源码 + 静态页 + 路由）

| 文件 | 动作 | 说明 |
| --- | --- | --- |
| `pilotdeck-mobile/upstream-official/ui/src/types/app.ts` 【双树】 | 保留 | `AppTab` 已含 `voice-room`，不改 |
| `pilotdeck-mobile/upstream-official/ui/src/components/app-shell/Sidebar.tsx` 【双树】 | 改 | 把 `voice-room` 从 `EXPLORE_ENTRIES` 移到顶层 `primary-actions` |
| `pilotdeck-mobile/upstream-official/ui/src/components/app-shell/MainArea.tsx` 【双树】 | 改 | 页签栏加「语音室」按钮；iframe `src` 改 `/rooms` |
| `pilotdeck-mobile/upstream-official/ui/src/i18n/locales/zh-CN/sidebar.json` 【双树】 | 改（可选） | `explore.voiceRoom` 已存在；如顶层另用 key 则补 `quickActions.voiceRoom` |
| `pilotdeck-mobile/upstream-official/ui/src/i18n/locales/en/sidebar.json` 【双树】 | 改（可选） | 同上 |
| `pilotdeck-mobile/upstream-official/ui/server/services/pilotvArtifactsProxy.js` 【双树】 | 改 | `isArtifactsPath()` 增加 `/rooms` |
| `service/pilotv_gateway.mjs` 【双树】 | 改 | `classifyPath()` 增加 `/rooms` → `artifacts` |
| `static/rooms.html` 【双树】 | 改 | 发言顺序表控件、下一位/跳过/重开一轮按钮、成员状态位、模型 datalist |
| `static/rooms.js` 【双树】 | 改 | 状态渲染、顺序表 API、模型/音色联动、`room.speak` SSE |
| `static/rooms.css` 【双树】 | 改 | 状态徽标与顺序表样式 |

### 3.2 后端

| 文件 | 动作 | 说明 |
| --- | --- | --- |
| `artifacts_store.py` 【双树】 | 改 | 新列迁移、顺序/游标原子方法、增量裁窗、作者→member_id 兜底、音频回填 |
| `artifacts_console.py` 【双树】 | 改 | `GET /rooms`、speak REST、总结回写 TTS 钩子 |
| `room_orchestrator.py` 【双树】 | 改 | 顺序/点名、增量窗口、modelOverride、超时、总结回写推进游标 |
| `artifacts-mcp.mjs` 【双树】 | 改 | `post_room_message` 加可选 `member_id` 参数 |
| `voice_tts.py` 【双树】 | 只引用 | 已支持三引擎，不改 |
| `service/stack-watch.ps1` 【双树】 | 只引用 | 已证明五组件从运行副本起，不改 |

### 3.3 测试与工具

| 文件 | 动作 | 说明 |
| --- | --- | --- |
| `scripts/test_voice_room.py` 【双树】 | 改 | 扩 schema/迁移/作者兜底/音频回填用例 |
| `scripts/test_voice_room_speak.py` 【双树】 | 新建 | 顺序、点名、增量窗口、游标推进/失败不推进、超时、modelOverride |
| `service/pilotv_gateway.test.mjs` 【双树】 | 改 | `classifyPath('/rooms') === 'artifacts'` |
| `pilotdeck-mobile/upstream-official/ui/server/services/pilotvArtifactsProxy.test.js` 【双树】 | 改 | `/rooms` 代理命中 |
| `scripts/verify_voice_room_ui.py` 【双树】 | 新建 | 静态页 hook、状态/控件、REST 字段契约 |
| `scripts/verify_voice_room_e2e.py` 【双树】 | 新建 | 5186 端到端：入口 200、/rooms 同一个页面、点名→回写→TTS→游标 |
| `deploy/voice-room-sync-runtime.ps1` 【双树】 | 新建 | 受控同步 + 构建 + 重启 3001/8799/8801，绝不 reset |

---

## 4. 数据结构和接口

### 4.1 数据库变更（`artifacts_store.py`）

**`rooms` 新增列**（全部纳入 `_ROOM_COLUMN_MIGRATIONS`，用 `PRAGMA table_info` 探后再 `ALTER`，迁移幂等）：

| 列名 | 类型 / 默认 | 含义 |
| --- | --- | --- |
| `speak_order_json` | `TEXT NOT NULL DEFAULT '[]'` | 有序 `member_id` 数组（JSON 字符串） |
| `speak_cursor` | `INTEGER NOT NULL DEFAULT 0` | 0-based，指向**下一位**；`== len(speak_order)` 表示一轮走完 |
| `speak_state` | `TEXT NOT NULL DEFAULT 'idle'` | `idle` / `awaiting` / `round_done` |
| `speak_awaiting_member_id` | `TEXT` | 当前正在发言的成员 |
| `speak_awaiting_seq` | `INTEGER` | 触发本次发言的消息 seq（host @ 消息或手动 next 的 activity 消息） |
| `speak_awaiting_consumed_seq` | `INTEGER` | **本次投递指令里实际使用的增量窗口最大 seq**（游标推进值，不能用当前 max seq 代替） |
| `speak_awaiting_since` | `TEXT` | ISO8601 UTC，超时判定起点 |

**`room_members` 新增列**：

| 列名 | 类型 / 默认 | 含义 |
| --- | --- | --- |
| `last_input_seq` | `INTEGER NOT NULL DEFAULT 0` | 该成员上次"成功产出总结"所消费到的 seq 水位 |

**新增/修改的 Store 方法**（签名固定，工程师照此实现）：

```python
# create_room() 的 INSERT 增加 speak_* 的默认值列（或完全依赖 DEFAULT，二选一，保持一致性）
# update_room() 支持 payload["speak_order"]: list[str]
#   - 逐个校验 member_id 属于该房间、非 human、无重复；否则 ValueError
#   - 写入 speak_order_json；同时 speak_cursor=0, speak_state='idle', 清空 awaiting 三列
#   - 不清零任何成员的 last_input_seq
def _row_to_room(row) -> dict:
    # 增加键：speak_order(list), speak_cursor(int), speak_state(str),
    #        speak_awaiting_member_id(str), speak_awaiting_seq(int),
    #        speak_awaiting_consumed_seq(int), speak_awaiting_since(str)

def _row_to_member(row) -> dict:
    # 增加键：last_input_seq(int)，老行读不到按 0

def set_speak_order(self, room_id: str, member_ids: list[str]) -> dict
def begin_speak_turn(self, room_id: str, member_id: str,
                     trigger_seq: int, consumed_seq: int) -> bool
    # 仅当 speak_state != 'awaiting' 时原子写入 awaiting 五列并返回 True；
    # 否则返回 False（并发点名 fail closed）
def finish_speak_turn(self, room_id: str, member_id: str) -> bool
    # 仅当 awaiting 且 member_id 匹配：
    #   UPDATE room_members SET last_input_seq=MAX(last_input_seq, awaiting_consumed_seq)
    #   speak_cursor += 1；cursor>=len(order) → 'round_done' else 'idle'；清 awaiting
    #   publish("room.speak", {...})；返回 True
def skip_speak_turn(self, room_id: str, member_id: str, reason: str) -> bool
    # 同 advance 但不改 last_input_seq；publish room.speak；返回 True
def reset_speak_round(self, room_id: str) -> dict
    # cursor=0, state='idle', 清 awaiting；不动 last_input_seq
def get_member_input_seq(self, room_id: str, member_id: str) -> int
def set_member_input_seq(self, room_id: str, member_id: str, seq: int) -> None
    # 单调：SET last_input_seq=MAX(last_input_seq, ?)
def incremental_messages(self, room_id: str, after_seq: int,
                         limit: int = 200) -> list[dict]
    # SELECT * FROM room_messages
    # WHERE room_id=? AND seq>? AND kind IN ('text','voice') AND state='visible'
    # ORDER BY seq ASC LIMIT ?
def update_room_message_audio(self, room_id: str, seq: int,
                              audio_path: str, engine: str, voice: str) -> None
def find_member_by_name(self, room_id: str, name: str):   # 现有 find_member 的别名，可直接复用
```

**`post_room_message()` 的身份兜底**（必须做，否则 agent 回写无法归因）：

```python
# 在现有 member_id / author 解析之后、指纹去重之前插入：
if not member_id and author and (p.get("role") or "bot") == "bot" \
        and (p.get("source") or "agent") == "agent":
    _m = self.find_member(room_id, author)     # 按 display_name 精确匹配
    if _m and _m.get("role") != "human":
        member_id = _m["member_id"]
```

> 这样即使 agent 只传 `author`，也能拿到 member_id；指纹去重与 TTS 归因同时受益。host/human 发言不被自动归因，避免改变既有重复文本行为。

### 4.2 REST 契约变更（`artifacts_console.py`）

沿用现有响应风格（`_json({...})` / `_err(msg, status)`），**不引入 `{code,data,message}` 信封**。

| 方法 | 路径 | 变更 |
| --- | --- | --- |
| GET | `/rooms` | **新增**：返回 `static/rooms.html`，与 `/artifacts/rooms` 字节一致 |
| GET | `/api/artifacts/rooms/{rid}` | 响应不变，但 `room` 与 `members` 内自动多出 4.1 的新字段 |
| PATCH | `/api/artifacts/rooms/{rid}` | 新增 `speak_order?: string[]`；校验失败 400；`respond_policy=off` 时允许改顺序但 `/speak/*` 全部 409 |
| POST | `/api/artifacts/rooms/{rid}/speak/next` | **新增**。body `{actor?: str}`。取编排器 `await orch.speak_next(rid, source='manual')`。`409`：`speak-order-empty` / `speak-busy` / `speak-round-done` / `room-policy-off` / `speak-budget-exhausted`。成功：`{room, delivered: {member_id, display_name, state, reason}}` |
| POST | `/api/artifacts/rooms/{rid}/speak/skip` | **新增**。body `{actor?: str, reason?: str}`；仅 `awaiting` 可跳；成功后游标前移 |
| POST | `/api/artifacts/rooms/{rid}/speak/restart` | **新增**。body `{actor?: str}`；一轮走完后主持人显式"再来一轮"；只重置轮次，**不自动投递** |
| POST | `/api/artifacts/rooms/{rid}/messages` | 响应增加 `tts?: {ok: bool, url?: str, engine?: str, voice?: str, error?: str}`；仅"rollcall 房间 + agent 回写的 text + 能归因到非 human 成员 + created=True"时合成 |

**`speak/next` 的触发消息**：为了复用 `(room, seq, member)` 投递幂等键，**手动推进也要落一条真实 seq**。做法：在 `speak_next(source='manual')` 内先 `store.post_room_message(rid, {author: host_name, role:'user', kind:'activity', text:'主持人推进到下一位：@X', source:'human', idempotency_key:f'room:{rid}:speak-next:{cursor}:{target_mid}', dedupe:False})`，用返回的 `seq` 作为 `speak_awaiting_seq`。`kind='activity'` 被增量裁窗排除，不污染总结输入。host @ 点名则直接用 host 那条 text 消息的 seq，不额外造消息。

**总结回写 TTS 钩子**（放在 `api_room_post_message` 内，`store.post_room_message` 成功之后）：

```python
if created and _is_rollcall_summary(room, msg, payload):
    # _is_rollcall_summary: room.respond_policy=='rollcall'
    #   and msg['kind']=='text' and msg['source']=='agent'
    #   and msg['member_id'] and member.role != 'human'
    try:
        res = await voice_tts.synthesize(
            msg['text'], store.data_dir,
            member.get('tts_engine') or '', member.get('tts_voice') or '')
        url = '/api/artifacts/voice/audio/' + os.path.basename(res['path'])
        store.update_room_message_audio(rid, msg['seq'], url,
                                        member.get('tts_engine') or res.get('engine',''),
                                        member.get('tts_voice')  or res.get('voice',''))
        msg = store.room_messages(rid, after_seq=msg['seq']-1, limit=1)[0]
        tts = {'ok': True, 'url': url,
               'engine': msg.get('audio_engine'), 'voice': msg.get('audio_voice')}
    except Exception as exc:
        tts = {'ok': False, 'error': str(exc)}   # fail-loud：消息仍在，游标照常推进
```

要求：先注册 `_ensure_qwen3_remote_registered()`（与 `api_voice_synthesize` 同一函数）；不指定 engine/voice 时由 `voice_tts.synthesize` 走默认引擎；不可用时不得静默降级成别的成员音色。

### 4.3 路由链（`/rooms` 真正可用）

三处都要改，缺一处就会回到 SPA 回退或 404：

1. `service/pilotv_gateway.mjs` `classifyPath()`（约 159-173 行），在 artifacts 分支加入：
   ```js
   if (pathname === '/rooms' || pathname.startsWith('/rooms/')) return 'artifacts';
   ```
   现有 `forward(...)` 会把未改写路径透传给 `artifactsTarget`（8799），无需额外 rewrite。
2. `artifacts_console.py` 路由注册（约 3583 行）加：
   ```python
   r.add_get("/rooms", lambda request: web.FileResponse(os.path.join(HERE, "static", "rooms.html")))
   ```
   保留 `/artifacts/rooms` 别名。
3. `pilotdeck-mobile/upstream-official/ui/server/services/pilotvArtifactsProxy.js` `isArtifactsPath()`（约 38-42 行）加 `if (pathname === '/rooms') return true;`，保证直连 3001 时也能代理到 8799。

### 4.4 前端静态页状态渲染（`static/rooms.js` / `rooms.html` / `rooms.css`）

`renderMembers()` 基于 `data.room.speak_*` 与 `data.members[].last_input_seq` 计算状态，写入 `<span class="member-status" data-status="...">`：

| 条件（按优先级） | 状态 | 文案 |
| --- | --- | --- |
| `speak_state==='awaiting' && member_id===speak_awaiting_member_id` | `speaking` | 发言中 |
| `respond_policy!=='rollcall'` | `listening` | 监听中 |
| `speak_state==='round_done'` 或 member_id 在 `speak_order` 中且 index < `speak_cursor` | `done` | 本轮已发言 |
| `speak_state==='awaiting'` 且 index > `speak_cursor` | `waiting` | 等待点名 |
| 不在 `speak_order` 中 | `listening` | 监听中（未排入顺序） |
| 最近 delivery 为 `skipped`/`failed` | `skipped` | 已跳过/失败（附 reason） |

`renderMembers()` 同时显示 `last_input_seq`（"已消费至 #N"），让增量边界可观测。

新增控件（`#speak-controls`）：

- `<select id="speak-order-add">`（候选：非 human 成员）+ `#speak-order-add-btn`
- `<ol id="speak-order">`，每项含 `↑ / ↓ / 移除` 按钮；变更即 `PATCH /{rid}` body `{speak_order:[...]}`
- `#speak-next`（文案随 `speak_state`：`round_done` → "再来一轮"→ 调 `/speak/restart` 后再 `/speak/next`）
- `#speak-skip`
- `<datalist id="model-options">`：`GET /api/models?includeAuto=true`，取 `items[]` 中 `available!==false` 的 `item.id`（格式 `provider/model`），绑定到成员表单的 `model` input；保留自由输入

SSE：`connectStream()` 的监听数组加 `'room.speak'`，回调 `select(room)`（会重拉 room + members + 转录 + 渲染状态）。现有 `room.message` / `room.delivery` 保持。

### 4.5 模型生效点（关键缺口）

`room_members.model` 存 `/api/models` 的 `item.id`，格式 **`provider/model`**。

```python
# room_orchestrator.py 新增
def _model_override(member):
    raw = (member.get('model') or '').strip()
    if not raw: return None
    provider, sep, model = raw.partition('/')
    if not sep or not provider or not model:
        return None   # 记录 log；不猜、不静默用默认
    return {'mode': 'model', 'provider': provider, 'model': model}
```

- `submit_turn` 的 `params` 中带 `modelOverride`（`GatewaySubmitTurnInput` 已支持，见 `src/gateway/protocol/types.ts:111`）。
- **`steer_turn` 不支持 modelOverride**（`GatewaySteerTurnInput` 仅 sessionKey/runId/itemId/message）。因此 rollcall 下若目标会话忙且该成员绑定了模型：**不 steer**，记 `skipped` + reason「会话忙，steer 无法切换成员模型；请等空闲后重试」。这是对"独立模型真正生效"的必然取舍，fail-loud。
- 未绑定模型的成员维持现有 steer 行为。

### 4.6 类图（Mermaid）

```mermaid
classDiagram
    class ArtifactStore {
        +str data_dir
        +EventBus bus
        +create_room(payload) dict
        +update_room(rid, payload) dict
        +get_room(rid) dict
        +add_room_member(rid, payload) dict
        +update_room_member(rid, mid, payload) dict
        +find_member(rid, name) dict
        +post_room_message(rid, payload) tuple
        +incremental_messages(rid, after_seq, limit) list
        +room_messages(rid, after_seq, limit, before_seq) list
        +get_member_input_seq(rid, mid) int
        +set_member_input_seq(rid, mid, seq) None
        +begin_speak_turn(rid, mid, trigger_seq, consumed_seq) bool
        +finish_speak_turn(rid, mid) bool
        +skip_speak_turn(rid, mid, reason) bool
        +reset_speak_round(rid) dict
        +update_room_message_audio(rid, seq, path, engine, voice) None
        +record_delivery(rid, seq, mid, state, item_id, reason) None
        +delivery_state(rid, seq, mid) dict
    }
    class RoomOrchestrator {
        +ArtifactStore store
        +GatewayClient gateway
        +ROOM_DELIVERY_BUDGET int
        +ROOM_SPEAK_TIMEOUT_SEC int
        +start() None
        +stop() None
        +speak_next(room_id, source) dict
        +speak_skip(room_id, reason) dict
        +_handle(data) None
        +_targets(room, msg) list
        +_listening_targets(room, msg) list
        +_incremental_window(room, member) tuple
        +_instruction(room, member, msg, window) str
        +_model_override(member) dict
        +_deliver(room, member, msg, trigger_seq) None
        +_run_turn(params, room_id, seq, mid, item_id) None
        +_speak_timeout(room_id, mid) None
    }
    class GatewayClient {
        +str url
        +bool connected
        +connect() None
        +request(method, params, timeout) dict
        +submit_turn(params) dict
    }
    class ArtifactsConsole {
        +api_room_get(req) Response
        +api_room_update(req) Response
        +api_room_post_message(req) Response
        +api_room_speak_next(req) Response
        +api_room_speak_skip(req) Response
        +api_room_speak_restart(req) Response
        +api_room_events(req) StreamResponse
        +api_voice_synthesize(req) Response
        +serve_rooms_page(req) Response
    }
    class VoiceTTS {
        +synthesize(text, data_dir, engine_id, voice) dict
        +list_engines_async() list
    }
    class RoomsStaticUI {
        +renderMembers() None
        +renderMessage(msg) Node
        +renderSpeakOrder() None
        +loadEngines() None
        +loadModels() None
        +connectStream(id) None
        +postSpeak(action) None
    }
    class PilotVGateway {
        +classifyPath(pathname) str
        +forward(req, res, origin, path, token, stripAuth) None
        +loadConfigFromEnv(env) dict
    }
    class ArtifactsMcp {
        +post_room_message(args) Result
        +read_room_messages(args) Result
    }

    ArtifactsConsole --> ArtifactStore : CRUD / 事件
    ArtifactsConsole --> VoiceTTS : 总结回写合成
    ArtifactsConsole --> RoomOrchestrator : speak_next / speak_skip
    RoomOrchestrator --> ArtifactStore : 裁窗 / 游标 / 投递记账
    RoomOrchestrator --> GatewayClient : steer_turn / submit_turn
    GatewayClient --> ArtifactStore : (间接) agent 调 MCP 回写
    ArtifactsMcp --> ArtifactsConsole : POST messages
    RoomsStaticUI --> ArtifactsConsole : REST + SSE
    PilotVGateway --> ArtifactsConsole : /rooms, /artifacts/*, /api/artifacts/*
    PilotVGateway --> RoomsStaticUI : 静态 dist
```

---

## 5. 程序调用流程（时序图）

```mermaid
sequenceDiagram
    autonumber
    actor H as 主持人(人)
    participant UI as 静态房间页 rooms.js
    participant GW as 5186 pilotv_gateway
    participant API as 8799 artifacts_console
    participant ST as artifacts_store
    participant OR as room_orchestrator
    participant GT as 18789 GatewayClient
    participant AG as 成员 M 的会话
    participant MCP as artifacts-mcp
    participant TT as voice_tts

    Note over UI,GW: 入口加载
    H->>UI: 点顶层「语音室」页签 (setActiveTab)
    UI->>GW: iframe GET /rooms
    GW->>GW: classifyPath('/rooms') = artifacts
    GW->>API: GET /rooms
    API-->>UI: rooms.html (= /artifacts/rooms)
    UI->>API: GET /api/artifacts/rooms/{rid}
    API-->>UI: room{speak_order,speak_cursor,speak_state}, members[]{last_input_seq}, deliveries

    Note over H,OR: 主持人点名 / 下一位
    alt @显示名点名
        H->>UI: 发送 "@B 总结增量"
        UI->>API: POST messages {text, author:host, source:human, idempotency_key}
        API->>ST: post_room_message → 新 seq=S
        ST-->>OR: bus room.message
    else 手动「下一位」
        H->>UI: 点击 #speak-next
        UI->>API: POST /speak/next
        API->>OR: speak_next(rid, source=manual)
        OR->>ST: post_room_message(kind=activity, text="推进到下一位 @B", idem=room:rid:speak-next:cursor:mid)
        ST-->>OR: 新 seq=S (activity，不进增量窗口)
    end
    OR->>ST: begin_speak_turn(rid, B, trigger_seq=S, consumed_seq=max_window_seq)
    ST-->>OR: True (state=awaiting)
    ST-->>UI: bus room.speak → SSE
    UI->>UI: 成员状态刷新 (B=speaking，其余=waiting/listening)

    Note over OR,AG: 增量裁窗 + 用成员自己的模型起 turn
    OR->>ST: incremental_messages(rid, B.last_input_seq, 200)
    ST-->>OR: rows(kind∈{text,voice}, seq>游标, 升序)
    OR->>OR: _instruction = 公告 + 署名原文拼接 + "只总结本次增量" + post_room_message 指引
    OR->>GT: active_turn_snapshot(sessionKey=B)
    GT-->>OR: idle
    OR->>GT: submit_turn{message, modelOverride:{mode:'model',provider,model}}
    OR->>ST: record_delivery(rid,S,B,'submitted',item_id)
    GT->>AG: 起 turn（用 B 绑定的模型）
    Note right of OR: 未轮到者：不 submit / 不 steer / 不回写 / 不合成；<br/>记 listening 或 waiting，60s 超时由 _speak_timeout 自动推进

    Note over AG,TT: 成员自己总结并回写
    AG->>MCP: post_room_message{room_id, text=总结, author=B, member_id=B, source=agent}
    MCP->>API: POST /api/artifacts/rooms/{rid}/messages
    API->>ST: post_room_message(created=True, seq=T)
    API->>TT: synthesize(总结正文, data_dir, B.tts_engine, B.tts_voice)
    TT-->>API: {path, engine, voice}
    API->>ST: update_room_message_audio(rid,T,url,engine,voice)
    API-->>MCP: {message(T,audio_*), created:true, tts:{ok:true,url}}
    ST-->>OR: bus room.message(seq=T, author=B, member_id=B)
    OR->>ST: finish_speak_turn(rid,B)
    ST->>ST: last_input_seq=MAX(旧, consumed_seq)；cursor+1；state=idle|round_done
    ST-->>UI: bus room.speak + room.message → SSE
    UI->>UI: 转录新增总结+TTS播放器；B=done；下一位=waiting
    OR->>ST: record_delivery(rid,S,B,'completed',final)

    Note over OR: 超时分支（60s 未回写）
    OR->>ST: skip_speak_turn(rid,B,'timeout')
    ST->>ST: cursor+1，last_input_seq 不动（不丢内容）
    ST-->>UI: state=skipped → 自动推进下一位
```

---

## 6. 有序任务列表（按依赖分组，最多 5 个任务）

> 每个任务都必须在**开发树**完成，再按第 7 节同步到运行副本。任务之间尽量只依赖 T01。

### T01 — 入口与路由基础设施（P0，无依赖）

**源文件（≥3）**：
- `pilotdeck-mobile/upstream-official/ui/src/components/app-shell/Sidebar.tsx`
- `pilotdeck-mobile/upstream-official/ui/src/components/app-shell/MainArea.tsx`
- `pilotdeck-mobile/upstream-official/ui/src/i18n/locales/{zh-CN,en}/sidebar.json`
- `pilotdeck-mobile/upstream-official/ui/src/types/app.ts`（保留确认）
- `service/pilotv_gateway.mjs`、`service/pilotv_gateway.test.mjs`
- `pilotdeck-mobile/upstream-official/ui/server/services/pilotvArtifactsProxy.js` + `.test.js`
- `artifacts_console.py`（**仅**加 `GET /rooms` 路由一行，位置约 3583）

**实现要点**：
1. `Sidebar.tsx`：删除 `EXPLORE_ENTRIES` 中 `voice-room` 那一行（现第 245 行）；在 `<nav className={isCompact ? 'compact-actions' : 'primary-actions'}>` 内（现 1325-1332 的注释处）新增：
   ```tsx
   <button type="button" className="primary-action" data-testid="voice-room-entry"
     aria-current={activeTab === 'voice-room' ? 'page' : undefined}
     onClick={() => onSelectTab?.('voice-room')}>
     <Mic className="primary-action-icon h-4 w-4" aria-hidden />
     <span>{t('sidebar:explore.voiceRoom', { defaultValue: '语音室' })}</span>
   </button>
   ```
   保留 import 的 `Mic` 与两份 i18n 的 `voiceRoom` 键（不要回滚既有未提交改动）。
2. `MainArea.tsx`：在 `pd-page-drawer-panel` 的「成果」按钮之后、「窗口」之前插入并列按钮：
   ```tsx
   <button type="button" aria-pressed={!showArtifacts && displayActiveTab === 'voice-room'}
     data-pane-state={!showArtifacts && displayActiveTab === 'voice-room' ? 'on' : 'off'}
     onClick={() => { setShowArtifacts(false); setActiveTab('voice-room'); leaveReviewPanel(); }}
     className={!showArtifacts && displayActiveTab === 'voice-room' ? 'active' : ''}>
     <span>{t('sidebar:explore.voiceRoom', { defaultValue: '语音室' })}</span>
   </button>
   ```
   并把第 417 行的 `src="/artifacts/rooms"` 改为 `src="/rooms"`，iframe 加 `data-testid="voice-room-iframe"`。
3. 路由三处按 4.3 节改；两处测试各加一行断言。

**验收**：`npm run build` 通过；`curl -sk https://127.0.0.1:5186/rooms` 与 `/artifacts/rooms` 返回相同 sha256；`node --test service/pilotv_gateway.test.mjs` 通过；浏览器顶层侧栏与页签栏均可见「语音室」，点击后 iframe 加载 `/rooms` 且无 JS 错误。

---

### T02 — 房间数据层与 REST 契约（P0，依赖 T01）

**源文件（≥3）**：
- `artifacts_store.py`
- `artifacts_console.py`
- `scripts/test_voice_room.py`

**实现要点**：按 4.1 / 4.2 节逐项落地：迁移列、`_row_to_room/_row_to_member` 新键、`set_speak_order/begin/finish/skip/reset/get_member_input_seq/incremental_messages/update_room_message_audio`、作者→member_id 兜底、speak REST 四个端点（先挂空实现给 T03 填）、`api_room_post_message` 的 TTS 钩子、MCP 工具加 `member_id`（可在本任务顺手改 `artifacts-mcp.mjs`）。

**验收**：`python scripts/test_voice_room.py` 全绿；老库（无新列）能直接打开；重复 `PATCH speak_order` 幂等；`POST /speak/next` 在未设顺序时返回 409。

---

### T03 — 编排器：顺序、增量、模型、静默与超时（P0，依赖 T01）

**源文件（≥3）**：
- `room_orchestrator.py`
- `scripts/test_voice_room_speak.py`（新建）
- `artifacts-mcp.mjs`（若 T02 未做，则在此完成）
- `artifacts_store.py`（仅在测试暴露的原子方法需微调时）

**实现要点**：
1. 新增常量 `ROOM_SPEAK_TIMEOUT_SEC = int(os.environ.get("PILOTV_ROOM_SPEAK_TIMEOUT_SEC", "60"))`。
2. `_handle` 顶部：`kind not in ('text','voice')` 直接返回；`policy=='off'` 维持原短路（零投递）；`rollcall` 下**只有 host 发言可触发投递**，非 host 发言若来自 awaiting 成员则 `finish_speak_turn` 后 return，其余一律 return（防 @ 递归）。
3. host 文本：先解析"下一位/继续/next"指令 → `speak_next()`；否则取 `msg.mentions[0]` 对应成员 → 调整 `speak_cursor` 到其 index（不在 order 则 append）→ `begin_speak_turn`；无点名 → 原 `_listening_targets` 记 `listening`。
4. `speak_next()` / `speak_skip()`：校验 policy≠off、预算、order 非空、`state!=awaiting`；round_done 时按 `source` 决定是否允许重启（manual 不允许，必须显式 `/speak/restart`）；落 activity 触发消息；调 `begin_speak_turn`。
5. `_incremental_window()` 用 `store.incremental_messages`；`_instruction()` 用"增量拼接"替换旧 `_own_history` 段，明确要求"只总结本次增量、带 member_id 回写、source=agent、kind=text"。
6. `_deliver()` 加 `modelOverride`；忙会话 + 有 modelOverride 时按 4.5 节记 skipped 不 steer。
7. `_speak_timeout()`：60s 后若仍 awaiting 同一成员 → `skip_speak_turn` + `record_delivery(...,'skipped', reason='超时未回写')`；`finish_speak_turn` 成功后取消对应 task。

**验收**：mock gateway 下 B 第二次发言的 prompt 只含 `seq > B.last_input_seq`；回写成功游标前移，失败/超时不推进；未点名成员无 `submitted/accepted`、无 audio；一轮结束 state=round_done 且不自动重启；off 零投递。

---

### T04 — 静态房间页 UI：顺序表、状态、模型选择（P0，依赖 T01）

**源文件（≥3）**：
- `static/rooms.html`
- `static/rooms.js`
- `static/rooms.css`
- `scripts/verify_voice_room_ui.py`（新建）

**实现要点**：按 4.4 节加控件与状态渲染；`loadModels()` 拉 `/api/models?includeAuto=true` 填 datalist；`postSpeak(action)` 调四个端点；SSE 加 `room.speak`；所有文本继续 `textContent`（不破 room-plan.md 安全约定）。

**验收**：静态页在 5186 下 200；成员状态随点名切换；顺序增删移后 PATCH 生效；未排入顺序的成员显示"监听中（未排入顺序）"；模型下拉里能看到 `/api/models` 的 id。

---

### T05 — 双树同步、构建与端到端验收（P0，依赖 T01）

**源文件（≥3）**：
- `deploy/voice-room-sync-runtime.ps1`（新建）
- `scripts/verify_voice_room_e2e.py`（新建）
- `scripts/verify_voice_room_ui.py`（若 T04 未建则在此建）
- `docs/voice-room-design-20261208.md`（追加"验收记录"小节，仅记录结果）

**实现要点**：脚本按白名单 `Copy-Item -Force` 同步第 3 节所有【双树】文件到 `%LOCALAPPDATA%\PilotV\repo\...`（**不删旧 assets、不 git pull/reset**），在**运行副本的 ui 目录**执行 `npm run build`，再用 `.run/restart-runtime-3001.ps1` 重启 3001；8799/8801 用 stack-watch 或手工重启；18789 非必要不重启。e2e 脚本覆盖第 8 节全部 8 条验收。

**验收**：见第 8 节。

### 任务依赖图（Mermaid）

```mermaid
graph TD
    T01[T01 入口与路由基础设施] --> T02[T02 数据层与 REST 契约]
    T01 --> T03[T03 编排器顺序/增量/模型/静默]
    T01 --> T04[T04 静态页 UI 状态与顺序表]
    T01 --> T05[T05 双树同步/构建/端到端验收]
    T02 --> T03
    T02 --> T04
    T03 --> T05
    T04 --> T05
```

---

## 7. 部署与生效路径（工程师必读）

### 7.1 为什么必须双树

- 浏览器 → 5186（运行副本 `service/pilotv_gateway.mjs`）→ 静态 dist 来自 `%LOCALAPPDATA%\PilotV\repo\pilotdeck-mobile\upstream-official\ui\dist`。
- API → 3001（cwd = 运行副本 ui）、8799（cwd = 运行副本根）。
- 网关 18789 由 `%LOCALAPPDATA%\PilotV\repo\.run\agent-supervisor.mjs` 以 `cwd=<运行副本>\pilotdeck-mobile\upstream-official` 启动。
- 因此**只改 `C:\Users\music\projects\pilotv` 不会让用户看到任何变化**。开发树仍是唯一的"编辑源"，运行副本是"生效目标"。

### 7.2 建议操作顺序（写成 `deploy/voice-room-sync-runtime.ps1`）

```powershell
$Dev   = 'C:\Users\music\projects\pilotv'
$Run   = Join-Path $env:LOCALAPPDATA 'PilotV\repo'
$Files = @(
  'pilotdeck-mobile/upstream-official/ui/src/components/app-shell/Sidebar.tsx',
  'pilotdeck-mobile/upstream-official/ui/src/components/app-shell/MainArea.tsx',
  'pilotdeck-mobile/upstream-official/ui/src/types/app.ts',
  'pilotdeck-mobile/upstream-official/ui/src/i18n/locales/en/sidebar.json',
  'pilotdeck-mobile/upstream-official/ui/src/i18n/locales/zh-CN/sidebar.json',
  'pilotdeck-mobile/upstream-official/ui/server/services/pilotvArtifactsProxy.js',
  'service/pilotv_gateway.mjs',
  'artifacts_store.py','artifacts_console.py','room_orchestrator.py','artifacts-mcp.mjs',
  'static/rooms.html','static/rooms.js','static/rooms.css'
)
foreach ($f in $Files) {
  Copy-Item -Force (Join-Path $Dev $f) (Join-Path $Run $f)
}
# 前端构建：必须在运行副本的 ui 目录构建，或开发树构建后 cp -R dist/. 到运行副本 dist/
Push-Location (Join-Path $Run 'pilotdeck-mobile\upstream-official\ui'); npm run build; Pop-Location
# 重启 3001（脚本自带 WMI 脱离，不动 18789）
powershell -ExecutionPolicy Bypass -File (Join-Path $Dev '.run\restart-runtime-3001.ps1')
# 8799 / 8801：用 stack-watch 或按 PID 精确重启；不要碰 18789 正在跑的 turn
```

### 7.3 用户如何看到生效

1. 完成后**强制刷新浏览器**（Ctrl+F5），因为 index.html / 资产哈希会变。
2. 入口：`https://<host>:5186/` → 左侧顶层「语音室」或右侧页签栏「语音室」→ iframe 加载 `/rooms`。
3. 若仍看不到：按顺序核对
   - `curl -sk https://127.0.0.1:5186/` 里引用的 `assets/index-*.js` 是否等于运行副本 `dist/index.html` 里的；
   - 运行副本 `ui/src/.../MainArea.tsx` 是否含 `src="/rooms"`；
   - `curl -sk https://127.0.0.1:5186/rooms` 是否返回 `rooms.html`（4806B）而非 19015B 的 SPA；
   - 3001 进程启动时间是否晚于 `ui/server/**` 修改时间；8799 是否晚于 `*.py` 修改时间。

---

## 8. 依赖包清单

**无新增依赖。** 现有依赖已覆盖：React / Vite / Tailwind / MUI（前端）、aiohttp / SQLite（后端）、Node `node --import tsx`（网关与 3001）、`voice_tts` 三引擎（其中 qwen3-remote 走 HTTP，edge-tts / windows-sapi 已 vendored）。

---

## 9. 共享知识 / 跨文件约定（不可回退）

1. **响应风格**：房间 REST 沿用 `_json({room, members, ...})` / `_err(msg, status)`，不引入统一 `{code,data,message}` 信封，避免破坏现有前端。
2. **幂等键**：消息幂等键不变；投递幂等键仍是 `(room_id, msg_seq, member_id)`；手动 next 通过 `kind='activity'` 消息获取真实 seq，`idempotency_key='room:{rid}:speak-next:{cursor}:{mid}'`，`dedupe=False`。
3. **游标推进语义**：只在 **agent 成功回写总结**（`created=True` 或 `idem_hit=True` 且归因到 awaiting 成员）时推进 `last_input_seq` 到 `speak_awaiting_consumed_seq`；失败/超时/跳过**不推进**；`set_member_input_seq` 必须单调 MAX。
4. **增量边界**：只取 `seq > last_input_seq`、`kind∈{text,voice}`、`state='visible'`；`activity/status` 永不进窗口；编排器只做"署名+正文"明文拼接，不总结、不改写、不替 agent 盖章。
5. **来源盖章**：agent 总结必须 `source='agent'`、`role='bot'`、`kind='text'`、`author=显示名`、`member_id` 必填（MCP 新参数 + 作者名兜底双保险）；主持人自己发言 `source='human'`，不自动 TTS。
6. **off 急停不可回退**：`respond_policy='off'` 时 `_handle` 顶部直接短路（只记 skipped），`/speak/next|skip|restart` 一律 409；预算 20 次语义不变。
7. **静默**：未轮到者不 steer、不 submit、不起 turn、不回写、不 synthesize；只记 `listening`/`waiting` delivery 供前端展示。
8. **steer 与模型冲突**：`steer_turn` 不支持 `modelOverride`；有绑定模型的成员在会话忙时记 skipped，不 steer（fail-loud，不静默换模型）。
9. **TTS 失败语义**：总结消息照常落库、游标照常推进；TTS 错误写入 API 响应 `tts.error` 与日志，不伪装成功；不可用引擎不得静默降级成别的音色。
10. **安全**：`static/rooms.js` 所有外部文本继续 `textContent`；链接只允许 http/https 与站内相对路径；SSE 继续按 `room_id` 过滤；令牌只放内存。
11. **模型 id 格式**：`room_members.model = 'provider/model'`，与 `GET /api/models?includeAuto=true` 的 `item.id` 一致；`_model_override` 用首个 `/` 切分，补 `mode:'model'`。
12. **双树纪律**：运行副本有 60+ 本地改动，永远不要 `git pull/reset/clean`；只覆盖白名单文件；`dist` 同步用 `cp -R src/. dst/` 不删旧 assets（历史踩过"旧 URL 白屏"）。

---

## 10. 待明确事项

**无阻塞项。** 主理人已对 PRD 的 7 个待确认问题逐条裁决，本文按其执行。以下为**非阻塞假设**，若与现场不符需工程师在实现时按 fail-loud 处理而非猜测：

1. `GET /api/models?includeAuto=true` 返回的 `item.id` 形如 `provider/model`（源码 `src/gateway/dialog/modelCatalog.ts:33` 已确认），可直接作为 `room_members.model`。
2. `submit_turn` 通过 WS 协议接受 `modelOverride`（`src/gateway/protocol/types.ts:111` 已确认）；本期不改网关 TS。
3. 本机 5186 走 TLS；若用户通过 Tailscale 域名访问，证书与端口不变，行为一致。
4. 成员显示名在房间内唯一（`UNIQUE(room_id, display_name)` 已保证），因此作者→member_id 兜底解析不会歧义。

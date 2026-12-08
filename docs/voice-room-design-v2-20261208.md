# PilotV 语音聊天室 — 增量设计 v2（2026-12-08）

- 语言：中文
- 上游输入：`docs/voice-room-prd-v2-20261208.md`（v2 PRD）、`docs/voice-room-design-20261208.md`（v1 设计）、主理人 8 条裁决、主理人"测试失败真实根因"实测补充
- 性质：**对已实现代码的增量改造设计**，不含从零实现；本文只描述"改哪个文件、大概什么位置、改成什么"，不修改任何源码
- 最高准则：用户本轮四条反馈 > 主理人裁决 > 既有设计

---

## 0. 结论先行

四条反馈的**真实病根**与**唯一必要改动**：

| 用户反馈 | 真实病根（已定位到行） | 本轮改动（核心 1 句） |
| --- | --- | --- |
| 1 测试失败 | ① `Sidebar.test.tsx:20-41` 的 `vi.mock('lucide-react')` 缺 `Mic`，而 `Sidebar.tsx:1337` 新增了 `<Mic>` → 40 例全红；② `package.json:27-28` 用 `--project server\|client`，但 `vite.config.js:154-174` 的 `test` 块**没有 `projects`** → `No projects matched`；③ better-sqlite3 ABI 137/127、jsdom 解析失败属**环境层**，不是本轮回归 | 修 1 个 mock + 改 2 条脚本；环境层只记录不阻塞 |
| 2 配色不一致 / 切不出去 | ① `static/rooms.css:1-15` 硬编码深色（`--bg:#10151e`），主 UI 是 zinc/neutral 浅色；② **更严重**：`MainArea.tsx:420-429` 在 `activeTab==='voice-room'` 时**提前 return**，右侧 对话/文件/成果/窗口 页签根本**没被渲染**（不是被 iframe 吞掉），页面是"死胡同" | rooms.css 换 token + `?theme=`&postMessage 主题桥 + **iframe 外**悬浮 FAB |
| 3 角色是职能不是人格；角色自转 | `ROOM_ROLES=("worker","reviewer","human","host")`（`artifacts_store.py:57`）是**职能**枚举，成员表单直接暴露这四选一；`respond_policy` 的 `mentions/everyone/member` 是"自转式" | 新增 `input_mode`（话筒/外部音源/模型）+ `character`/`background`（人格），`role` 降级为**只读派生镜像**；语音室**只走 rollcall** |
| 4 主持人身份/打断/三态输入 | 主持人靠 `role=='host'` 判定，且强制 `session_key`；`room_orchestrator.py:685-687` 明写"已有成员在发言：**不打断**"，全程无 `abort_turn` | `is_host` 身份化 + 全量判点改写 + 新增 `speak_interrupt`（abort_turn）链路 |

**改动规模**：后端 2 个文件（`artifacts_store.py`、`room_orchestrator.py`）+ 1 个 API 文件（`artifacts_console.py`）+ 前端静态页 3 个文件（`rooms.html/js/css`）+ React 容器 2 个文件（`MainArea.tsx` 改、`VoiceRoomFrame.tsx` 新）+ 测试/工具链 2 个文件。**不新增任何第三方依赖、不新增技术栈、不删任何物理列。**

---

## 1. 现状诊断

### 1.1 "测试失败"的真实成因（三层，必须分开看）

| 层 | 现象 | 证据 | 本轮处置 |
| --- | --- | --- | --- |
| **A. 真回归（必须修）** | `Sidebar.test.tsx` 40 例全红：`[vitest] No "Mic" export is defined on the "lucide-react" mock` | `Sidebar.tsx:45` 新增 `import { ..., Mic, ... }`；`Sidebar.tsx:1333-1338` 渲染 `<Mic className="primary-action-icon h-4 w-4" aria-hidden />`；而 `Sidebar.test.tsx:20-41` 的 mock 工厂是**手写白名单**，只列了 22 个图标，没有 `Mic`。手写工厂**不会**自动回落到真实模块 | 加 `Mic`（并改为 `importOriginal` 兜底，见 §6.2） |
| **B. 脚本/配置不匹配（必须修）** | `npm run test:server` → `No projects matched the filter "server"` | `package.json:27` `"test:server": "vitest run --project server"`；`vite.config.js:154-174` 的 `test` 块只有 `maxWorkers/testTimeout/hookTimeout/environment/include/server.deps`，**无 `projects`** | 改脚本对齐 `include`（推荐）或补 `projects`（备选），见 §6.1 |
| **C. 环境层（记录，不阻塞）** | `better-sqlite3` `NODE_MODULE_VERSION 137` vs `127`；`Cannot find package 'jsdom'`（pnpm 隔离） | 由 Node 版本/依赖安装态决定，与本次改动无关；`scripts/check-node-runtime.mjs` 支持 22/24 | 只写入"如何正确地跑"：用 Node 24 且从 `ui/` 目录跑（§6.3）；不纳入本轮验收判定 |

> 主理人实测补充纠正了 PRD §0 的假设：PRD 认为"测试失败 = `--project` 不匹配"，**实测主因是 A（40 红）**。因此本轮验收以 A+B 为准，C 只记录。

### 1.2 UI 不一致与"出不去"的真实根因

1. **配色**：`static/rooms.css:1-15` 的 `:root` 是整套硬编码深色（`color-scheme:dark; --bg:#10151e; --panel:#1a212d; --line:#364154; --text:#e5e9f2`）；主 UI（`ui/src/index.css:135-176` 浅色 / `:191-228` 深色）是 Tailwind zinc/neutral + HSL token（`--background:0 0% 100%`、`--line:#e4e5ee`、`--muted-foreground:0 0% 45%`、`--radius:0.5rem`）。两套视觉语言毫无交集，所以"像另一个 App"。
2. **出口**：`MainArea.tsx:406-430` 是 `MainArea` 的**顶层分支**：
   ```tsx
   if (props.activeTab === 'voice-room') return (<div ...><iframe src="/rooms" .../></div>);
   ```
   这条分支里**没有** `pd-page-drawer` 那段右侧页签（`MainArea.tsx:352-400` 在 `MainAreaContent` 内部）。进入语音室 = 整个右侧导航消失 = 用户"出不去"。**不是 iframe 铺满吞掉点击，是压根没渲染。** 这比 PRD 的描述更严重，也是 FAB 必须存在的硬理由。
3. **主题来源**：`ui/src/contexts/ThemeContext.jsx:24` 算 `isDarkMode`（`themeMode==='system'` 时跟系统），`:62-67` 用 `document.documentElement.classList.toggle('dark', isDarkMode)` 落地。iframe 是**独立文档**，父页 `class` 传不进去 → 必须显式传参 + 消息通道。已有先例：`embedMode.ts:51-53` 已经在用 `window.parent.postMessage({type:'pilotv-pane-context'}, origin)`。

### 1.3 角色模型的根因

- 存储层：`ROOM_ROLES = ("worker","reviewer","human","host")`（`artifacts_store.py:57`）、`ROOM_NEEDS_SESSION = ("worker","reviewer","host")`（`:65`）。校验点 `:1208/:1214`（新增）、`:1262/:1267`（更新）。
- 行为层：`role` 被当作**权限**用 —— `room_orchestrator.py:682` 判 host、`:970` 标"（主持人）"、`:562/:604/:627/:695` 用 `role=='human'` 做"不能自动投递"的过滤。
- 展示层：`static/rooms.js:169` 徽标、`:216` 顺序表过滤、`:373` 消息 `·主持人` 标签。
- 结论：`role` 同时承担**职能**（worker/reviewer）与**权限**（host）与**输入方式**（human）三种语义，必须拆成"身份 `is_host` + 输入方式 `input_mode` + 人格 `character/background`"，`role` 只留作**只读派生镜像**。

### 1.4 打断的缺口

`room_orchestrator.py:684-687`：
```python
if is_host:
    if room.get("speak_state") == "awaiting":
        # 已有成员在发言：不打断、不改顺序（要跳过请用 /speak/skip）。
        return
```
主持人此刻说任何话都被静默丢弃。全仓**没有任何** `abort_turn` 调用点（`grep -n abort_turn room_orchestrator.py` 为空）。网关侧能力是现成的：

- `abortTurn(input: {sessionKey: string; runId?: string; reason?: string})` —— `src/gateway/client/InProcessGateway.ts:1014`、`RemoteGateway.ts:111`、`GatewayWsConnection.ts:308-314` 直接 `gateway.abortTurn(frame.params).then(()=>({ok:true}))`
- `runId` 只能从 `active_turn_snapshot` 拿（`GatewayActiveTurnSnapshot {active, sessionKey, runId?, events, truncated?}`，`types.ts:337-347`）
- `classify_active_snapshot()`（`room_orchestrator.py:338-369`）已经把"忙不忙 / runId 是什么 / 判不出来就抛"这件事做对了，**打断直接复用，不重写**

### 1.5 现有可复用资产（不要重造）

| 资产 | 位置 | 本轮用途 |
| --- | --- | --- |
| 幂等投递键 `(room, seq, member)` | `room_deliveries` 主键 | 打断记录 `interrupted` 复用同键，无需新表 |
| 原子发言位 `begin_speak_turn` | `artifacts_store.py:1455-1476` | 打断用其对称方法 `interrupt_speak_turn`（新增） |
| 超时守护 `_arm_timeout/_cancel_timeout` | `:1079-1102` | 打断前先 `_cancel_timeout`，防超时任务抢跑 |
| 增量窗口 `_incremental_window` | `:1036-1061` | 打断**不动** `last_input_seq`，下次重读同窗口 |
| SSE `room.speak` | `artifacts_store.py:bus.publish` + `api_room_events` | 打断后推 `state:'interrupted'`，前端据此停播 |
| 主题先例 postMessage | `embedMode.ts:39-55` | 主题桥照抄同一套消息纪律 |
| 同源 iframe 静态页 | `artifacts_console.py:3694-3697` | `/rooms` 已 `FileResponse(rooms.html)`，**query 被忽略**，`?theme=` 天然可用 |

### 1.6 生效链路（沿用 v1 结论，本轮新增文件要一起同步）

用户实际运行的是 **`%LOCALAPPDATA%\PilotV\repo` 运行副本**（不是 `projects\pilotv` 开发树）。五进程：5186 网关（`service/pilotv_gateway.mjs`，TLS）→ 8799 成果台/房间（Python）→ 3001 Web/API → 18789 agent 网关（supervisor 从运行副本 spawn）→ 8801 MCP sidecar。由 `service/stack-watch.ps1` + 计划任务 `PilotV-StackWatch` 拉起。

本轮改动涉及的文件必须按白名单同步到运行副本（§7.3），且：

- 改 `rooms.html/js/css` → 由 8799 `FileResponse("static/...")` 直接读盘 → **仅需重启 8799**（或等其 reload），并发 `/rooms?theme=dark` 立即验证
- 改 `MainArea.tsx`/新增 `VoiceRoomFrame.tsx` → 必须重新 `npm run build`，把 `dist/` **覆盖式**写进运行副本（**不要删旧 assets 目录**，只覆盖）
- 改 `artifacts_store.py`/`room_orchestrator.py`/`artifacts_console.py` → 重启 8799
- 改 `pilotv_gateway.mjs`（本轮**不改**）→ 才需要重启 5186

---

## 2. 8 条裁决的落地对照

| # | 裁决 | 落地位置 |
| --- | --- | --- |
| 1 | `external_audio` 只做枚举 + UI，采集禁用并提示"P1 支持" | `artifacts_store.py:ROOM_INPUT_MODES` 含该值；`rooms.html` 选项 `disabled` + label 后缀"（P1 支持）"；`rooms.js` 表单提交时**允许**该值，但 `_deliver` 拒绝（见 §3.4） |
| 2 | `is_host` 至多 1，>1 拒绝；**不强制恰好 1** | `add_room_member`/`update_room_member` 只在 `is_host=1` 且房内已有 host 时抛 `ValueError`；0 host 合法 |
| 3 | 打断必须同时停 LLM turn 与 TTS；被中断者 `last_input_seq` **不推进**；deliveries 记 `interrupted`；`speak_state→idle`；`speak_cursor` 不动；消息 append-only | §4 全节；`interrupt_speak_turn` 与 `skip_speak_turn` 的唯一差别就是"cursor 不动" |
| 4 | 人格固定 `character`/`background`；"音色"复用 `tts_engine+tts_voice`（**不新增 voice 列**）；预留 `profile_json` | §3.1 列清单；`rooms.html` 表单把"性格/知识背景/音色"三项并列，音色仍是"引擎→音色"两级 |
| 5 | 旧 `role` 保留只读 + 迁移映射；不做物理删列 | §3.2/§3.3；`role` 变成**派生镜像**（写入时按 `is_host`/`input_mode` 反推） |
| 6 | P0 保留 iframe + 主题桥（`?theme=` + postMessage 双向）+ React 容器级 FAB（iframe 外、z-index 高于 iframe） | §5.3/§5.4 |
| 7 | host=`model` 只在被显式触发时动作，不自转 | `_handle_rollcall` 里 host 分支只在收到 host 消息时执行；**不加**任何定时器/自循环；`speak_next` 的 `manual` 与 `host` 两条入口都要求显式调用 |
| 8 | 双树同步纪律：白名单 `Copy-Item`、不 pull/reset、覆盖 dist 不删旧 assets、改了 gateway 才重启 5186 | §7.3 |

---

## 3. 角色模型迁移（数据层，最高风险，先做）

### 3.1 目标表结构

`room_members` 新增 5 列（`profile_json` 为 P1 预留，本轮只建列不用）：

| 列 | 建表声明（新库） | ALTER 声明（老库） | 说明 |
| --- | --- | --- | --- |
| `input_mode` | `TEXT NOT NULL DEFAULT 'model'` | `TEXT`（**可空**，见下） | `microphone` / `external_audio` / `model` |
| `is_host` | `INTEGER NOT NULL DEFAULT 0` | `INTEGER` | 0/1，房内 ≤1 |
| `character` | `TEXT` | `TEXT` | 性格（自由文本） |
| `background` | `TEXT` | `TEXT` | 知识背景（自由文本） |
| `profile_json` | `TEXT` | `TEXT` | P1 扩展位，本轮不读不写 |

> **为什么 ALTER 用可空而建表用 NOT NULL DEFAULT**：`ALTER TABLE ... ADD COLUMN x TEXT NOT NULL DEFAULT 'model'` 会把**所有老行**直接填成 `'model'`，从此无法区分"老行尚未迁移"和"用户确实选了 model"，回填语句就会在每次启动反复覆盖用户后来的修改。改成可空 ALTER，老行留下 `NULL` 作为**一次性迁移标记**（回填后永不为 NULL），既幂等又不需要额外的 `migrated` 标记列。读取端一律做 NULL 归一（§3.6），新库仍享受 NOT NULL DEFAULT 的强约束。

### 3.2 幂等 ALTER（`artifacts_store.py:387-401` 修改）

`_ROOM_COLUMN_MIGRATIONS["room_members"]` 由
```python
"room_members": (("tts_engine", "TEXT"), ("tts_voice", "TEXT"),
                 ("last_input_seq", "INTEGER NOT NULL DEFAULT 0")),
```
改为：
```python
"room_members": (("tts_engine", "TEXT"), ("tts_voice", "TEXT"),
                 ("last_input_seq", "INTEGER NOT NULL DEFAULT 0"),
                 # 第二轮：身份 + 输入方式 + 人格。可空是有意的迁移标记：
                 # 老行先留 NULL，由 _backfill_room_member_identity() 一次性回填。
                 ("input_mode", "TEXT"),
                 ("is_host", "INTEGER"),
                 ("character", "TEXT"),
                 ("background", "TEXT"),
                 ("profile_json", "TEXT")),
```
`_migrate_room_voice_columns()`（`:403-435`）末尾（建指纹索引之后）追加一行：
```python
self._backfill_room_member_identity()
```

同时把 `executescript` 里的 `CREATE TABLE IF NOT EXISTS room_members`（`:327-339`）改成带新列（新库直接正确）：
```sql
CREATE TABLE IF NOT EXISTS room_members (
    member_id    TEXT PRIMARY KEY,
    room_id      TEXT NOT NULL,
    display_name TEXT NOT NULL,
    role         TEXT NOT NULL DEFAULT 'worker',   -- 只读派生镜像，不再参与授权
    session_key  TEXT,
    model        TEXT,
    tts_engine   TEXT,
    tts_voice    TEXT,
    input_mode   TEXT NOT NULL DEFAULT 'model',
    is_host      INTEGER NOT NULL DEFAULT 0,
    character    TEXT,
    background   TEXT,
    profile_json TEXT,
    last_input_seq INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT,
    UNIQUE(room_id, display_name)
);
```

### 3.3 回填 UPDATE（逐条 SQL，`_backfill_room_member_identity` 内）

守卫一律是 `input_mode IS NULL`（= 尚未迁移的老行），因此**每次启动都跑也不会覆盖用户后来的编辑**。`role` 侧统一做 `LOWER(TRIM())` 归一，容忍历史脏值。

```sql
-- ① 旧 host → is_host=1；输入方式按有无会话推断（有会话=模型驱动，无会话=话筒）
UPDATE room_members
   SET is_host = 1,
       input_mode = CASE WHEN TRIM(COALESCE(session_key, '')) <> '' THEN 'model'
                         ELSE 'microphone' END
 WHERE input_mode IS NULL
   AND LOWER(TRIM(COALESCE(role, ''))) = 'host';

-- ② 旧 human → 话筒输入、非主持
UPDATE room_members
   SET is_host = 0, input_mode = 'microphone'
 WHERE input_mode IS NULL
   AND LOWER(TRIM(COALESCE(role, ''))) = 'human';

-- ③ 旧 worker / reviewer → 模型控制、非主持
UPDATE room_members
   SET is_host = 0, input_mode = 'model'
 WHERE input_mode IS NULL
   AND LOWER(TRIM(COALESCE(role, ''))) IN ('worker', 'reviewer');

-- ④ 兜底：role 为空/未知/拼写异常 → 模型控制、非主持（绝不悄悄变成主持人）
UPDATE room_members
   SET is_host = 0, input_mode = 'model'
 WHERE input_mode IS NULL;

-- ⑤ 主持人唯一性收敛：房内多个 host 时保住最早的那个（created_at, member_id），其余降级。
--    这条每次都跑，但收敛后不再命中，天然幂等。
UPDATE room_members
   SET is_host = 0
 WHERE is_host = 1
   AND member_id <> (
        SELECT r2.member_id FROM room_members r2
         WHERE r2.room_id = room_members.room_id
           AND r2.is_host = 1
         ORDER BY COALESCE(r2.created_at, '') ASC, r2.member_id ASC
         LIMIT 1);
```

**注意**：`character`/`background` 迁移后为 `NULL`（PRD 明写"留空由设定者补"），**不要**编造默认人格文本 —— 编了就等于替用户写了人设。

**不要**把上面 5 条写成 `executescript`（隐式提交会打乱调用方的 WAL/事务节奏），逐条 `self._db.execute(...)` 后统一 `self._db.commit()`，与既有 `_migrate_room_voice_columns` 的风格一致。

### 3.4 常量与校验改法

新增（放在 `:57` 附近，紧跟 `ROOM_ROLES`）：
```python
ROOM_INPUT_MODES = ("microphone", "external_audio", "model")
```
`ROOM_ROLES` **保留**（旧客户端/旧 GET 兼容、派生镜像取值域），但**不再用于校验**；`ROOM_NEEDS_SESSION` **废弃**（可留一行注释 `# 已废弃：session_key required iff input_mode=='model'`，或直接删，二者都不影响外部调用方 —— 全仓只有 `:1214/:1267` 两处在用）。

**`add_room_member`（`:1200-1247`）改造**：

```python
input_mode = (p.get("input_mode") or "model").strip()
if input_mode not in ROOM_INPUT_MODES:
    raise ValueError(f"未知 input_mode: {input_mode}（只支持 {'/'.join(ROOM_INPUT_MODES)}）")

is_host = 1 if _as_bool(p.get("is_host")) else 0

session_key = (p.get("session_key") or "").strip() or None
if input_mode == "model" and not session_key:
    raise ValueError("模型控制（input_mode=model）的成员必须给一个自己的 session_key")
if input_mode != "model":
    # 非模型成员没有会话：话筒/外部音源是"人说话"，不要留一个没用的会话键
    # 去和真正的 agent 抢唯一性。
    session_key = None
```
随后在 `with self._lock:` 内、`INSERT` 之前追加主持人占位检查：
```python
if is_host:
    other = self._db.execute(
        "SELECT display_name FROM room_members WHERE room_id=? AND is_host=1",
        (room_id,)).fetchone()
    if other:
        raise ValueError(f"房间里已经有主持人「{other['display_name']}」：主持人至多 1 个")
```
`INSERT` 列表由 9 列扩到 14 列（`role` 用**派生**值，不再信客户端）：
```python
role_mirror = "host" if is_host else ("human" if input_mode == "microphone" else "worker")
...
"INSERT INTO room_members"
" (member_id,room_id,display_name,role,session_key,model,tts_engine,tts_voice,"
"  input_mode,is_host,character,background,profile_json,created_at)"
" VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
(mid, room_id, name, role_mirror, session_key, p.get("model"),
 (p.get("tts_engine") or "").strip() or None,
 (p.get("tts_voice") or "").strip() or None,
 input_mode, is_host,
 (p.get("character") or "").strip() or None,
 (p.get("background") or "").strip() or None,
 (p.get("profile_json") or "").strip() or None, ts))
```

**`update_room_member`（`:1249-1296`）改造**：同样的 `input_mode`/`session_key`/`is_host` 三段校验（`input_mode` 缺省取 `row["input_mode"] or "model"`，`is_host` 缺省取 `int(row["is_host"] or 0)`），并在 `with self._lock:` 内、`UPDATE` 之前加"改成 host 会不会撞车"检查：
```python
if is_host and not row["is_host"]:
    other = self._db.execute(
        "SELECT display_name FROM room_members"
        " WHERE room_id=? AND is_host=1 AND member_id<>?",
        (room_id, member_id)).fetchone()
    if other:
        raise ValueError(f"房间里已经有主持人「{other['display_name']}」：主持人至多 1 个")
```
`UPDATE` 语句（`:1283-1290`）扩字段：
```sql
UPDATE room_members SET display_name=?, role=?, session_key=?, model=?,
       tts_engine=?, tts_voice=?, input_mode=?, is_host=?,
       character=?, background=?, profile_json=?
 WHERE room_id=? AND member_id=?
```
`role` 同样写派生值（`host` / `human` / `worker`），保证老读端（`rooms.js` 的旧徽标路径、任何外部脚本）不会看到"人类被标成 worker"这种错乱。

**`_deliver` 的输入方式闸门**（`room_orchestrator.py:833` 开头，紧跟 `mid = member.get("member_id")` 之后）：
```python
mode = (member.get("input_mode") or "model")
if mode != "model":
    reason = ("该成员是话筒/外部音源输入（input_mode=%s），"
              "不能由模型发言" % mode)
    self.store.record_delivery(room_id, seq, mid, "skipped", reason=reason)
    if policy == "rollcall":
        self.store.skip_speak_turn(room_id, mid, reason)
    return
```
这一处闸门同时解决三件事：`external_audio`"只做枚举不做采集"的裁决落地（选了也投不出去，且**明确报错可观测**）、旧发言顺序表里残留的 `host/human` 成员不会把轮次卡死、任何入口（点名/下一位/自然语言指令）都只有一条拦截路径。

### 3.5 `_row_to_member` 归一（`:1871-1883`）

老库/极端情况下 `input_mode` 可能是 `NULL`，读取端一律归一，**不要**让前端碰 `null`：
```python
out["input_mode"] = (row["input_mode"] if "input_mode" in keys else None) or "model"
out["is_host"] = int((row["is_host"] if "is_host" in keys else 0) or 0)
out["character"] = (row["character"] if "character" in keys else None) or ""
out["background"] = (row["background"] if "background" in keys else None) or ""
out["profile_json"] = (row["profile_json"] if "profile_json" in keys else None) or ""
```
（`role` 继续原样输出，前端只用它显示，不再用它判断。）

### 3.6 人格注入（`_instruction`，`:950-1009`）

成员被点名时，`_instruction` 里加两段"人格设定"，位置在 `[房间公告]` 之后、`[房间「…」· seq=…]` 之前：

```python
character = (member.get("character") or "").strip()
background = (member.get("background") or "").strip()
if character:
    lines.append("[你的人格设定 · 性格]")
    lines.append(character)
    lines.append("")
if background:
    lines.append("[你的人格设定 · 知识背景]")
    lines.append(background)
    lines.append("")
```
铁律：**粘贴原文，不改写、不总结、不加"你是审查员"之类职能描述**（用户明确"agent 角色定义不是审查、指挥等角色"）。`character`/`background` 为空则整段不出现，保持旧行为。

---

## 4. `role` 判断点**全量清单**（逐一给改法）

> 用 `grep -nE "== *['\"]host|== *['\"]human|in \('worker'|ROOM_ROLES|ROOM_NEEDS_SESSION"` 在 4 个文件里扫出来的**全部**命中；没有遗漏项。

| # | 位置 | 现在的写法 | 改成 | 理由 |
| --- | --- | --- | --- | --- |
| 1 | `artifacts_store.py:57` | `ROOM_ROLES = ("worker","reviewer","human","host")` | 保留常量，**紧跟新增** `ROOM_INPUT_MODES = ("microphone","external_audio","model")`；注释标"只读派生意域，不参与校验" | 旧 GET/旧前端仍会读 `role` |
| 2 | `artifacts_store.py:65` | `ROOM_NEEDS_SESSION = ("worker","reviewer","host")` | 废弃（删或注释） | 语义被 `input_mode=='model'` 取代 |
| 3 | `artifacts_store.py:1208` | `if role not in ROOM_ROLES: raise` | 删除；改为 `if input_mode not in ROOM_INPUT_MODES: raise` | 不再有"职能"合法性 |
| 4 | `artifacts_store.py:1214` | `if role in ROOM_NEEDS_SESSION and not session_key: raise` | `if input_mode == "model" and not session_key: raise`；且 `input_mode != "model"` 时强制 `session_key = None` | 会话只属于模型成员 |
| 5 | `artifacts_store.py:1262` | 同 3（更新路径） | 同 3 | 同上 |
| 6 | `artifacts_store.py:1267` | 同 4（更新路径） | 同 4 | 同上 |
| 7 | `artifacts_store.py:1390-1395` | `SELECT role` + `if row["role"] == "human": raise("human 成员不能排入发言顺序")` | `SELECT input_mode` + `if (row["input_mode"] or "model") != "model": raise ValueError("只有模型控制（input_mode=model）的成员能排入发言顺序：%s" % mid)` | 话筒成员不参与轮次 |
| 8 | `artifacts_store.py:1423-1429` | 同上（`append_speak_member`） | 同上 | 同上 |
| 9 | `room_orchestrator.py:562` | `_targets`：`if member.get("role") == "human": continue` | `if (member.get("input_mode") or "model") != "model": continue` | 非模型成员永不被自动叫醒 |
| 10 | `room_orchestrator.py:604` | `_listening_targets`：`if member.get("role") == "human": continue` | 同上 | 同上 |
| 11 | `room_orchestrator.py:627` | `_handle` off 分支：`if member.get("role") == "human": continue` | 同上 | off 只对"本来可能被投递的人"留痕，别给话筒成员刷 skipped |
| 12 | `room_orchestrator.py:682` | `is_host = bool(author_member and author_member.get("role") == "host")` | `is_host = bool(author_member and author_member.get("is_host"))` | **身份不是职能** |
| 13 | `room_orchestrator.py:695` | `if not target or target.get("role") == "human": return` | `if not target or (target.get("input_mode") or "model") != "model": return` | 不能点名话筒成员"由模型发言" |
| 14 | `room_orchestrator.py:785-786` | `next((m.get("display_name") for m in room["members"] if m.get("role") == "host"), "主持人")` | `next((m.get("display_name") for m in room["members"] if m.get("is_host")), "主持人")` | 活动消息的署名 |
| 15 | `room_orchestrator.py:970` | `if author_member and author_member.get("role") == "host":` → `（主持人）` | `if author_member and author_member.get("is_host"):` | 指令里的身份标注 |
| 16 | `artifacts_console.py:2758` | `_is_rollcall_summary`：`if m.get("member_id") == mid and m.get("role") != "human": return True` | `if m.get("member_id") == mid and (m.get("input_mode") or "model") == "model": return True` | **刻意去掉"主持人自己不合成"的隐含排除**：`host=model` 时它的自动播报也要有声音；`source=='agent'` 已经排除了人工输入 |
| 17 | `static/rooms.js:169` | `el('span', m.role === 'host' ? 'badge badge-host' : 'badge', m.role)` | `el('span', m.is_host ? 'badge badge-host' : 'badge', m.is_host ? '主持人' : (m.input_mode || 'model'))` | 徽标显示身份 + 输入方式，不再显示职能 |
| 18 | `static/rooms.js:216` | `if (m.role === 'human') continue;`（顺序表可选项） | `if ((m.input_mode \|\| 'model') !== 'model') continue;` | 顺序表只放模型成员 |
| 19 | `static/rooms.js:373` | `(authorMember && authorMember.role === 'host') ? \`${m.role}·主持人\` : m.role` | `(authorMember && authorMember.is_host) ? '主持人' : (authorMember && authorMember.input_mode === 'microphone' ? '话筒' : 'agent')` | 消息标签说人话 |
| 20 | `static/rooms.html:68-75` | 角色下拉：`host/worker/reviewer/human` | 拆成"输入方式"下拉 + "主持人"勾选（见 §5.6），`role` 不再让用户选 | 用户明确"不是审查/指挥角色" |
| 21 | `static/rooms.js:637-649` | 成员表单 body：`role/session_key/model/tts_*/` | 改 `input_mode/is_host/character/background/session_key/model/tts_*/`（保留空串删除逻辑） | 同上 |

**收尾自检命令**（工程师交付前必须自己跑，输出应为"只剩派生镜像写入点"）：
```bash
grep -nE "role['\"]?\)? *== *['\"](host|human)['\"]|ROOM_NEEDS_SESSION" artifacts_store.py room_orchestrator.py artifacts_console.py static/rooms.js
grep -nE "\.role *=* *'host'|== *'host'" static/rooms.js pilotdeck-mobile/upstream-official/ui/src/components/app-shell/*.tsx
```
允许残留的只有：`_row_to_member` 的 `role` 输出、`role_mirror` 的写入、`_handle_rollcall` 里把 host 的**文字**当真（用 `is_host` 判过了）。

---

## 5. 打断（新增能力，本轮唯一"新语义"）

### 5.1 可测语义（对齐 PRD 4.3，一条一条都要能被断言）

前置：`respond_policy == 'rollcall'` 且 `speak_state == 'awaiting'`，当前发言人 `mid = speak_awaiting_member_id`，触发点 `trigger_seq = speak_awaiting_seq`。

| # | 断言 | 实现手段 |
| --- | --- | --- |
| 1 | 网关收到 `abort_turn`，`sessionKey == member.session_key`，`runId` 来自 `active_turn_snapshot`，`reason == 'host_interrupt'` | `_abort_member_turn`（§5.3） |
| 2 | `room_deliveries` 出现 `(room, trigger_seq, mid) → 'interrupted'`，`reason` 含打断原因 | `record_delivery(..., "interrupted", reason=...)` |
| 3 | `room_members.last_input_seq` **不变** | `interrupt_speak_turn` 不碰该列（与 `finish` 相反） |
| 4 | `speak_cursor` **不变**；`speak_state` 落库为 `'idle'`；`speak_awaiting_*` 四项清空 | 一条 UPDATE，见 §5.2 |
| 5 | SSE 推 `room.speak {state:'interrupted', member_id, cursor, reason}` | `bus.publish` in `interrupt_speak_turn` |
| 6 | 前端停止该成员正在播放的音频，且本轮不再自动播它 | §5.6 |
| 7 | 打断后主持人可直接 `下一位`（不 409） | state 已回 `idle`，`speak_next` 的 `state=='awaiting'` 分支不再命中 |
| 8 | 被中断的 turn 若事后仍落库，消息保留（append-only），且因游标未推进会在下一次窗口被重读 | `finish_speak_turn` 返回 False → 不推进；`incremental_messages` 仍覆盖该 seq |

### 5.2 store 新增方法 `interrupt_speak_turn`（插在 `:1509 skip_speak_turn` 之后）

与 `skip_speak_turn` 结构相同，**唯一差别**：`speak_cursor` 不 `+1`。

```python
    def interrupt_speak_turn(self, room_id: str, member_id: str, reason: str) -> bool:
        """主持人打断：清 awaiting、状态回 idle，**游标与 last_input_seq 都不动**。

        与 skip_speak_turn 的唯一差别是游标不前移 —— 被中断者仍是
        「下一个该发言的人」，主持人可以直接再说「继续」把它重新叫起来。
        原子性裁决：只有当下确实是在等这个人，才允许清；否则返回 False，
        由调用方按「已经结束」处理（finish 赢了竞态）。
        """
        with self._lock:
            row = self._db.execute(
                "SELECT speak_state, speak_awaiting_member_id, speak_cursor"
                " FROM rooms WHERE id=?", (room_id,)).fetchone()
            if not row or row["speak_state"] != "awaiting" \
                    or row["speak_awaiting_member_id"] != member_id:
                return False
            cursor = int(row["speak_cursor"] or 0)
            self._db.execute(
                "UPDATE rooms SET speak_state='idle',"
                " speak_awaiting_member_id=NULL, speak_awaiting_seq=NULL,"
                " speak_awaiting_consumed_seq=NULL, speak_awaiting_since=NULL,"
                " updated_at=? WHERE id=?", (now_iso(), room_id))
            self._db.commit()
        self.bus.publish("room.speak", {"room_id": room_id, "state": "interrupted",
                                        "member_id": member_id, "cursor": cursor,
                                        "reason": reason or "host_interrupt"})
        return True
```

> 落库是 `'idle'`、广播是 `'interrupted'`：**持久态**只需要"没人在发言"，**事件**才承载"是被打断的"。别把 `'interrupted'` 写成持久 state，否则重启后房间会永远卡在一个不存在的状态里（`memberStatus`、`speak_next` 的 `state=='awaiting'` 判断都会跟着糊）。

### 5.3 orchestrator 新增 `_abort_member_turn` + `speak_interrupt`

插在 `speak_skip`（`:804-825`）之后、`speak_restart`（`:827`）之前：

```python
    async def _abort_member_turn(self, member, reason):
        """把某个成员正在飞的 turn 掐掉。返回 {ok, runId?, no_active_turn?, error?}。

        判读不出来就**不 abort**（不猜）—— 和 _deliver 里 submit 前必须
        classify 成功是同一个纪律：宁可不取消，也不能取消错的那个 turn。
        """
        key = member.get("session_key")
        if not key:
            return {"ok": False, "error": "member-has-no-session"}
        if not self._gateway_ready():
            return {"ok": False, "error": "gateway-offline"}
        try:
            snap = await self.gateway.request(
                "active_turn_snapshot", {"sessionKey": key, "includeEvents": False})
        except GatewayError as exc:
            return {"ok": False, "error": f"snapshot-failed: {exc}"}
        try:
            busy, run_id = classify_active_snapshot(snap, key)
        except SnapshotError as exc:
            return {"ok": False, "error": f"snapshot-ambiguous: {exc}"}
        if not busy:
            return {"ok": True, "no_active_turn": True}
        params = {"sessionKey": key, "reason": reason or "host_interrupt"}
        if run_id:
            params["runId"] = run_id
        try:
            await self.gateway.request("abort_turn", params)
        except GatewayError as exc:
            return {"ok": False, "error": f"abort-failed: {exc}"}
        return {"ok": True, "runId": run_id}

    async def speak_interrupt(self, room_id, reason="host_interrupt"):
        """主持人打断当前发言人：停 LLM turn + 停 TTS + 保留游标。"""
        store = self.store
        room = store.get_room(room_id)
        if not room:
            return {"ok": False, "error": "room-not-found", "message": "房间不存在"}
        if (room.get("respond_policy") or "mentions") != "rollcall":
            return {"ok": False, "error": "speak-not-rollcall",
                    "message": "只有点名制房间有「正在发言」可打断"}
        if room.get("speak_state") != "awaiting":
            return {"ok": False, "error": "speak-not-awaiting",
                    "message": "当前没有正在发言的成员"}
        mid = room.get("speak_awaiting_member_id")
        trigger_seq = int(room.get("speak_awaiting_seq") or 0)
        member = next((m for m in room.get("members", [])
                       if m.get("member_id") == mid), None)
        if not member:
            return {"ok": False, "error": "speak-member-missing",
                    "message": "当前发言成员已不存在"}

        # 1) 先摘超时守护：否则 60s 定时器可能在 abort 期间抢跑 skip，把游标推走。
        self._cancel_timeout(room_id, mid)
        # 2) 网关侧取消（失败也不回滚本地解除，但要如实记账）。
        aborted = await self._abort_member_turn(member, reason)
        # 3) 原子裁决：finish 已经成功过 → 这是 no-op，不算打断。
        if not store.interrupt_speak_turn(room_id, mid, reason or "host_interrupt"):
            return {"ok": True, "already_finished": True, "aborted": aborted,
                    "room": store.get_room(room_id)}
        # 4) 记账 + 可观测。
        note = reason or "主持人打断"
        if not aborted.get("ok"):
            note = f"{note}（网关未取消：{aborted.get('error')}）"
        elif aborted.get("no_active_turn"):
            note = f"{note}（网关侧 turn 已自行结束）"
        store.record_delivery(room_id, trigger_seq, mid, "interrupted", reason=note)
        return {"ok": True, "room": store.get_room(room_id), "aborted": aborted,
                "delivered": {"member_id": mid,
                              "display_name": member.get("display_name"),
                              "state": "interrupted", "reason": note}}
```

**竞态矩阵**（每格都要有单测，见 §6.4）：

| 场景 | 观测 | 处理 | 用户看到 |
| --- | --- | --- | --- |
| R1 `finish_speak_turn` 已成功（state≠awaiting） | 前置检查在 685 就已经 return 409 了；若在检查后被 finish 抢先，则 `interrupt_speak_turn` 返回 False | 返回 `{ok:true, already_finished:true}`，**不**记 interrupted、**不**发 `interrupted` 事件 | 成员显示"本轮已发言"，游标已正常前移 |
| R2 打断瞬间 turn 已自行结束（`active=false`） | `no_active_turn` | 照样清 awaiting、记 `interrupted`，reason 加"（网关侧 turn 已自行结束）" | 停止等待，语义正确 |
| R3 snapshot 判读失败/网关离线 | `aborted.ok == False` | **不 abort**（不猜），仍清 awaiting 记 interrupted，reason 带上错误 | 前端能看到"为什么没取消成功" |
| R4 重复点"打断" | 第二次 `state != awaiting` | 409 `speak-not-awaiting` | 按钮随之禁用（前端按 state 渲染） |
| R5 被打断的 turn 事后落库 | `finish_speak_turn` → False | 消息 append-only 保留；`last_input_seq` 未动 → 下一位/下一次该成员的窗口**会包含**这段内容 | 不丢内容，也不重复推进 |

### 5.4 三个触发入口（都要落到同一个 `speak_interrupt`）

1. **REST**：`artifacts_console.py` 在 `api_room_speak_skip`（`:2957-2977`）后新增
   ```python
   @_guard
   async def api_room_speak_interrupt(request):
       """主持人打断当前发言人：停 LLM turn + 停 TTS，游标不动。"""
       store = _store_of(request); rid = request.match_info["rid"]
       room = store.get_room(rid)
       if not room: return _err("房间不存在", 404)
       if (room.get("respond_policy") or "mentions") == "off":
           return _err("房间策略为 off：不能打断", 409, code="room-policy-off")
       orch = request.app.get("artifacts_room_orchestrator")
       if orch is None:
           return _err("房间编排器未启用，无法打断", 409, code="orchestrator-disabled")
       try: payload = await request.json()
       except Exception: payload = {}
       reason = ((payload or {}).get("reason") or "").strip() or "主持人打断"
       result = await orch.speak_interrupt(rid, reason=reason)
       if not result.get("ok"):
           return _err(result.get("message") or "无法打断", 409, code=result.get("error"))
       return _json({"room": result.get("room"), "delivered": result.get("delivered"),
                     "already_finished": bool(result.get("already_finished"))})
   ```
   路由（`:3724` 之后）：`r.add_post("/api/artifacts/rooms/{rid}/speak/interrupt", api_room_speak_interrupt)`。
   **不要**像 `speak_next` 那样先造一条 activity 消息 —— 打断不产生新的 trigger_seq，它消费的是 `speak_awaiting_seq`。

2. **host 文字/语音指令**：改 `_handle_rollcall`（`:671-724`）的 host 分支（详见 §5.5），识别 `打断|停止|停|interrupt`。

3. **前端按钮**：`rooms.html` 的 `#speak-actions` 加 `<button id="speak-interrupt" type="button">打断</button>`，`rooms.js` 加 `$('speak-interrupt').onclick = () => postSpeak('interrupt').catch(showError);`（`postSpeak` 已是通用函数，`:281-297`，无需改）。按钮只在 `state==='awaiting'` 时可点（见 §5.7）。

### 5.5 `_handle_rollcall` 改造（替换 `:684-687` 的"不打断"）

```python
        if is_host:
            text = (msg.get("text") or "").strip()
            # ★ 打断优先于一切：正在有人发言时，主持人的"打断/停/停止"必须生效，
            #   不能像 v1 那样直接把整条消息丢弃。
            if re.search(r"(打断|停止|停下|打住|interrupt)", text, re.IGNORECASE):
                if room.get("speak_state") == "awaiting":
                    res = await self.speak_interrupt(
                        rid, reason=f"主持人指令：{text[:40]}")
                    if not res.get("ok"):
                        self._log(f"打断失败: {res.get('error')}")
                    return
                # 没人在发言时收到"停"：按"无操作"处理，但不静默 —— 记一条 listening，
                # 让前端能看出"指令收到了、只是没对象"。
                self._record_listening(room, msg)
                return
            if room.get("speak_state") == "awaiting":
                # 非打断类指令（点名/下一位）在有人发言时仍然不生效（需先打断/跳过）。
                return
            if re.search(r"(下一位|下一个人|下一个|继续|next)", text, re.IGNORECASE):
                await self.speak_next(rid, source="host", trigger_msg=msg)
                return
            ...（点名分支与"全员 listening"分支保持原样，仅把 :695 的 human 判定换成 input_mode）
```
注意 `re` 已在文件顶部导入（`:689` 已用），无需新增依赖。

### 5.6 TTS 停止（前端，`static/rooms.js`）

现状 `renderAudio`（`:402-425`）只建 `<audio>`，没有归属标记，事件来了找不到该停哪个。改两处：

1. `renderMessage` 里给文章打归属：
   ```js
   article.dataset.memberId = m.member_id || '';
   ```
2. `connectStream`（`:451-468`）的 `room.speak` 处理里，`data.state === 'interrupted'` 时：
   ```js
   const mid = data.member_id;
   suppressedAutoplay.add(mid);                       // 本轮不再自动播它
   document.querySelectorAll(`#messages article[data-member-id="${CSS.escape(mid)}"] audio`)
     .forEach((a) => { try { a.pause(); a.currentTime = 0; } catch (e) { /* 忽略 */ } });
   ```
3. `renderAudio`（`:416`）的自动播放条件加一条 `&& !suppressedAutoplay.has(m.member_id)`；`suppressedAutoplay` 在 `room.speak` 收到 `state==='awaiting'` 且 `member_id !== 该 mid`，或用户手动切 `autoplay` 开关时清空（"本轮"边界 = 换人发言，不是换轮次）。
4. `memberStatus`（`:132-158`）在 `['skipped','failed','rejected']` 里**加上 `'interrupted'`**，并给专属文案：
   ```js
   if (d && d.state === 'interrupted') return { key: 'interrupted', label: '被主持人打断' + (d.reason ? '：' + d.reason : '') };
   ```
   放在 `skipped` 判断**之前**（打断比"已跳过"更具体）；`rooms.css` 补 `.member-status[data-status="interrupted"]` 配色（用 `--warn` 系）。

> 音频文件本身保留（服务端已合成的不删），只是不再自动播 —— 对齐 PRD 4.3 第 6 条。

---

## 6. UI 一致性

### 6.1 token 映射表（`rooms.css` ← 主 UI）

| 用途 | 主 UI 变量（`ui/src/index.css`） | 浅色取值 | 深色取值 | `rooms.css` 新变量 |
| --- | --- | --- | --- | --- |
| 页面背景 | `--background`（`:155` 区） | `0 0% 100%` → `#ffffff` | `0 0% 4%` → `#0a0a0a` | `--bg` |
| 前景文字 | `--foreground` | `0 0% 9%` → `#171717` | `0 0% 96%` → `#f5f5f5` | `--text` |
| 次要文字 | `--muted-foreground` | `0 0% 45%` → `#737373` | `0 0% 64%` → `#a3a3a3` | `--muted` |
| 边框/分隔 | `--line`（`--pd-border,#e4e5ee`） | `#e4e5ee` | `#262626` | `--line` |
| 面板底 | `bg-white` / `dark:bg-neutral-950` | `#ffffff` | `#0a0a0a` | `--panel` |
| 次级面板（气泡/卡片） | `bg-neutral-50` / `dark:bg-neutral-900` | `#fafafa`（气泡可用 `#f5f5f5`） | `#171717` | `--panel-2` |
| 品牌强调 | `--brand`（`:135`）、`--brand-strong`（`:136`/`:228`） | `#5b5ce2` / `#4948cf` | `#5b5ce2` / `#a5b4fc` | `--link` / `--brand` |
| 危险 | `text-red-600` | `#b42335` | `#f87171` | `--danger` |
| 警告（打断/跳过） | `text-amber-700` | `#80571b` | `#fbbf24` | `--warn` |
| 圆角 | `--radius` | `0.5rem` | `0.5rem` | `--radius` |

### 6.2 `rooms.css` 具体改法

1. 把 `:root`（`:1-15`）整块换成**浅色默认**：
   ```css
   :root {
     color-scheme: light;
     --bg: #ffffff;
     --panel: #ffffff;
     --panel-2: #f5f5f5;
     --line: #e4e5ee;
     --text: #171717;
     --muted: #737373;
     --link: #4948cf;
     --brand: #5b5ce2;
     --danger: #b42335;
     --warn: #80571b;
     --radius: 0.5rem;
   }
   html.dark {
     color-scheme: dark;
     --bg: #0a0a0a;
     --panel: #0a0a0a;
     --panel-2: #171717;
     --line: #262626;
     --text: #f5f5f5;
     --muted: #a3a3a3;
     --link: #a5b4fc;
     --danger: #f87171;
     --warn: #fbbf24;
   }
   ```
   `html.dark` 的选择器与主 UI 完全一致（`ThemeContext.jsx:63` 只 toggle `documentElement` 的 `dark`）。
2. 逐条替换硬编码色（**必须全部清掉，否则深色一眼看得出是"另一套皮"**）：

   | 现值（行） | 改成 |
   | --- | --- |
   | `body{background:var(--bg);color:var(--text)}` 若已用变量则保留 | — |
   | `#131924`（`#messages` 深底，约 `:186`） | `var(--panel-2)` |
   | `#4a5768`（muted 边框类） | `var(--line)` |
   | `#24405f` / `#1d3a5f`（badge-host / active 态） | `color-mix(in srgb, var(--brand) 12%, var(--panel))` + `border:1px solid color-mix(in srgb, var(--brand) 35%, var(--line))` |
   | `#29374b`（hover） | `color-mix(in srgb, var(--text) 6%, var(--panel))` |
   | `.record.recording` 的红 | `var(--danger)` |
   | `--warn:#ffcc99` | `var(--warn)` |
3. 圆角统一 `var(--radius)`；header 高度/内边距对齐主区（主 UI header 里标题是 `text-[15px] font-semibold leading-5`，`rooms.css` 的 `h1` 用同尺寸；面板 padding 用 `12px 16px`）。
4. `@media (prefers-color-scheme: dark)` **不要**用来当主开关 —— 主题由 `?theme=` / postMessage / localStorage 决定（见 §6.3），系统偏好只作为**无参数时的初始值**：
   ```css
   /* JS 没给出主题时的兜底（?theme= 缺失且父页没发消息） */
   @media (prefers-color-scheme: dark) {
     html:not([data-theme]) { /* 复制上面的 html.dark 变量块 */ }
   }
   ```
   实现上更简单：`rooms.js` 启动时立刻算一次主题并 set `html.dark`，CSS 里就不需要媒体查询。**推荐后者**（单一真相来源）。

### 6.3 主题桥（`?theme=` + postMessage，双向）

**协议（两端必须逐字一致）**

| 方向 | 通道 | 载荷 |
| --- | --- | --- |
| 父 → 子（初始） | iframe `src` 查询串 | `/rooms?theme=light|dark` |
| 父 → 子（变更） | `iframe.contentWindow.postMessage` | `{ type: 'pilotv-room-theme', value: 'light'|'dark' }`，`targetOrigin = window.location.origin` |
| 子 → 父（就绪/回执，可选） | `window.parent.postMessage` | `{ type: 'pilotv-room-ready', theme: 'light'|'dark' }` |
| 子 → 父（用户在房间内切主题时，P1） | `window.parent.postMessage` | `{ type: 'pilotv-room-theme-request', value }` |

**父侧**（新文件 `ui/src/components/app-shell/VoiceRoomFrame.tsx`）：

```tsx
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTheme } from '../../contexts/ThemeContext';

export type VoiceRoomPaneView = 'chat' | 'files' | 'artifacts' | 'windows';

export default function VoiceRoomFrame({ onNavigate }: { onNavigate: (view: VoiceRoomPaneView) => void }) {
  const { isDarkMode } = useTheme();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const theme = isDarkMode ? 'dark' : 'light';

  const pushTheme = useCallback(() => {
    iframeRef.current?.contentWindow?.postMessage(
      { type: 'pilotv-room-theme', value: theme }, window.location.origin);
  }, [theme]);

  useEffect(() => { pushTheme(); }, [pushTheme]);   // 主题变化即推

  return (
    <div className="relative flex min-h-0 w-full flex-1 flex-col">
      <iframe
        ref={iframeRef}
        src={`/rooms?theme=${theme}`}
        title="语音聊天室"
        data-testid="voice-room-iframe"
        onLoad={pushTheme}                              /* 重新加载后补一次，防丢 */
        className="min-h-0 w-full flex-1 border-0"
      />
      {/* FAB 必须在 iframe 之外、z-index 更高：iframe 是独立文档，里面画什么都盖不住外层 */}
      <div className="absolute bottom-4 right-4 z-[70]">
        <button type="button" aria-haspopup="menu" aria-expanded={menuOpen}
          aria-label="切换到其他栏目" title="切换到其他栏目"
          data-testid="voice-room-fab"
          onClick={() => setMenuOpen(v => !v)}
          className="inline-flex h-10 w-10 items-center justify-center rounded-full border border-neutral-200 bg-white/95 text-neutral-700 shadow-lg backdrop-blur transition-colors hover:bg-neutral-100 dark:border-neutral-800 dark:bg-neutral-900/95 dark:text-neutral-200 dark:hover:bg-neutral-800">
          {/* 图标：LayoutGrid（已在本项目 lucide 依赖内）；不要引入新图标集 */}
          <LayoutGrid className="h-4 w-4" aria-hidden />
        </button>
        {menuOpen ? (
          <div role="menu" aria-label="切换栏目"
            className="absolute bottom-12 right-0 w-40 overflow-hidden rounded-lg border border-neutral-200 bg-white py-1 shadow-xl dark:border-neutral-800 dark:bg-neutral-900">
            {([
              ['chat', '对话'], ['files', '文件'], ['artifacts', '成果'], ['windows', '窗口'],
            ] as Array<[VoiceRoomPaneView, string]>).map(([view, label]) => (
              <button key={view} type="button" role="menuitem"
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-neutral-700 hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-neutral-800"
                onClick={() => { setMenuOpen(false); onNavigate(view); }}>{label}</button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
```

**子侧**（`static/rooms.js` 顶部，紧跟其它初始化）：

```js
// ---- 主题：父页（React 壳）通过 ?theme= 与 postMessage 双通道下发 ----
function applyTheme(value) {
  const dark = value === 'dark';
  document.documentElement.classList.toggle('dark', dark);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}
(function initTheme() {
  const q = new URLSearchParams(location.search).get('theme');
  const saved = localStorage.getItem('pilotv-room-theme');   // 独立打开 /rooms 时的记忆
  const sys = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  applyTheme(q === 'dark' || q === 'light' ? q : (saved || sys));
  window.addEventListener('message', (event) => {
    // 同源 + 类型双校验：iframe 里绝不能听任意窗口的主题指令
    if (event.origin !== location.origin) return;
    const data = event.data || {};
    if (data.type !== 'pilotv-room-theme') return;
    if (data.value !== 'dark' && data.value !== 'light') return;
    applyTheme(data.value);
    localStorage.setItem('pilotv-room-theme', data.value);
  });
  // 告诉父页就绪（父页 onLoad 已经会推一次，这是冗余保险，可留可不留）
  if (window.parent && window.parent !== window) {
    window.parent.postMessage(
      { type: 'pilotv-room-ready', theme: document.documentElement.dataset.theme },
      location.origin);
  }
})();
```

**为什么双通道**：`?theme=` 解决"首帧闪白/闪黑"（iframe 首次加载时消息还没到）；postMessage 解决"父页切主题时 iframe 不重载"。只做其一都不完整。

### 6.4 `MainArea.tsx` 改造（3 处）

1. **import**（`:8` 已含 `LayoutGrid`，无需新增 lucide 导入）：
   ```tsx
   import VoiceRoomFrame, { type VoiceRoomPaneView } from './VoiceRoomFrame';
   import { useTheme } from '../../contexts/ThemeContext';   // 若主题逻辑全放 VoiceRoomFrame，此行可省
   ```
2. **顶层 `MainArea`（`:406-430`）** 需要能"把 FAB 的成果/文件意图传给 `MainAreaContent`"：加一个可选 prop + 局部状态。
   ```tsx
   // MainAreaProps 里追加（可选，AppShell 不改也能编译）
   paneRequest?: { view: 'chat' | 'files' | 'artifacts' };
   ```
   ```tsx
   export default function MainArea(props: MainAreaProps) {
     // 注意：hooks 必须在所有提前 return 之前调用，顺序恒定
     const [paneRequest, setPaneRequest] = useState<MainAreaProps['paneRequest']>();

     const goPane = useCallback((view: VoiceRoomPaneView) => {
       if (view === 'windows') { props.setActiveTab('windows'); return; }
       setPaneRequest({ view });                       // 让 MainAreaContent 挂载时落在成果/文件
       props.setActiveTab(view === 'files' ? 'files' : 'chat');
     }, [props.setActiveTab]);

     if (props.activeTab === 'windows') return <MultiWindowArea ... />;
     ...
     if (props.activeTab === 'voice-room') return <VoiceRoomFrame onNavigate={goPane} />;
     return <ChatHistorySearchControllerProvider>
       <MainAreaContent {...props} paneRequest={paneRequest} onPaneRequestConsumed={() => setPaneRequest(undefined)} />
     </ChatHistorySearchControllerProvider>;
   }
   ```
3. **`MainAreaContent`（`:115-125`）** 消费一次：
   ```tsx
   const [showArtifacts, setShowArtifacts] = useState(
     () => shouldOpenArtifacts() || props.paneRequest?.view === 'artifacts');
   useEffect(() => {
     if (!props.paneRequest) return;
     if (props.paneRequest.view === 'artifacts') { setShowArtifacts(true); }
     if (props.paneRequest.view === 'chat') { setShowArtifacts(false); }
     props.onPaneRequestConsumed?.();
   }, [props.paneRequest]);
   ```
   （`files` 走 `setActiveTab('files')` 已在顶层完成，无需 content 侧处理。）

> **不要**用 `history.replaceState(?view=artifacts)` 骗 `shouldOpenArtifacts()`：那会把一个 UI 动作写进 URL，刷新/分享后行为漂移，且多窗口窗格会互相干扰。显式 state 更干净。

> **不要**把 FAB 放进 iframe（`rooms.html`）里：iframe 内的 fixed 元素只在 iframe 视口内定位，视觉上会随 iframe 尺寸缩放，且点"对话"需要跨文档通信跳路由 —— 徒增复杂度。裁决 6 已经明确了：FAB 在 React 容器级、iframe 之外。

### 6.5 成员表单改造（`static/rooms.html:65-92`）

```html
<form id="member">
  <h3>添加角色</h3>
  <label>显示名（@ 它就能寻址）<input name="display_name" required maxlength="80" autocomplete="off"></label>

  <label>输入方式（这个角色怎么说话）
    <select name="input_mode" id="member-input-mode">
      <option value="model">model — 模型生成，由主持人点名后发言</option>
      <option value="microphone">microphone — 话筒输入（人说话，经 ASR 转写）</option>
      <option value="external_audio" disabled>external_audio — 外部音源（P1 支持）</option>
    </select>
  </label>

  <label class="inline">
    <input type="checkbox" name="is_host" value="1"> 设为主持人（整个房间至多 1 个）
  </label>

  <label>性格（人格设定 · 自由文本，会原样注入它的发言指令）
    <textarea name="character" rows="2" maxlength="2000"></textarea>
  </label>
  <label>知识背景（人格设定 · 自由文本）
    <textarea name="background" rows="2" maxlength="2000"></textarea>
  </label>

  <label>音色 · 引擎（这个角色用什么声音读）<select name="tts_engine" id="tts-engine">...</select></label>
  <label>音色 · 具体声音（留空用引擎默认）<select name="tts_voice" id="tts-voice">...</select></label>

  <label id="session-field">会话 session key（<span id="session-hint">model 必填</span>，且不能和别人共用）
    <input name="session_key" maxlength="200" autocomplete="off">
  </label>
  <label>模型（可选，格式 provider/model）<input name="model" list="model-options" maxlength="120"></label>
  <button type="submit">添加角色</button>
</form>
```
配套 JS（`rooms.js`）：
- `$('member-input-mode').onchange` → 选 `model` 时 `session-field.hidden=false`、input `required=true`；否则 `hidden=true`、`required=false`（**别把必填校验留在非模型成员头上**）
- 提交 body（替换 `:637-649`）：
  ```js
  const body = {
    display_name: data.display_name,
    input_mode: data.input_mode || 'model',
    is_host: data.is_host ? 1 : 0,        // ★ 恒发：0 是"取消主持"的有效值，绝不能省
    character: (data.character || '').trim(),
    background: (data.background || '').trim(),
    session_key: (data.session_key || '').trim(),
    model: (data.model || '').trim(),
    tts_engine: (data.tts_engine || '').trim(),
    tts_voice: (data.tts_voice || '').trim(),
  };
  // 只对字符串字段做"空串即不传"（store 里 None 与 '' 是两回事）
  for (const k of ['character','background','session_key','model','tts_engine','tts_voice']) {
    if (!body[k]) delete body[k];
  }
  await api(`/${encodeURIComponent(room)}/members`, { method: 'POST', body });
  ```
  ⚠️ 唯一例外是 `is_host`：它的 `0` **必须每次都发**（编辑/降级时要能取消主持），所以**不能**放进上面那个"空值删除"循环，也不能写 `if (!body.is_host) delete body.is_host`。
- 房间创建表单（`:35-43`）的 `respond_policy`：语音室只支持 rollcall/off，把 `mentions/everyone/member` 三项标 `disabled` 并加后缀"（语音室不支持：角色不会自转）"，默认 `rollcall`。

### 6.6 成员卡片与消息标签（`rooms.js:160-193` / `:367-399`）

- 徽标：`is_host` → `主持人`；否则显示输入方式（`model`→`模型`、`microphone`→`话筒`、`external_audio`→`外部音源`）。
- 第二行信息：`已消费至 #N` 保留（打断的可观测证据就是"这个 N 没动"）；`（无会话）` 只对 `model` 成员有意义，非模型成员显示 `话筒输入` 而不是"（无会话）"，否则看起来像配置漏了。
- 人格摘要：有 `character` 就把前 30 字挂在 `title` 属性（`el` 后 `.title = m.character`），不做展开——房间里字太多会盖过转录。
- 消息标签（`:373`）：`authorMember.is_host ? '主持人' : (authorMember.input_mode === 'microphone' ? '话筒' : 'agent')`。

---

## 7. 测试修复与新增用例

### 7.1 vitest：`--project` 与 `projects` 二选一（**推荐 (b)**）

**推荐 (b)：改脚本对齐既有 `include`。** 理由：`vite.config.js:164-168` 的 `include` 已经把 `src/`、`server/`、`shared/` 分开列了，`projects` 等于把同一份信息抄第二遍，两处必然漂移；且 `projects` 会改变 `environment` 继承规则（client 要 jsdom、server 要 node），容易连带动到 `server.deps.inline`。

`ui/package.json:27-28` 改为：
```json
"test:server": "vitest run server/ shared/",
"test:client": "vitest run src/",
```
（位置参数是**路径过滤**，与 `include` 取交集，不会漏也不会误收 `e2e/`。）

**备选 (a)：补 `projects`**（如果团队希望按环境隔离）：
```js
test: {
  maxWorkers: process.platform === 'win32' ? 4 : undefined,
  testTimeout: 30_000,
  hookTimeout: 30_000,
  projects: [
    { test: { name: 'server', environment: 'node',
              include: ['server/**/*.{test,spec}.?(c|m)[jt]s?(x)',
                        'shared/**/*.{test,spec}.?(c|m)[jt]s?(x)'] } },
    { test: { name: 'client', environment: 'jsdom',
              include: ['src/**/*.{test,spec}.?(c|m)[jt]s?(x)'] } },
  ],
}
```
选 (a) 就必须删掉顶层的 `environment`/`include`，否则两套配置并存，`vitest` 裸跑的行为会和 `--project` 不一致。

### 7.2 `Sidebar.test.tsx` 的 lucide mock（**单列任务**）

最小改法（`:20-41` 的工厂里加一行）：
```ts
  Mic: () => null,
```
更稳的改法（防下一个图标又漏）：
```ts
vi.mock('lucide-react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('lucide-react')>();
  return {
    ...actual,                       // 真实模块兜底：新增图标不会再把 40 例打红
    Loader2: () => <svg data-testid="running-indicator" />,   // 只覆盖被测断言依赖的
    X: () => null,                   // 需要"必须没有"的才显式覆盖
  };
});
```
> 如果 `actual` 里的图标带副作用/体积导致 jsdom 报错，就退回"显式白名单 + `Mic`"，并把 §8 的共享约定当红线执行。

### 7.3 环境层：怎么"正确地跑"（记录，不阻塞验收）

```powershell
# Node 24（仓库自带），且必须从 ui/ 目录跑 —— tsx/vite 解析用的是 ui/node_modules
$env:Path = 'C:\Users\music\tools\node-v24.22.3-win-x64;' + $env:Path
cd C:\Users\music\projects\pilotv\pilotdeck-mobile\upstream-official\ui
npm run check:runtime     # 22/24 才通过
npm run test:client       # 本轮 0 失败（含 Sidebar.test.tsx 40 例）
npm run test:server       # 本轮 0 失败（proxy 16/16）
npm run build             # 必须过；顺手产出 dist 给运行副本
```
- `better-sqlite3 NODE_MODULE_VERSION 137 vs 127`：Node 版本与已编译二进制不匹配 → 用 Node 24 跑，或在 `ui/` 下 `npm rebuild better-sqlite3`。**与本次改动无关**，不进本轮验收。
- `Cannot find package 'jsdom'`：pnpm 隔离导致 hoist 不到 → 在 `ui/` 目录下跑（不要从仓库根跑），或在根 `pnpm install --shamefully-hoist`。**同上。**

### 7.4 后端新增用例（`scripts/test_voice_room.py` / `test_voice_room_speak.py`）

| 套件 | 用例 | 断言要点 |
| --- | --- | --- |
| 迁移 | `test_migrate_adds_identity_columns_idempotent` | 老库（无新列）启动两次：列存在、`input_mode` 非 NULL、第二次跑不抛、用户改过的 `input_mode` **不被覆盖** |
| 迁移 | `test_backfill_host_human_worker_reviewer` | 4 类旧行 → `(is_host,input_mode)` 分别 `(1,model)`/`(1,microphone)`/`(0,microphone)`/`(0,model)`/`(0,model)` |
| 迁移 | `test_backfill_host_singleton_converges` | 同房 2 个 `role='host'` → 只剩最早一个 `is_host=1` |
| 迁移 | `test_backfill_unknown_role_falls_back_to_model` | `role=''`/`'reviewer2'`/`NULL` → `(0,'model')` |
| 校验 | `test_add_member_input_mode_enum` | 非法值 → `ValueError`；`external_audio` 可建（枚举放行）|
| 校验 | `test_add_member_model_requires_session` | `model` 无 session → `ValueError`；`microphone` 带 session → 落库为 NULL |
| 校验 | `test_second_host_rejected` | 房内已有 host，再加 `is_host=1` → `ValueError`；`is_host=0` 随意 |
| 校验 | `test_zero_host_allowed` | 建房不加 host 不报错（裁决 2：不强制恰好 1） |
| 阻塞 | `test_speak_order_rejects_non_model` | 把 microphone 成员排进顺序 → `ValueError` |
| 投递 | `test_deliver_skips_non_model_member` | 旧顺序表里塞 microphone 成员 → `record_delivery(...,'skipped')` 且不调 gateway |
| 打断 | `test_interrupt_calls_abort_with_runid` | 假 gateway 记录 `(method,params)`：收到 `abort_turn{sessionKey,runId,reason:'host_interrupt'}` |
| 打断 | `test_interrupt_keeps_cursor_and_input_seq` | `speak_cursor` 不变、`last_input_seq` 不变、`speak_state=='idle'`、`speak_awaiting_*` 全 NULL |
| 打断 | `test_interrupt_records_interrupted_delivery` | `delivery_state(room,trigger_seq,mid).state == 'interrupted'` |
| 打断 | `test_interrupt_publishes_sse` | `bus` 收到 `room.speak{state:'interrupted',member_id,cursor}` |
| 打断 | `test_interrupt_when_finish_already_won` | 先 finish 再 interrupt → `{ok:true, already_finished:true}`，无 interrupted 记录 |
| 打断 | `test_interrupt_gateway_offline_still_clears_awaiting` | `_gateway_ready()` False → 仍清 awaiting、记 interrupted、reason 含网关未取消 |
| 打断 | `test_interrupt_snapshot_ambiguous_no_abort` | snapshot 无 `active` → 不调 abort、仍清 awaiting |
| 打断 | `test_interrupt_not_awaiting_409` | `state=='idle'` → `speak-not-awaiting` |
| 指令 | `test_host_text_interrupt_word_triggers_abort` | host 发"停一下" → 触发 `speak_interrupt`，不是 `speak_next` |
| 指令 | `test_non_host_mention_does_not_deliver` | 非 host 发 `@B` → 零投递（自转禁用） |
| UI | `test_room_page_serves_theme_query` | `GET /rooms?theme=dark` → 200 + `text/html` |

---

## 8. 文件清单

### 8.1 修改（M）/ 新增（A）

| # | 文件 | 类型 | 改动要点 |
| --- | --- | --- | --- |
| 1 | `artifacts_store.py` | M | 建表列 + `_ROOM_COLUMN_MIGRATIONS` + `_backfill_room_member_identity()` + `ROOM_INPUT_MODES` + `add/update_room_member` 校验与字段 + `set_speak_order`/`append_speak_member` 过滤 + `interrupt_speak_turn` + `_row_to_member` |
| 2 | `room_orchestrator.py` | M | `_targets`/`_listening_targets`/`_handle`/`_handle_rollcall` 判点改写 + `_instruction` 人格注入 + `_deliver` 输入方式闸门 + `_abort_member_turn`/`speak_interrupt` |
| 3 | `artifacts_console.py` | M | `api_room_speak_interrupt` + 路由 + `_is_rollcall_summary` 改 `input_mode` |
| 4 | `static/rooms.html` | M | 成员表单（输入方式/主持勾选/性格/知识背景/音色两级）+ 角色卡说明 + 打断按钮 + `respond_policy` 选项禁用提示 |
| 5 | `static/rooms.js` | M | 主题桥 init + `memberStatus` 加 `interrupted` + 徽标/顺序表/消息标签改 `is_host`/`input_mode` + 表单 body + 打断按钮 + `renderAudio` 停播 + `data-member-id` |
| 6 | `static/rooms.css` | M | `:root` 浅色 + `html.dark` 深色 + 全量硬编码色替换 + `.member-status[data-status="interrupted"]` |
| 7 | `pilotdeck-mobile/upstream-official/ui/src/components/app-shell/MainArea.tsx` | M | import + `paneRequest` prop + `goPane` + voice-room 分支换 `VoiceRoomFrame` + `showArtifacts` 初始化/消费 |
| 8 | `pilotdeck-mobile/upstream-official/ui/src/components/app-shell/VoiceRoomFrame.tsx` | **A** | iframe + 主题桥推送 + FAB + 栏目菜单 |
| 9 | `pilotdeck-mobile/upstream-official/ui/src/components/app-shell/Sidebar.test.tsx` | M | lucide mock 加 `Mic`（或 `importOriginal` 兜底） |
| 10 | `pilotdeck-mobile/upstream-official/ui/package.json` | M | `test:server`/`test:client` 改路径过滤（或改 `vite.config.js` 加 `projects`） |
| 11 | `scripts/test_voice_room.py` | M | 迁移/校验用例（§7.4） |
| 12 | `scripts/test_voice_room_speak.py` | M | 打断/指令/投递闸门用例（§7.4） |

### 8.2 明确**不改**的文件（避免顺手误伤）

- `service/pilotv_gateway.mjs`：`/rooms` → `artifacts` 的路由（`:166-168`）已正确，**改了就必须重启 5186**，能不碰就不碰
- `pilotdeck-mobile/upstream-official/src/gateway/**`：`abort_turn` 已具备，签名满足 `{sessionKey, runId?, reason?}`
- `artifacts-mcp.mjs`：只有消息 `role`（`user|bot`），与成员身份无关，不改
- `ui/src/types/app.ts`、`Sidebar.tsx`、i18n：`voice-room` 入口已在上一轮落地，本轮不动
- `ui/src/index.css`：FAB 全用 Tailwind 工具类，不加全局样式

### 8.3 运行副本同步白名单（纪律，逐条照抄）

```powershell
$Dev = 'C:\Users\music\projects\pilotv'
$Rt  = Join-Path $env:LOCALAPPDATA 'PilotV\repo'
# 后端 3 个 + 静态 3 个：直接覆盖
foreach ($f in 'artifacts_store.py','room_orchestrator.py','artifacts_console.py',
               'static\rooms.html','static\rooms.js','static\rooms.css') {
  Copy-Item (Join-Path $Dev $f) (Join-Path $Rt $f) -Force
}
# dist：整目录覆盖，**不删旧 assets**（旧的带 hash 文件名可能仍被缓存引用）
Copy-Item (Join-Path $Dev 'pilotdeck-mobile\upstream-official\ui\dist\*') `
          (Join-Path $Rt  'pilotdeck-mobile\upstream-official\ui\dist') -Recurse -Force
# 不 pull、不 reset、不删 dist/；重启 8799 即可（本轮未改 gateway，不必动 5186）
```
生效自检：`curl -sk "https://127.0.0.1:5186/rooms?theme=dark"`（200 且 HTML 里能搜到 `speak-interrupt`）→ 打开 UI → 语音室页签 → 点右下 FAB → 能回"对话"。

---

## 9. 数据结构与接口

### 9.1 成员对象（`GET /api/artifacts/rooms/{rid}` 的 `members[]`）

```json
{
  "member_id": "m_ab12cd34ef",
  "room_id": "r_001",
  "display_name": "阿澜",
  "role": "host",
  "session_key": "sess_host",
  "model": "anthropic/claude-sonnet-4",
  "tts_engine": "sapi",
  "tts_voice": "Huihui",
  "input_mode": "model",
  "is_host": 1,
  "character": "说话简短、爱用类比，从不抢话",
  "background": "做了十年语音交互，熟悉 ASR/TTS 的坑",
  "profile_json": "",
  "last_input_seq": 12,
  "created_at": "2026-12-08T02:11:03Z"
}
```

### 9.2 新增/变更 API

| 方法 | 路径 | 变更 | 返回 / 错误 |
| --- | --- | --- | --- |
| POST | `/api/artifacts/rooms/{rid}/speak/interrupt` | **新增** | `{room, delivered:{member_id,display_name,state:'interrupted',reason}, already_finished}`；409 `room-policy-off` / `orchestrator-disabled` / `speak-not-awaiting` / `speak-not-rollcall` |
| POST | `/api/artifacts/rooms/{rid}/members` | 入参扩展 `input_mode/is_host/character/background/profile_json`；`role` 变可选（被忽略） | 400 带明确中文原因（见 §3.4） |
| PATCH | `/api/artifacts/rooms/{rid}/members/{mid}` | 同上 | 同上 |
| GET | `/api/artifacts/rooms/{rid}` | 成员对象多 5 个字段 | 兼容：老字段全保留 |
| GET | `/api/artifacts/rooms/{rid}/deliveries` | `state` 新增取值 `interrupted` | 前端按 state 渲染 |
| GET | `/api/artifacts/rooms/{rid}/events` | SSE `room.speak` 新增 `state:'interrupted'`（`{room_id,state,member_id,cursor,reason}`） | 前端据此停播 |

### 9.3 类图

见 `docs/voice-room-v2-class-diagram.mermaid`（仓库内已抽出独立文件，避免 CJK 标签在 GFM 里解析炸）。

---

## 10. 时序图

见 `docs/voice-room-v2-sequence.mermaid`。三段核心流程的文本版（评审时对照）：

### 10.1 打断（从主持人说"停"到前端静音）

```
host 输入"停一下"(kind=text, source=human, member_id=host_mid)
  → POST /api/artifacts/rooms/{rid}/messages
    → store.post_room_message() 落 seq=S，bus.publish('room.message')
      → orchestrator._handle(data) → policy=='rollcall' → _handle_rollcall
        → author_member = member_by_name(host) → is_host=True（改后读 is_host 而非 role）
        → 命中 打断词表 → room.speak_state=='awaiting'
          → orch.speak_interrupt(rid, reason='主持人指令：停一下')
             ├─ _cancel_timeout(rid, mid)                     # 先摘 60s 守护
             ├─ _abort_member_turn(member)
             │    ├─ gateway.request('active_turn_snapshot',{sessionKey,includeEvents:false})
             │    ├─ classify_active_snapshot(member) → (busy=True, run_id='run_x')
             │    └─ gateway.request('abort_turn',{sessionKey,runId:'run_x',reason:'host_interrupt'})
             ├─ store.interrupt_speak_turn(rid, mid, reason)
             │    ├─ 校验 state=='awaiting' && awaiting_mid==mid   # 否则 False（finish 赢了）
             │    ├─ UPDATE rooms SET speak_state='idle', speak_awaiting_*=NULL   # cursor 不动
             │    └─ bus.publish('room.speak',{state:'interrupted',member_id,cursor,reason})
             └─ store.record_delivery(rid, trigger_seq, mid, 'interrupted', reason)
          → SSE 推送 → 浏览器 rooms.js:
             ├─ applyTheme 无关；room.speak 分支：suppressedAutoplay.add(mid)
             ├─ #messages article[data-member-id=mid] audio → pause() + currentTime=0
             └─ refreshRoom() → 徽标 "被主持人打断"、cursor 仍指向该成员
```

### 10.2 点名（host 话筒 → ASR → 落消息 → 只叫醒一个人）

```
浏览器 /rooms 麦克风 → MediaRecorder blob → POST /api/artifacts/voice/transcribe → text
  → 用户确认后 POST messages{author:host,text:'@阿澜 说说你的看法'}
    → store 落 seq=S → _handle_rollcall
      ├─ is_host=True → 非打断词、非下一位 → mentioned=['阿澜']
      ├─ target.input_mode=='model' ✔
      ├─ append_speak_member + set_speak_cursor
      ├─ _deliver: begin_speak_turn(rid,mid,S,consumed) → True（并发点名 fail closed）
      ├─ _instruction: 公告 + 人格(character/background) + host 标注 + 原文 + 增量窗口
      ├─ gateway.active_turn_snapshot → 空闲 → submit_turn{modelOverride,message}
      └─ arm_timeout(60s)
    → 其他 model 成员记 listening（听见但不回）；microphone 成员不记（永不投递）
```

### 10.3 主题桥（父页切深色 → iframe 立刻跟随）

```
用户点主 UI 主题切换 → ThemeContext.setThemeMode('dark')
  → isDarkMode=true → document.documentElement.classList.add('dark')（主 UI 生效）
  → VoiceRoomFrame: useEffect([theme]) → iframe.contentWindow.postMessage(
        {type:'pilotv-room-theme', value:'dark'}, location.origin)
      → rooms.js message 监听（origin 校验 + type 校验）
        → applyTheme('dark') → html.classList.add('dark') → CSS 变量全量切换
        → localStorage['pilotv-room-theme']='dark'
  首次进入：iframe src='/rooms?theme=dark' → initTheme() 直接落地（无闪白）
```

---

## 11. 有序任务列表（5 个任务，按依赖排序）

> 硬约束：≤5 任务、每任务 ≥3 文件、配置类集中放 T01、尽量减少线性依赖。

### T01 测试与工具链止血（P0，无依赖）

- **文件**：`pilotdeck-mobile/upstream-official/ui/package.json`（改 `test:server`/`test:client`）、`.../ui/src/components/app-shell/Sidebar.test.tsx`（mock 加 `Mic`）、`.../ui/vite.config.js`（**仅当**选方案 a 才改；选 b 则不动，但要在任务里记录"为何不改"）
- **内容**：§7.1 + §7.2；在本机跑通 `test:client`（Sidebar.test 40 例转绿）+ `test:server`（proxy 16/16），并把"Node 24 + 从 ui/ 目录跑"写进交付说明（§7.3）
- **验收**：两条脚本均 exit 0，输出里**不再出现** `No projects matched`；`Sidebar.test.tsx` 无 `No "Mic" export` 报错
- **依赖**：无（可与 T02 并行）

### T02 存储层：角色迁移 + 校验 + 打断原子方法（P0，无依赖）

- **文件**：`artifacts_store.py`、`scripts/test_voice_room.py`
- **内容**：§3.1-§3.5 全部 + §5.2 的 `interrupt_speak_turn`；`role` 变派生镜像
- **验收**：`python scripts/test_voice_room.py` 全绿，含"迁移跑两次不覆盖用户编辑""房内 host 收敛到 1""microphone 成员排不进顺序表"
- **风险点**：ALTER 用可空（不要 `NOT NULL DEFAULT`），否则回填守卫失效 —— 这是本任务最容易写错的一行

### T03 编排器与 API：is_host 改写 + 打断链路 + 人格注入（P0，依赖 T02）

- **文件**：`room_orchestrator.py`、`artifacts_console.py`、`scripts/test_voice_room_speak.py`
- **内容**：§4 全部 21 个判断点（后端部分）、§5.3-§5.5、§3.6 人格注入、§3.4 的 `_deliver` 闸门
- **验收**：`python scripts/test_voice_room_speak.py` 全绿（打断 8 例 + 指令 2 例 + 闸门 1 例）；`grep` 自检无残留 `role=='host'/'human'`
- **依赖**：T02（字段与方法必须先存在）

### T04 静态房间页：配色/表单/打断按钮/主题桥子侧（P0，依赖 T02）

- **文件**：`static/rooms.css`、`static/rooms.html`、`static/rooms.js`
- **内容**：§6.2（token 全量替换）、§6.5（表单）、§6.6（徽标/标签）、§6.3 子侧（`initTheme` + message 监听）、§5.6（停播 + `interrupted` 状态）
- **验收**：`/rooms?theme=light` 与 `?theme=dark` 两套视觉都无硬编码深色残留（`grep -nE '#[0-9a-fA-F]{6}' static/rooms.css` 只应剩 `:root`/`html.dark` 两块里的定义）；建成员只需"输入方式 + 主持勾选 + 性格 + 知识背景 + 音色"，`model` 才要 session；`awaiting` 时"打断"按钮可点
- **依赖**：T02（字段名/接口契约）；可与 T03 并行

### T05 React 容器：主题桥父侧 + 悬浮 FAB + 出口（P0，依赖 T04）

- **文件**：`.../ui/src/components/app-shell/VoiceRoomFrame.tsx`（新）、`.../ui/src/components/app-shell/MainArea.tsx`、`.../ui/src/i18n/locales/en/sidebar.json`（可选，FAB 菜单文案）、`.../ui/src/i18n/locales/zh-CN/sidebar.json`（可选）
- **内容**：§6.3 父侧 + §6.4；`npm run build` 通过后按 §8.3 覆盖 dist
- **验收**：语音室页签下右下有 FAB；点开有 对话/文件/成果/窗口 四项且都能离开语音室；主 UI 切深色时 iframe 内**不重载**也变深色；`test:client` 仍绿（MainArea.test 不受影响）
- **依赖**：T04（子侧要先能接收 `theme`/`interrupt` 协议）

### 依赖图

```mermaid
graph TD
  T01["T01 测试与工具链止血"] --> DONE["验收：全绿"]
  T02["T02 存储层迁移+校验+打断原子方法"] --> T03["T03 编排器+API"]
  T02 --> T04["T04 静态房间页"]
  T03 --> DONE
  T04 --> T05["T05 React 容器+FAB+主题桥"]
  T05 --> DONE
```

---

## 12. 依赖包清单

**无新增第三方依赖。** 全部改动使用仓内已有能力：

```
Python 标准库：sqlite3 / re / asyncio（均已导入）
Python 现有：aiohttp（artifacts_console 路由）、无新增
前端静态页：原生 DOM + EventSource + MediaRecorder + postMessage（无框架、无构建）
React 侧：react / lucide-react（LayoutGrid 已在依赖内）/ tailwind（已有）
测试：vitest 4.1.4 / @testing-library/react（已有）
```

**明确不要引入**：任何 form/state 库、任何主题库、任何 voice 库、任何 SQL 迁移框架（Alembic 等）—— 这个仓的迁移模式是"启动时 PRAGMA 探测 + ALTER"，加框架会破坏 `_migrate_room_voice_columns` 的既有纪律。

---

## 13. 共享约定（Cross-cutting，工程师必须逐条遵守）

1. **身份与授权**：`is_host` 是**唯一**的主持人判据。任何地方 **禁止** 写 `role == 'host'`；`role` 只允许出现在"写入派生镜像"和"输出给老读端"两处。
2. **输入方式**：只有 `input_mode == 'model'` 的成员能被模型叫醒发言。所有"要不要投递"的判断统一用 `(m.get("input_mode") or "model") != "model" → continue`；**不要再写 `role == 'human'`**。
3. **NULL 归一**：`input_mode` 在库里可能是 `NULL`（只可能出现在"迁移中途崩溃"这一瞬），读取端一律 `or "model"`；写入端永远写具体值。
4. **游标纪律**：`last_input_seq` 只在 `finish_speak_turn`（成功回写）时以 `MAX()` 推进。`skip`/`timeout`/`interrupt` 一律不动。
5. **发言位纪律**：`speak_state` 的**持久值只有** `idle`/`awaiting`/`round_done`。`interrupted`/`skipped` 是**事件/投递态**，不许写进 `rooms.speak_state`。
6. **打断顺序**：先 `_cancel_timeout` → 再 abort → 最后 `interrupt_speak_turn` 原子裁决。顺序反了会让超时任务抢跑，把 cursor 推走（这是本轮最容易复现的 bug）。
7. **不猜**：`active_turn_snapshot` 判读失败（`SnapshotError`）时**不发** `abort_turn`，但**仍要**解除本地等待并如实记录失败原因。
8. **消息 append-only**：打断、跳过、失败都不删消息、不改 `text`、不 retract。半段输出"没落库就是没发生"，落了库就一直留着。
9. **UI 主题**：`rooms.css` 只允许在 `:root`（浅色）和 `html.dark`（深色）两块里出现十六进制色值；其余规则一律用变量。选择器必须是 `html.dark`，与 `ThemeContext.jsx:63` 的 `documentElement.classList.toggle('dark')` 对齐。
10. **postMessage 校验**：子侧监听必须同时校验 `event.origin === location.origin` 与 `data.type`；父侧发送必须显式给 `targetOrigin = window.location.origin`（**禁止** `'*'`）。
11. **新图标必须同步测试 mock**：任何往 `Sidebar.tsx`/`MainArea.tsx` 等被 `vi.mock('lucide-react')` 覆盖的组件里新增 lucide 图标，**必须**同 PR 内更新对应测试的 mock（本轮 40 红的直接教训）。首选 `importOriginal` 兜底写法（§7.2）。
12. **测试口径**：前端从 `ui/` 目录、Node 24 跑；后端 `python scripts/test_voice_room.py` + `test_voice_room_speak.py`。任何"跑不起来"先怀疑环境层（ABI/jsdom），不要改业务代码去迎合测试。
13. **API 错误格式**：一律走 `_err(msg, status, code=...)`（`artifacts_console.py:58-61`），`code` 用短横线小写（`speak-not-awaiting`/`room-policy-off`），`message` 用人话中文。
14. **双树**：只改开发树 → 按 §8.3 白名单同步 → 重启 8799。**不 pull、不 reset、不删 dist/、不删旧 assets**。改了 `pilotv_gateway.mjs` 才重启 5186（本轮不改）。
15. **TTS 归属**：`_is_rollcall_summary` 只要求 `input_mode=='model'` + `source=='agent'`；**不要**因 `is_host` 排除 —— host=model 的播报也要有声音。
16. **人格注入原文**：`character`/`background` 粘进指令时**不改写、不总结、不扩写**；为空则整段不出现。

---

## 14. 待明确事项（只列**阻塞**项，其余已按裁决执行）

| # | 问题 | 为什么要问（阻塞点） | 我的默认执行（若无回复） |
| --- | --- | --- | --- |
| Q1 | 旧发言顺序表里残留的 microphone/host 成员，重建顺序时是否要**自动剔除**？ | 不剔除则每次「加入顺序」都可能报 400，用户会以为坏了；自动剔除则悄悄改了用户的表 | **不自动剔除**：`set_speak_order` 严格校验并报错（`只有模型控制的成员能排入发言顺序：@X`），前端把错误直接弹出来让用户自己删；`_deliver` 侧再加一道闸门兜底，保证旧表不会卡死轮次 |
| Q2 | 主持人被打断后，被中断者的 token 消耗/半段输出是否要在 UI 上提示"这次没说完"？ | 涉及"是否要在消息列表里插一条系统消息"，P1-4 才定义三选一交互 | **不插系统消息**（append-only 只放真实发言）；只用 deliveries 的 `interrupted` 原因 + 徽标表达 |

其余 PRD v2 §6 的 8 个问题，已由主理人裁决，本文 §2 已逐条落地，**不再重开讨论**。

---

## 15. 验收清单（直接对应 PRD v2 §5）

| PRD | 验收动作 | 判定 |
| --- | --- | --- |
| P0-1 角色模型 | 建 3 个成员：host(microphone)、agentA(model,session,性格,背景)、agentB(external_audio 被禁用置灰) | 无需选"审查/指挥/工人"；`model` 才要 session；每房 ≤1 host；老房间读出 `is_host/input_mode` 正确 |
| P0-2 发言规则 | 非 host 发 `@agentA` | 零投递（deliveries 无记录）；host 发 `@agentA` 才有 `submitted` |
| P0-3 主持人三态 | host 设为 microphone → 用麦克风说"@agentA"；再设为 model → 由会话自动产出同样驱动 | 两种都能点名；host=model 不自行连发（无定时推进） |
| P0-4 打断 | agentA 发言中，host 点"打断" | 网关收到 `abort_turn{runId,reason:'host_interrupt'}`；`last_input_seq` 不变；deliveries `interrupted`；前端音频停；`speak_state=idle`、cursor 不变；随后"下一位"可用 |
| P0-5 UI 一致 | 语音室与对话页并排截图 + 主 UI 切深色 | 背景/边框/文字/圆角一致；`?theme=` 两态都对；FAB 存在且能切 对话/文件/成果/窗口 |
| P0-6 测试 | `npm run test:client`/`test:server`、`python scripts/test_voice_room*.py`、`npm run build` | 全 0 失败；无 `No projects matched`；Sidebar.test 40 例绿 |
| P0-7 安全不回退 | off 急停下发言；同一 `(room,seq,member)` 重投；预算 20 用尽 | 零投递 / 不重复 / 记 `skipped`；`textContent` 渲染无 innerHTML；跨房 SSE 不串 |

---

## 16. 部署与"怎么看到生效"

| 改了什么 | 用户如何看到（按最短路径） |
| --- | --- |
| `artifacts_store.py` / `room_orchestrator.py` / `artifacts_console.py` | 重启 8799（运行副本内）→ `curl -sk https://127.0.0.1:5186/api/artifacts/rooms` 返回成员带 `input_mode` |
| `static/rooms.{html,js,css}` | **无需重启**（`FileResponse` 每请求读盘），硬刷 `/rooms?theme=dark` 即可 |
| `MainArea.tsx` / `VoiceRoomFrame.tsx` | `npm run build` → 覆盖运行副本 `ui/dist` → 硬刷 5186（Ctrl+Shift+R，旧 assets 有 hash 不会串）→ 语音室页签右下出现 FAB |
| `package.json` / `Sidebar.test.tsx` /（可选）`vite.config.js` | 仅影响测试，用户侧无感；工程师在 `ui/` 用 Node 24 跑 `npm run test:client` 即验证 |

**一句话交付标准**：用户在 5186 打开「语音室」→ 配色和对话页一样、右下角能一键回其它栏目、建角色时看到的是"输入方式/性格/知识背景/音色"而不是"工人/评审"、主持人说话能点名也能打断，且 `npm run test:client|server` 与两套 Python 单测全绿。

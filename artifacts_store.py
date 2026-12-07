"""成果台 · 存储层。

交接文档 §5 / §5.1 的落地：schema、版本链、标注、审计、事件总线。
纯 SQLite + asyncio，不依赖 aiohttp —— 路由层（artifacts_console.py）只做翻译。

核心不变量
  1. parent_id + version 组成版本链：新版本自动继承父版本 status=open 的标注，
     并在 carried_from 记来源。标注因此「跨版本存活」，闭环不会在改版时断掉。
  2. 标注锚点双存：anchor.selector（页面 DOM，可重新定位）+ anchor.rect（归一化 0-1 兜底）。
  3. 每次写操作都落 audit 表，评审动作可追溯（M3）。
  4. 事件总线：内存 ring buffer + 每订阅者 asyncio.Queue，支持 Last-Event-ID 重放。
"""
from __future__ import annotations

import asyncio
import json
import os
import random
import sqlite3
import re
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone

# --------------------------------------------------------------------- 常量

CST = timezone(timedelta(hours=8))

KINDS = ("page", "image", "video", "drawing", "model3d", "doc")
STATUSES = ("pending", "ready", "reviewing", "approved", "rework", "rejected")
SEVERITIES = ("blocker", "major", "minor")
SURFACES = ("image", "page", "model")

# M3 状态机：允许的流转。首版刻意宽松（评审中仍可直接驳回），
# 但非法流转会返回 409 而不是静默改状态 —— 状态被谁改的必须说得清。
ALLOWED_TRANSITIONS = {
    "pending": {"ready", "rejected"},
    "ready": {"reviewing", "approved", "rework", "rejected", "pending"},
    "reviewing": {"approved", "rework", "rejected", "ready"},
    "rework": {"ready", "reviewing", "rejected"},
    "approved": {"rework", "reviewing", "ready"},
    "rejected": {"ready", "reviewing", "rework"},
}

RING_SIZE = 500

# 项目室（room）：成员 = PilotV 会话，转录 = append-only 明文日志。
#
# respond_policy 的含义（编排器按这个决定谁会被叫醒）：
#   mentions  只有被 @ 的成员会收到指令（默认）
#   everyone  房间里所有非 human 成员都会收到
#   member    只有「房间里成员发的消息」才触发（人发的必须显式 @）
#   off       只记录明文，不做任何自动投递（人手动刹车，防止互相 @ 死循环）
ROOM_POLICIES = ("everyone", "mentions", "member", "off", "rollcall")
ROOM_KINDS = ("text", "activity", "status", "voice")
ROOM_ROLES = ("worker", "reviewer", "human", "host")
# 消息来源盖章：agent=agent 自己回写，human=网页上的人，api=脚本/MCP 调用。
ROOM_SOURCES = ("agent", "human", "api")
# 需要独立会话的成员角色：worker / reviewer 各自一个 sessionKey，
# 两个人共用一个会话就分不清是谁说的话了，所以 store 层直接拒。
#
# host（主持人）也要独立会话：主持人说的话得能回放、能被别的 agent 引到，
# 而且主持人和 worker 共用会话会让「谁在说话」在转录里彻底糊掉。
ROOM_NEEDS_SESSION = ("worker", "reviewer", "host")

# rollcall（点名制）的语义，和上面几个并列：
#   host 发言里 @ 到谁，就只投给谁；没 @ 任何人时，房间里所有非 human 成员
#   都**收到上下文但不自动回复**（编排器把投递记成 listening，不发消息）。
#   这样「所有 agent 都监听全部上下文、主持人要求回复时才回复」才成立，
#   又不会因为每句话都把全员叫醒而烧 token。
ROOM_LISTENING_STATES = ("listening",)


def now_iso() -> str:
    return datetime.now(CST).isoformat(timespec="seconds")


def message_fingerprint(text: str) -> str:
    """发言内容指纹 —— 「不重复自己的内容」在存储层的落点。

    刻意做**宽松**归一化，只挡「几乎一字不差」的重发，不挡措辞改写：
      · 常见全角标点折成半角（ASR 引擎给的标点全角半角混着来）
      · 所有标点统一折成一个占位符 —— 句号换成感叹号不该算「说了两句话」，
        口述转文字时标点类型是最不可信的部分
      · 去掉所有空白（中英文混排时空格有无不该算差异）
      · 小写化（英文单词大小写不算差异）
    刻意**不**做词干化 / 分词：那样会把「方案 A 更省 token」和
    「方案 B 更省资源」这种真正不同的发言误判成重复。

    返回值 sha1 前 16 位。够用：这里只比同一房间的同一成员，不是全局去重。
    """
    import hashlib
    raw = (text or "").strip()
    if not raw:
        return ""
    # 全角 → 半角，逐对写死，不用两串凑长度：
    # str.maketrans(a, b) 要求 len(a)==len(b)，短一长一就会 ValueError，
    # 而少写一个字符这种错在字符串字面量里极难看出来。
    _FP_PUNCT = {
        "，": ",", "。": ".", "！": "!", "？": "?", "；": ";", "：": ":",
        "、": ",", "“": '"', "”": '"', "‘": "'", "’": "'",
        "（": "(", "）": ")", "《": "<", "》": ">",
        "—": "-", "…": ".", "　": " ",
    }
    table = {ord(k): ord(v) for k, v in _FP_PUNCT.items()}
    normalized = raw.translate(table)
    # 标点全部折成同一个符号：区分「。」和「!」对口述转写没有意义。
    # 只折 ASCII 标点 —— 中文标点上面已经映射过了，再折一次没有新增覆盖。
    _FP_ASCII_PUNCT = set(".,!?;:\"'()<>*#~`|/@\\[]{}^&%$+_=-")
    normalized = "".join(
        "." if ch in _FP_ASCII_PUNCT else ch for ch in normalized)
    # 连续标点折成一个：「方案。！」和「方案。」是同一句话，
    # 不折叠就会变成两个点，指纹不同，去重失效。
    # 口述转写里句末标点本来就随意，连打两三个很常见。
    normalized = re.sub(r"\.{2,}", ".", normalized)
    normalized = "".join(ch for ch in normalized if not ch.isspace())
    normalized = normalized.lower()
    return hashlib.sha1(normalized.encode("utf-8")).hexdigest()[:16]


def _jload(text, default=None):
    if not text:
        return default
    try:
        return json.loads(text)
    except Exception:
        return default


def _jdump(obj) -> str:
    return json.dumps(obj or {}, ensure_ascii=False)


def new_artifact_id() -> str:
    return "art_" + "".join(random.choice("0123456789abcdef") for _ in range(6))


# --------------------------------------------------------------------- 事件总线


class EventBus:
    """极简 fan-in 事件总线：环形缓冲 + 每订阅者队列。

    为什么不用 aiohttp 的广播中间件：SSE 只在 console 进程内扇出，
    一个 asyncio.Queue per client 就够，且要支持 Last-Event-ID 重放。
    """

    def __init__(self, ring_size: int = RING_SIZE):
        self._ring: list[tuple[int, str, dict]] = []
        self._subs: set[asyncio.Queue] = set()
        self._seq = 0
        self._ring_size = ring_size
        self._lock = threading.Lock()
        self._listeners: list = []          # 同步回调（IM 推送这类），只允许不阻塞

    def add_listener(self, fn) -> None:
        """注册同步监听器。约定：fn 必须快速返回，异常会被吞掉。

        为什么不用 SSE 队列扇出：监听器是别的线程（IM 推送），不是 SSE 客户端。
        """
        if fn not in self._listeners:
            self._listeners.append(fn)

    def publish(self, event: str, data: dict) -> int:
        with self._lock:
            self._seq += 1
            eid = self._seq
            payload = dict(data or {})
            payload.setdefault("ts", now_iso())
            self._ring.append((eid, event, payload))
            if len(self._ring) > self._ring_size:
                del self._ring[: len(self._ring) - self._ring_size]
            queues = list(self._subs)
            listeners = list(self._listeners)
        for fn in listeners:
            try:
                fn(event, payload)
            except Exception:                     # 监听器炸了不能连累成果台
                pass
        for q in queues:
            try:
                q.put_nowait((eid, event, payload))
            except asyncio.QueueFull:
                # 慢客户端丢事件而不是拖垮总线；它重连时会带 Last-Event-ID 补齐
                pass
        return eid

    def subscribe(self, last_id: int = 0):
        q: asyncio.Queue = asyncio.Queue(maxsize=256)
        with self._lock:
            replay = [item for item in self._ring if item[0] > last_id]
            self._subs.add(q)
        for item in replay:  # 断线重连补发
            try:
                q.put_nowait(item)
            except asyncio.QueueFull:
                break
        return q

    def unsubscribe(self, q: asyncio.Queue):
        with self._lock:
            self._subs.discard(q)

    @property
    def last_id(self) -> int:
        with self._lock:
            return self._seq

    def stats(self) -> dict:
        with self._lock:
            return {"subscribers": len(self._subs), "seq": self._seq,
                    "ring": len(self._ring)}


# --------------------------------------------------------------------- 存储


class ArtifactStore:
    def __init__(self, data_dir: str):
        self.data_dir = os.path.abspath(data_dir)
        self.files_dir = os.path.join(self.data_dir, "files")
        self.thumbs_dir = os.path.join(self.data_dir, "thumbs")
        os.makedirs(self.files_dir, exist_ok=True)
        os.makedirs(self.thumbs_dir, exist_ok=True)
        self.db_path = os.path.join(self.data_dir, "artifacts.db")
        self._db = sqlite3.connect(self.db_path, check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.execute("PRAGMA busy_timeout=5000")
        # 必须是 RLock，不能是 Lock：
        # get() / annotations() / _audit() 都自己加锁，而写方法在 with self._lock 里
        # 直接调它们（delete_annotation 一进来就读 annotations()）。
        # 换成普通 Lock 就是自己等自己 —— 删标注会永久卡死，HTTP 请求永远不返回。
        self._lock = threading.RLock()
        self.bus = EventBus()
        self._init_schema()

    # -------------------------------------------------------------- schema

    def _init_schema(self):
        with self._lock:
            self._db.executescript(
                """
                CREATE TABLE IF NOT EXISTS artifacts (
                    id          TEXT PRIMARY KEY,
                    run_id      TEXT,
                    agent       TEXT,
                    kind        TEXT NOT NULL,
                    title       TEXT NOT NULL,
                    sub         TEXT,
                    version     INTEGER NOT NULL DEFAULT 1,
                    parent_id   TEXT,
                    status      TEXT NOT NULL DEFAULT 'ready',
                    project     TEXT,
                    stored_path TEXT,
                    file_name   TEXT,
                    mime        TEXT,
                    size        INTEGER DEFAULT 0,
                    thumb_path  TEXT,
                    html_url    TEXT,
                    meta_json   TEXT,
                    source_json TEXT,
                    ts          TEXT,
                    updated_at  TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_art_ts ON artifacts(ts DESC);
                CREATE INDEX IF NOT EXISTS idx_art_kind ON artifacts(kind);
                CREATE INDEX IF NOT EXISTS idx_art_parent ON artifacts(parent_id);

            -- 目录 watcher 的记忆：源文件 → 上一次发布的成果 + 内容哈希。
            -- 有了它才能判断「文件变了」而不是「文件又扫到了」。
            CREATE TABLE IF NOT EXISTS watch_sources (
                path        TEXT PRIMARY KEY,
                sha1        TEXT NOT NULL,
                artifact_id TEXT NOT NULL,
                updated_at  TEXT NOT NULL
            );

                CREATE TABLE IF NOT EXISTS annotations (
                    id           TEXT PRIMARY KEY,
                    artifact_id  TEXT NOT NULL,
                    seq          INTEGER NOT NULL,
                    surface      TEXT DEFAULT 'image',
                    severity     TEXT DEFAULT 'minor',
                    body         TEXT,
                    anchor_json  TEXT,
                    status       TEXT DEFAULT 'open',
                    carried_from TEXT,
                    created_at   TEXT,
                    updated_at   TEXT,
                    author       TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_anno_art ON annotations(artifact_id, seq);

                CREATE TABLE IF NOT EXISTS audit (
                    id          INTEGER PRIMARY KEY AUTOINCREMENT,
                    ts          TEXT,
                    event       TEXT,
                    artifact_id TEXT,
                    actor       TEXT,
                    payload_json TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_audit_art ON audit(artifact_id, id);

                -- 项目室：房间 / 成员 / 明文转录。
                -- 转录 append-only：seq 在房间内递增。
                -- 幂等键防重发；投递状态单独记 room_deliveries，
                -- 重启后不重复投递，也不把「已入队」当成「已生效」。
                CREATE TABLE IF NOT EXISTS rooms (
                    id             TEXT PRIMARY KEY,
                    name           TEXT NOT NULL,
                    respond_policy TEXT NOT NULL DEFAULT 'mentions',
                    bulletin       TEXT,
                    task_id        TEXT,
                    created_at     TEXT,
                    updated_at     TEXT
                );

                CREATE TABLE IF NOT EXISTS room_members (
                    member_id    TEXT PRIMARY KEY,
                    room_id      TEXT NOT NULL,
                    display_name TEXT NOT NULL,
                    role         TEXT NOT NULL DEFAULT 'worker',
                    session_key  TEXT,
                    model        TEXT,
                    tts_engine   TEXT,
                    tts_voice    TEXT,
                    created_at   TEXT,
                    UNIQUE(room_id, display_name)
                );

                CREATE TABLE IF NOT EXISTS room_messages (
                    room_id         TEXT NOT NULL,
                    seq             INTEGER NOT NULL,
                    task_id         TEXT,
                    role            TEXT NOT NULL DEFAULT 'bot',
                    author          TEXT,
                    member_id       TEXT,
                    text            TEXT NOT NULL,
                    kind            TEXT NOT NULL DEFAULT 'text',
                    source          TEXT NOT NULL DEFAULT 'agent',
                    reply_to        INTEGER,
                    mentions_json   TEXT,
                    idempotency_key TEXT,
                    state           TEXT NOT NULL DEFAULT 'visible',
                    fingerprint     TEXT,
                    audio_path      TEXT,
                    audio_engine    TEXT,
                    audio_voice     TEXT,
                    created_at      TEXT,
                    PRIMARY KEY (room_id, seq)
                );
                CREATE INDEX IF NOT EXISTS idx_room_msg_seq
                    ON room_messages(room_id, seq);
                CREATE UNIQUE INDEX IF NOT EXISTS idx_room_msg_idem
                    ON room_messages(room_id, idempotency_key)
                    WHERE idempotency_key IS NOT NULL;

                CREATE TABLE IF NOT EXISTS room_deliveries (
                    room_id    TEXT NOT NULL,
                    msg_seq    INTEGER NOT NULL,
                    member_id  TEXT NOT NULL,
                    state      TEXT NOT NULL,
                    item_id    TEXT,
                    reason     TEXT,
                    created_at TEXT,
                    PRIMARY KEY (room_id, msg_seq, member_id)
                );
                """
            )
            self._migrate_room_voice_columns()
            self._db.commit()

    # CREATE TABLE IF NOT EXISTS 对**已存在**的表什么也不做 —— 老库不会自动
    # 长出新列，一旦代码去读 row["tts_engine"] 就直接 IndexError。
    # 所以新列必须显式 ALTER，而且要用 PRAGMA table_info 先探再改：
    # 这个迁移会被每次启动跑到，不能假设它只执行一次。
    _ROOM_COLUMN_MIGRATIONS = {
        "room_members": (("tts_engine", "TEXT"), ("tts_voice", "TEXT")),
        "room_messages": (("fingerprint", "TEXT"), ("audio_path", "TEXT"),
                          ("audio_engine", "TEXT"), ("audio_voice", "TEXT")),
    }

    def _migrate_room_voice_columns(self):
        for table, columns in self._ROOM_COLUMN_MIGRATIONS.items():
            have = {r["name"] for r in
                    self._db.execute(f"PRAGMA table_info({table})").fetchall()}
            if not have:
                continue  # 表还不存在：交给上面的 CREATE 建
            for name, decl in columns:
                if name not in have:
                    self._db.execute(
                        f"ALTER TABLE {table} ADD COLUMN {name} {decl}")
        # 指纹唯一索引在这里建，不在上面的 executescript 里：
        # 老库的 room_messages 还没有 fingerprint 列，索引先建会直接报
        # "no such column"。列补齐之后再建索引，顺序不能反。
        #
        # 建之前先清一次重复：老数据里同一个人可能已经说过两次同样的话，
        # 直接建索引会撞唯一约束、把启动搞崩。
        #
        # room_messages 的主键是 (room_id, seq) 复合主键 —— SQLite 会把它建成
        # WITHOUT ROWID 表，**没有 rowid**，所以去重只能按 seq 比：
        # 同指纹只留 seq 最小的那条（最早说的），后来的删掉。
        # 写成 MIN(rowid) 在这张表上会直接 OperationalError: no such column。
        # NULL 安全比较用 IS 而不是 =：member_id 可为空，= NULL 永远不成立。
        self._db.execute(
            """
            DELETE FROM room_messages
            WHERE fingerprint IS NOT NULL
              AND seq > (
                SELECT MIN(o.seq) FROM room_messages o
                WHERE o.room_id = room_messages.room_id
                  AND o.member_id IS room_messages.member_id
                  AND o.fingerprint = room_messages.fingerprint
              )
            """)
        self._db.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS idx_room_msg_fp
                ON room_messages(room_id, member_id, fingerprint)
            WHERE fingerprint IS NOT NULL
            """)

    def close(self):
        with self._lock:
            self._db.close()

    # -------------------------------------------------------------- 工具

    def _audit(self, event: str, artifact_id=None, actor=None, payload=None):
        with self._lock:
            cur = self._db.execute(
                "INSERT INTO audit(ts, event, artifact_id, actor, payload_json) VALUES(?,?,?,?,?)",
                (now_iso(), event, artifact_id, actor or "system", _jdump(payload)),
            )
            self._db.commit()
            return cur.lastrowid

    def audit_entries(self, artifact_id=None, limit=200) -> list:
        sql = "SELECT * FROM audit"
        args: list = []
        if artifact_id:
            sql += " WHERE artifact_id=?"
            args.append(artifact_id)
        sql += " ORDER BY id DESC LIMIT ?"
        args.append(int(limit))
        with self._lock:
            rows = self._db.execute(sql, args).fetchall()
        return [{"id": r["id"], "ts": r["ts"], "event": r["event"],
                 "artifact_id": r["artifact_id"], "actor": r["actor"],
                 "payload": _jload(r["payload_json"], {})} for r in rows]

    # -------------------------------------------------------------- 序列化

    def _row_to_artifact(self, row, with_annotations=False) -> dict:
        aid = row["id"]
        out = {
            "id": aid,
            "run_id": row["run_id"],
            "agent": row["agent"] or "pilotdeck",
            "kind": row["kind"],
            "title": row["title"],
            "sub": row["sub"] or "",
            "version": row["version"],
            "parent_id": row["parent_id"],
            "status": row["status"],
            "project": row["project"],
            "entry": {
                "thumb_url": f"/api/artifacts/{aid}/thumb" if row["thumb_path"] else None,
                "url": f"/api/artifacts/{aid}/raw" if row["stored_path"] else None,
                "html_url": row["html_url"],
                "meta": _jload(row["meta_json"], {}) or {},
            },
            "source": _jload(row["source_json"], {}) or {},
            "file_name": row["file_name"],
            "mime": row["mime"],
            "size": row["size"] or 0,
            "ts": row["ts"],
            "updated_at": row["updated_at"],
        }
        # 「能不能给人看」要在服务端就说清楚，前端别自己猜：
        #   deliverable  —— 是不是一份独立最终成果（元素截图/图标/缩略图 = false）
        #   displayable  —— 有没有真文件可显示（空文件名/0 字节/文件已不在 = false）
        # 两个都是**标记**，不是删除：历史数据一条不动，只是默认不露出来。
        src_path = (out["source"] or {}).get("path") or ""
        try:
            import artifacts_deliver
            out["deliverable"], out["deliverable_reason"] = artifacts_deliver.classify(
                row["kind"], src_path, (out["source"] or {}).get("deliverable"))
        except Exception:
            out["deliverable"], out["deliverable_reason"] = "final", ""
        has_name = bool((row["file_name"] or "").strip())
        has_file = bool(row["stored_path"]) and (row["size"] or 0) > 0
        out["displayable"] = bool(has_name and has_file)
        if not has_name:
            out["displayable_reason"] = "没有文件名，显示不出内容"
        elif not has_file:
            out["displayable_reason"] = "库里没有文件内容（0 字节或已清理）"
        out["dup_key"] = artifacts_deliver.dup_key(
            row["project"], row["file_name"], row["size"], row["mime"])

        out["open_notes"] = self._open_count(aid)
        if with_annotations:
            out["annotations"] = self.annotations(aid)
        return out

    def _open_count(self, artifact_id: str) -> int:
        with self._lock:
            row = self._db.execute(
                "SELECT COUNT(*) c FROM annotations WHERE artifact_id=? AND status='open'",
                (artifact_id,)).fetchone()
        return int(row["c"] or 0)

    def annotations(self, artifact_id: str) -> list:
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM annotations WHERE artifact_id=? ORDER BY seq", (artifact_id,)
            ).fetchall()
        out = []
        for r in rows:
            anchor = _jload(r["anchor_json"], {}) or {}
            out.append({
                "id": r["id"],
                "seq": r["seq"],
                "surface": r["surface"],
                "severity": r["severity"],
                "body": r["body"],
                "anchor": anchor,
                # rect 同时提到顶层：v0 前端与多数消费方按 n.rect 读，保留兼容
                "rect": anchor.get("rect"),
                "selector": anchor.get("selector"),
                "status": r["status"],
                "resolved": r["status"] == "resolved",
                "carried_from": r["carried_from"],
                "created_at": r["created_at"],
                "updated_at": r["updated_at"],
                "author": r["author"],
            })
        return out

    # -------------------------------------------------------------- 读

    def get(self, artifact_id: str, with_annotations=True):
        with self._lock:
            row = self._db.execute("SELECT * FROM artifacts WHERE id=?", (artifact_id,)).fetchone()
        if not row:
            return None
        return self._row_to_artifact(row, with_annotations=with_annotations)

    def list(self, kind=None, status=None, agent=None, run_id=None, unowned=False,
             limit=200, offset=0) -> list:
        """列成果。run_id 是会话归属（成果台里唯一的归属字段）。

        传 run_id 就是「只看这一个会话的成果」——归属过滤必须能在 SQL 里做，
        靠上层拿到全量再筛，既把别人的成果发到了浏览器，又分页/limit 一卡就漏。

        unowned=True 取「一条会话都挂不上」的成果。它必须是一段独立查询，而不是
        run_id=''：空归属的成果普遍很旧，混在按时间倒序取的那批里会被 limit
        整个截掉（实测 129 条空归属全在最近 400 条之外），未归属区就会永远是空的。
        """
        sql = "SELECT * FROM artifacts WHERE 1=1"
        args: list = []
        if kind and kind != "all":
            sql += " AND kind=?"
            args.append(kind)
        if status:
            sql += " AND status=?"
            args.append(status)
        if agent:
            sql += " AND agent=?"
            args.append(agent)
        if run_id:
            sql += " AND run_id=?"
            args.append(run_id)
        if unowned:
            sql += " AND (run_id IS NULL OR run_id='')"
        sql += " ORDER BY ts DESC, rowid DESC LIMIT ? OFFSET ?"
        args += [max(1, min(int(limit), 1000)), max(0, int(offset))]
        with self._lock:
            rows = self._db.execute(sql, args).fetchall()
        return [self._row_to_artifact(r) for r in rows]

    def rework_queue(self) -> list:
        """所有处于返工状态的成果（agent 唤醒时没有指定 id 就拉整队列）。"""
        return self.list(status="rework", limit=200)

    def count(self, kind=None, status=None) -> int:
        sql = "SELECT COUNT(*) c FROM artifacts WHERE 1=1"
        args: list = []
        if kind and kind != "all":
            sql += " AND kind=?"
            args.append(kind)
        if status:
            sql += " AND status=?"
            args.append(status)
        with self._lock:
            row = self._db.execute(sql, args).fetchone()
        return int(row["c"] or 0)

    def agent_counts(self) -> list:
        """按 agent 归拢的成果数（M4 多 agent 同流，前端筛选条用）。"""
        with self._lock:
            rows = self._db.execute(
                "SELECT agent, COUNT(*) c FROM artifacts GROUP BY agent ORDER BY c DESC"
            ).fetchall()
        return [{"agent": r["agent"] or "pilotdeck", "count": int(r["c"] or 0)} for r in rows]

    def chain(self, artifact_id: str) -> list:
        """版本链：向上找到根，再向下展开到叶（M3 版本对比用）。"""
        cur = artifact_id
        seen = set()
        up = []
        while cur and cur not in seen:
            seen.add(cur)
            with self._lock:
                row = self._db.execute("SELECT * FROM artifacts WHERE id=?", (cur,)).fetchone()
            if not row:
                break
            up.append(self._row_to_artifact(row, with_annotations=True))
            cur = row["parent_id"]
        chain = list(reversed(up))
        root = chain[0]["id"] if chain else artifact_id
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM artifacts WHERE id=? OR parent_id=? ORDER BY version, ts",
                (root, root)).fetchall()
        kids = [self._row_to_artifact(r, with_annotations=True) for r in rows]
        kids.sort(key=lambda a: (a["version"], a["ts"]))
        return kids

    # -------------------------------------------------------------- 写

    def create(self, payload: dict) -> dict:
        """登记成果。payload 见交接文档 §5 / §6.1。

        带 parent_id 时即为「新版本」：自动继承父版本未解决的标注（carried_from 记来源）。
        """
        p = dict(payload or {})
        kind = (p.get("kind") or "image").strip()
        if kind not in KINDS:
            raise ValueError(f"未知 kind: {kind}")
        title = (p.get("title") or "未命名成果").strip()
        parent_id = p.get("parent_id") or None
        now = now_iso()

        aid = p.get("id") or new_artifact_id()
        if self.get(aid, with_annotations=False):
            raise ValueError(f"成果已存在: {aid}")

        version = 1
        inherited: list = []
        if parent_id:
            parent = self.get(parent_id, with_annotations=True)
            if not parent:
                raise ValueError(f"父版本不存在: {parent_id}")
            with self._lock:
                row = self._db.execute(
                    "SELECT MAX(version) m FROM artifacts WHERE id=? OR parent_id=?",
                    (parent_id, parent_id)).fetchone()
            version = int((row["m"] or parent["version"]) or 1) + 1
            inherited = [n for n in parent["annotations"] if n["status"] == "open"]

        status = p.get("status") or ("pending" if p.get("needs_materialize", True) else "ready")
        if status not in STATUSES:
            raise ValueError(f"未知 status: {status}")

        source = {
            "tool": p.get("tool") or "publish_artifact",
            "path": p.get("path") or p.get("file_path") or "",
            "notes": p.get("notes") or "",
        }
        meta = dict(p.get("meta") or {})
        if p.get("project"):
            meta["project"] = p["project"]

        with self._lock:
            self._db.execute(
                """INSERT INTO artifacts
                   (id, run_id, agent, kind, title, sub, version, parent_id, status, project,
                    stored_path, file_name, mime, size, thumb_path, html_url,
                    meta_json, source_json, ts, updated_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (aid, p.get("run_id"), p.get("agent") or "pilotdeck", kind, title,
                 p.get("sub") or "", version, parent_id, status, p.get("project") or "",
                 p.get("stored_path") or "", p.get("file_name") or "", p.get("mime") or "",
                 int(p.get("size") or 0), p.get("thumb_path") or "", p.get("html_url") or "",
                 _jdump(meta), _jdump(source), now, now),
            )
            # 标注继承：新版本自带父版本未解决的意见，seq 重新编号
            seq = 0
            for n in inherited:
                seq += 1
                self._db.execute(
                    """INSERT INTO annotations
                       (id, artifact_id, seq, surface, severity, body, anchor_json,
                        status, carried_from, created_at, updated_at, author)
                       VALUES (?,?,?,?,?,?,?,'open',?,?,?,?)""",
                    (self._new_note_id(aid, seq), aid, seq, n.get("surface") or "image",
                     n.get("severity") or "minor", n.get("body") or "", _jdump(n.get("anchor")),
                     n.get("id"), now, now, n.get("author") or "inherit"),
                )
            self._db.commit()

        self._audit("artifact.created", aid, p.get("agent"),
                    {"kind": kind, "title": title, "version": version,
                     "parent_id": parent_id, "inherited": len(inherited)})
        art = self.get(aid, with_annotations=True)
        self.bus.publish("artifact.added", {"artifact": art})
        if inherited:
            self.bus.publish("annotation.inherited",
                             {"artifact_id": aid, "count": len(inherited),
                              "from": parent_id})
        return art

    def _new_note_id(self, artifact_id: str, seq: int) -> str:
        return f"{artifact_id}-n{seq}"

    def add_annotation(self, artifact_id: str, payload: dict) -> dict:
        art = self.get(artifact_id, with_annotations=False)
        if not art:
            raise KeyError(artifact_id)
        p = dict(payload or {})
        severity = p.get("severity") or "minor"
        if severity not in SEVERITIES:
            raise ValueError(f"未知 severity: {severity}")
        surface = p.get("surface") or art["kind"] if art["kind"] in SURFACES else "image"
        anchor = p.get("anchor")
        if not isinstance(anchor, dict):
            anchor = {}
        rect = p.get("rect") or anchor.get("rect")
        if rect:
            anchor["rect"] = _norm_rect(rect)          # 归一化，容错越界值
        if p.get("selector"):
            anchor["selector"] = p["selector"]
        # 视频标注要能记「第几个画面时间点」：t 是秒，frame 是帧号。
        # 帧号只在调用方真的知道帧率时才给 —— 服务端不从秒数硬凑一个。
        if p.get("t") is not None or anchor.get("t") is not None:
            import artifacts_deliver
            t = p.get("t") if p.get("t") is not None else anchor.get("t")
            fps = p.get("fps") or anchor.get("fps")
            got = artifacts_deliver.anchor_time(t, fps)
            anchor.pop("t", None)
            anchor.pop("fps", None)
            if got:
                anchor["t"] = got["t"]
                if "frame" in got:
                    anchor["frame"] = got["frame"]
        elif p.get("frame") is not None and p.get("fps"):
            # 只给了帧号+帧率：换算回秒，两边对得上
            try:
                fps = float(p["fps"])
                if fps > 0:
                    anchor["t"] = round(float(p["frame"]) / fps, 3)
                    anchor["frame"] = int(p["frame"])
            except (TypeError, ValueError, ZeroDivisionError):
                pass
        if p.get("part") is not None:
            anchor["part"] = p["part"]
        body = (p.get("body") or "").strip()
        if not body:
            raise ValueError("标注内容不能为空")

        now = now_iso()
        with self._lock:
            row = self._db.execute(
                "SELECT COALESCE(MAX(seq),0) s FROM annotations WHERE artifact_id=?",
                (artifact_id,)).fetchone()
            seq = int(row["s"] or 0) + 1
            nid = self._new_note_id(artifact_id, seq)
            self._db.execute(
                """INSERT INTO annotations
                   (id, artifact_id, seq, surface, severity, body, anchor_json, status,
                    carried_from, created_at, updated_at, author)
                   VALUES (?,?,?,?,?,?,?,'open',?,?,?,?)""",
                (nid, artifact_id, seq, surface, severity, body, _jdump(anchor),
                 p.get("carried_from"), now, now, p.get("author") or "reviewer"),
            )
            self._db.commit()

        self._audit("annotation.added", artifact_id, p.get("author"),
                    {"note_id": nid, "seq": seq, "severity": severity, "body": body})
        note = next(n for n in self.annotations(artifact_id) if n["id"] == nid)
        self.bus.publish("annotation.added",
                         {"artifact_id": artifact_id, "annotation": note})
        return note

    def update_annotation(self, artifact_id: str, note_id: str, patch: dict) -> dict:
        rows = {n["id"]: n for n in self.annotations(artifact_id)}
        if note_id not in rows:
            raise KeyError(note_id)
        old = rows[note_id]
        p = dict(patch or {})
        body = p.get("body", old["body"])
        severity = p.get("severity", old["severity"])
        if severity not in SEVERITIES:
            raise ValueError(f"未知 severity: {severity}")
        status = p.get("status", old["status"])
        if status not in ("open", "resolved"):
            raise ValueError(f"未知标注状态: {status}")
        anchor = p.get("anchor", old["anchor"]) or {}
        if p.get("rect"):
            anchor = dict(anchor)
            anchor["rect"] = _norm_rect(p["rect"])
        now = now_iso()
        with self._lock:
            self._db.execute(
                """UPDATE annotations SET body=?, severity=?, status=?, anchor_json=?, updated_at=?
                   WHERE id=? AND artifact_id=?""",
                (body, severity, status, _jdump(anchor), now, note_id, artifact_id),
            )
            self._db.commit()
        self._audit("annotation.updated", artifact_id, p.get("author") or "reviewer",
                    {"note_id": note_id, "from": old["status"], "to": status,
                     "severity": severity, "body": body})
        note = next(n for n in self.annotations(artifact_id) if n["id"] == note_id)
        self.bus.publish("annotation.updated",
                         {"artifact_id": artifact_id, "annotation": note})
        return note

    def delete_annotation(self, artifact_id: str, note_id: str, *, actor="reviewer") -> dict:
        """删掉一条标注。

        为什么要真删而不是「标记已忽略」：人框错了位置是常事，只留一条 resolved 的
        意见会让新版本一直继承它（继承只取 open 的，但如果只改 status 不行），
        而且返工单里会一直挂着一条没人要的条目。
        删完会把剩下的标注重新编号 seq=1..N —— seq 是给人看的序号，
        留空洞（1,2,4）会让画面上的气泡和列表对不上。
        """
        with self._lock:
            rows = {n["id"]: n for n in self.annotations(artifact_id)}
            if note_id not in rows:
                raise KeyError(note_id)
            old = rows[note_id]
            self._db.execute("DELETE FROM annotations WHERE id=? AND artifact_id=?",
                             (note_id, artifact_id))
            rest = sorted((n for n in rows.values() if n["id"] != note_id),
                          key=lambda n: n["seq"])
            now = now_iso()
            # 先挪到临时负数 id，再落到最终 id：id 是主键，直接改会和未改的行撞车
            renames: dict = {}
            for idx, n in enumerate(rest, start=1):
                if n["id"] == self._new_note_id(artifact_id, idx):
                    continue
                tmp = self._new_note_id(artifact_id, -idx)
                self._db.execute("UPDATE annotations SET id=?, seq=?, updated_at=? WHERE id=?",
                                 (tmp, idx, now, n["id"]))
                renames[n["id"]] = self._new_note_id(artifact_id, idx)
            for old_id, new_id in renames.items():
                self._db.execute("UPDATE annotations SET id=? WHERE id=?", (new_id, old_id))
                # 下一版继承时记的是父版本的 id；父版本重编号后要把引用一起改，
                # 否则那条「由哪条意见继承来的」会指向一个不存在的 id
                self._db.execute(
                    "UPDATE annotations SET carried_from=? WHERE carried_from=?", (new_id, old_id))
            self._db.commit()
        self._audit("annotation.deleted", artifact_id, actor,
                    {"note_id": note_id, "seq": old["seq"], "body": old["body"]})
        notes = self.annotations(artifact_id)
        self.bus.publish("annotation.deleted",
                         {"artifact_id": artifact_id, "annotation_id": note_id,
                          "annotations": notes})
        return {"artifact_id": artifact_id, "deleted": note_id, "annotations": notes}

    def watch_lookup(self, path: str) -> dict:
        """上次这个源文件发布成了哪个成果（没有则 None）。"""
        with self._lock:
            row = self._db.execute(
                "SELECT path, sha1, artifact_id, updated_at FROM watch_sources WHERE path=?",
                (path,)).fetchone()
        return dict(row) if row else None

    def watch_remember(self, path: str, sha1: str, artifact_id: str) -> None:
        with self._lock:
            self._db.execute(
                """INSERT INTO watch_sources(path, sha1, artifact_id, updated_at)
                   VALUES(?,?,?,?)
                   ON CONFLICT(path) DO UPDATE SET
                     sha1=excluded.sha1, artifact_id=excluded.artifact_id,
                     updated_at=excluded.updated_at""",
                (path, sha1, artifact_id, now_iso()))
            self._db.commit()

    def reanchor(self, artifact_id: str, rects: dict, *, actor="system") -> dict:
        """按重新量到的 rect 更新标注锚点（页面返工改版后调用）。

        rects 的键是 selector（缺图即"元素没了"）。找不到的会标 reanchor=missing
        而不是静默留着旧坐标 —— 让人看见"这条意见对应的元素被删了"。
        """
        rects = rects or {}
        notes = self.annotations(artifact_id)
        moved, missing, kept = [], [], []
        now = now_iso()
        with self._lock:
            for n in notes:
                sel = (n.get("anchor") or {}).get("selector")
                if not sel:
                    kept.append(n["id"])
                    continue
                anchor = dict(n["anchor"] or {})
                old_rect = anchor.get("rect") or {}
                if sel in rects:
                    new_rect = _norm_rect(rects[sel])
                    anchor["rect"] = new_rect
                    anchor["reanchor"] = "moved"
                    anchor["reanchored_at"] = now
                    moved.append(n["id"])
                else:
                    anchor["reanchor"] = "missing"
                    anchor["reanchored_at"] = now
                    missing.append(n["id"])
                if anchor.get("rect") == old_rect and anchor.get("reanchor") == "kept":
                    continue
                self._db.execute(
                    "UPDATE annotations SET anchor_json=?, updated_at=? WHERE id=? AND artifact_id=?",
                    (_jdump(anchor), now, n["id"], artifact_id))
            self._db.commit()
        if moved or missing:
            self._audit("annotation.reanchor", artifact_id, actor,
                        {"moved": moved, "missing": missing, "kept": kept})
            for n in self.annotations(artifact_id):
                if n["id"] in moved or n["id"] in missing:
                    self.bus.publish("annotation.updated",
                                     {"artifact_id": artifact_id, "annotation": n})
        return {"moved": moved, "missing": missing, "kept": kept}

    def set_status(self, artifact_id: str, status: str, actor=None, note="", force=False) -> dict:
        if status not in STATUSES:
            raise ValueError(f"未知 status: {status}")
        art = self.get(artifact_id, with_annotations=False)
        if not art:
            raise KeyError(artifact_id)
        old = art["status"]
        if old == status:
            return art
        allowed = ALLOWED_TRANSITIONS.get(old, set())
        if status not in allowed and not force:
            raise ValueError(f"非法状态流转 {old} → {status}（允许: {sorted(allowed)}）")
        now = now_iso()
        with self._lock:
            self._db.execute("UPDATE artifacts SET status=?, updated_at=? WHERE id=?",
                             (status, now, artifact_id))
            self._db.commit()
        self._audit("artifact.status", artifact_id, actor,
                    {"from": old, "to": status, "note": note})
        art = self.get(artifact_id, with_annotations=False)
        self.bus.publish("artifact.status",
                         {"artifact_id": artifact_id, "from": old, "to": status, "note": note})
        return art

    def dispatch(self, artifact_id: str, actor=None, note="") -> dict:
        """提交返工：状态置 rework，并把未解决标注整理成返工清单返回。"""
        art = self.set_status(artifact_id, "rework", actor=actor, note=note, force=True)
        payload = self.feedback(artifact_id, "open")
        self._audit("artifact.dispatch", artifact_id, actor,
                    {"notes": len(payload), "note": note})
        self.bus.publish("artifact.dispatched",
                         {"artifact_id": artifact_id, "notes": len(payload)})
        return {"artifact": art, "feedback": payload}

    def feedback(self, artifact_id: str, status: str = "open") -> list:
        want = "resolved" if status in ("resolved", "done") else "open"
        return [n for n in self.annotations(artifact_id) if n["status"] == want]

    def materialize_done(self, artifact_id: str, *, thumb_path=None, mime=None,
                         meta=None, error=None, status=None) -> dict:
        """物化队列回调：写缩略图/元信息并把骨架卡推进到 ready。"""
        now = now_iso()
        with self._lock:
            row = self._db.execute("SELECT * FROM artifacts WHERE id=?", (artifact_id,)).fetchone()
            if not row:
                raise KeyError(artifact_id)
            old_meta = _jload(row["meta_json"], {}) or {}
            if meta:
                old_meta.update(meta)
            old_meta["materialized"] = not error
            if error:
                old_meta["materialize_error"] = str(error)[:300]
            self._db.execute(
                """UPDATE artifacts SET thumb_path=COALESCE(?, thumb_path), mime=COALESCE(?, mime),
                   meta_json=?, updated_at=? WHERE id=?""",
                (thumb_path, mime, _jdump(old_meta), now, artifact_id),
            )
            self._db.commit()
        self._audit("artifact.materialized", artifact_id, "system",
                    {"thumb": bool(thumb_path), "error": error})
        art = self.get(artifact_id, with_annotations=False)
        # 状态推进必须与「有没有出错」无关。
        #
        # 原来这里是 `if error is None and status:` —— 物化失败时状态就永远不推进，
        # 成果永久停在 pending：缩略图是占位图、正文拿不到，看起来就像成果丢了。
        # 真实库上因此积压了 541 条（全是 queue full 触发的 _fail）。
        #
        # 失败也要推进到 ready：骨架卡最伤体感，而「物化失败」这个事实已经
        # 写在 meta.materialize_error 里了，页面据此提示用户，不该靠状态挂着。
        if status:
            try:
                art = self.set_status(artifact_id, status, actor="system",
                                      note="materialized" if error is None else "materialize_failed")
            except ValueError:
                # 状态机不允许这个流转（已被人改成别的状态）时不要掩盖它：
                # 记一笔，别让这条成果继续挂在 pending 上装死。
                try:
                    self.merge_meta(artifact_id, {"materialize_error": str(error)[:300]})
                except Exception:
                    pass
        self.bus.publish("artifact.ready", {"artifact": art, "error": error})
        return art

    def attach_file(self, artifact_id: str, stored_path: str, file_name: str,
                    mime: str = "", size: int = 0, html_url: str = ""):
        with self._lock:
            self._db.execute(
                """UPDATE artifacts SET stored_path=?, file_name=?, mime=?, size=?,
                   html_url=COALESCE(NULLIF(?,''), html_url), updated_at=? WHERE id=?""",
                (stored_path, file_name, mime, int(size), html_url, now_iso(), artifact_id),
            )
            self._db.commit()

    # ---------------------------------------------- 成果台内就地编辑 / 部件 / 应用返工

    def patch_meta(self, artifact_id: str, patch: dict, *, event="artifact.updated",
                   actor: str = "reviewer", size: int | None = None,
                   bump: bool = True) -> dict:
        """只改 meta_json（可带 size），不碰版本链。

        用于三件事：评审在成果台里手工改了文本、发布时带进来的部件树、
        「应用返工」的落点记录。它们都不该把成果顶成新版本 —— 新版本只由
        agent 重新 publish 产生，否则版本链会被人肉编辑冲垮。
        """
        now = now_iso()
        with self._lock:
            row = self._db.execute("SELECT * FROM artifacts WHERE id=?",
                                   (artifact_id,)).fetchone()
            if not row:
                raise KeyError(artifact_id)
            meta = _jload(row["meta_json"], {}) or {}
            meta.update(patch or {})
            if size is not None:
                self._db.execute(
                    "UPDATE artifacts SET meta_json=?, size=?, updated_at=? WHERE id=?",
                    (_jdump(meta), int(size), now, artifact_id))
            else:
                self._db.execute("UPDATE artifacts SET meta_json=?, updated_at=? WHERE id=?",
                                 (_jdump(meta), now, artifact_id))
            self._db.commit()
        self._audit(event, artifact_id, actor, {"meta_keys": sorted((patch or {}).keys())})
        art = self.get(artifact_id, with_annotations=False)
        self.bus.publish(event, {"artifact": art})
        return art

    def record_apply(self, artifact_id: str, payload: dict, actor: str = "reviewer") -> dict:
        """记一笔「应用 AI 修改」的落点：项目目录 + 会话 + 通道成败。

        写进 meta.apply_history 而不是新建表 —— 审查看的是成果本身，
        返工历史挂成果上才有意义。
        """
        with self._lock:
            row = self._db.execute("SELECT meta_json FROM artifacts WHERE id=?",
                                   (artifact_id,)).fetchone()
            if not row:
                raise KeyError(artifact_id)
            meta = _jload(row["meta_json"], {}) or {}
            hist = meta.get("apply_history")
            if not isinstance(hist, list):
                hist = []
            hist.insert(0, dict(payload or {}, at=now_iso(), by=actor))
            meta["apply_history"] = hist[:50]
            self._db.execute("UPDATE artifacts SET meta_json=?, updated_at=? WHERE id=?",
                             (_jdump(meta), now_iso(), artifact_id))
            self._db.commit()
        self._audit("artifact.applied", artifact_id, actor, payload or {})
        art = self.get(artifact_id, with_annotations=False)
        self.bus.publish("artifact.applied", {"artifact": art, "apply": payload or {}})
        return art
    def merge_meta(self, artifact_id: str, extra: dict) -> bool:
        """往成果的 entry.meta 里补字段（只补不覆盖已有键）。返回是否真的改了。

        用来事后补探测结果：老成果物化时没有 fps，现在探到了就补进去，
        不必把整条成果重新物化一遍。
        """
        extra = {k: v for k, v in (extra or {}).items() if v not in (None, "")}
        if not extra:
            return False
        with self._lock:
            row = self._db.execute(
                "SELECT meta_json FROM artifacts WHERE id=?", (artifact_id,)).fetchone()
            if not row:
                return False
            meta = _jload(row["meta_json"], {}) or {}
            if all(meta.get(k) == v for k, v in extra.items()):
                return False
            meta.update(extra)
            self._db.execute("UPDATE artifacts SET meta_json=? WHERE id=?",
                             (json.dumps(meta, ensure_ascii=False), artifact_id))
        return True

    def force_status(self, artifact_id: str, status: str, actor=None, note="") -> dict:
        """绕开状态机直接改状态（只给「不能一直挂着」的最后兜底用）。

        正常流转走 set_status：它会校验合法性并记账。这里是给
        「物化失败后连 set_status 都失败」兜底的 —— 宁可状态跳得不合规，
        也不能让一条成果永远停在 pending 装死。

        谁改了状态一定要留痕：这是绕过了状态机，必须能在审计里看见。
        """
        if status not in STATUSES:
            raise ValueError(f"未知 status: {status}")
        now = now_iso()
        with self._lock:
            row = self._db.execute("SELECT status FROM artifacts WHERE id=?",
                                   (artifact_id,)).fetchone()
            if not row:
                raise KeyError(artifact_id)
            old = row["status"]
            if old == status:
                return self.get(artifact_id, with_annotations=False)
            self._db.execute("UPDATE artifacts SET status=?, updated_at=? WHERE id=?",
                             (status, now, artifact_id))
            self._db.commit()
        self._audit("artifact.status", artifact_id, actor or "system",
                    {"from": old, "to": status, "note": note, "forced": True})
        art = self.get(artifact_id, with_annotations=False)
        self.bus.publish("artifact.status",
                         {"artifact_id": artifact_id, "from": old, "to": status, "note": note})
        return art

    def stored_path_of(self, artifact_id: str) -> str:
        """落盘文件绝对路径（没有文件则空串）。"""
        with self._lock:
            row = self._db.execute(
                "SELECT stored_path FROM artifacts WHERE id=?", (artifact_id,)).fetchone()
        return (row["stored_path"] or "") if row else ""

    def thumb_path_of(self, artifact_id: str) -> str:
        """缩略图路径。占位图是 SVG 而非 PNG，别按扩展名猜类型。"""
        with self._lock:
            row = self._db.execute(
                "SELECT thumb_path FROM artifacts WHERE id=?", (artifact_id,)).fetchone()
        return (row["thumb_path"] or "") if row else ""

    # -------------------------------------------------------------- 项目室
    # 房间 = 一条 append-only 明文转录 + 一组可 @ 寻址的成员。
    # 成员对应 PilotV 会话（session_key），投递走 gateway 的 steer/submit。
    # 明文由发言者自己盖章（post_room_message），这里只管路由与记账。

    def create_room(self, payload: dict) -> dict:
        p = dict(payload or {})
        name = (p.get("name") or "").strip()
        if not name:
            raise ValueError("房间名不能为空")
        policy = p.get("respond_policy") or "mentions"
        if policy not in ROOM_POLICIES:
            raise ValueError(f"未知 respond_policy: {policy}")
        rid = p.get("id") or f"room_{uuid.uuid4().hex[:12]}"
        ts = now_iso()
        with self._lock:
            self._db.execute(
                "INSERT INTO rooms (id,name,respond_policy,bulletin,task_id,created_at,updated_at)"
                " VALUES (?,?,?,?,?,?,?)",
                (rid, name, policy, p.get("bulletin"), p.get("task_id"), ts, ts))
            self._db.commit()
        self._audit("room.created", artifact_id=rid, actor=p.get("actor") or name,
                    payload={"name": name, "respond_policy": policy})
        return self.get_room(rid)

    def list_rooms(self) -> list:
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM rooms ORDER BY created_at DESC").fetchall()
        return [self._row_to_room(r) for r in rows]

    def get_room(self, room_id: str):
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM rooms WHERE id=?", (room_id,)).fetchone()
        if not row:
            return None
        room = self._row_to_room(row)
        room["members"] = self.list_room_members(room_id)
        return room

    def add_room_member(self, room_id: str, payload: dict) -> dict:
        if not self.get_room(room_id):
            raise KeyError(room_id)
        p = dict(payload or {})
        name = (p.get("display_name") or "").strip()
        if not name:
            raise ValueError("display_name 不能为空")
        role = p.get("role") or "worker"
        if role not in ROOM_ROLES:
            raise ValueError(f"未知 role: {role}")
        session_key = (p.get("session_key") or "").strip() or None
        # worker / reviewer 必须各自绑定一个独立的会话。
        # 共用一个会话就分不清「谁在说话」，而且投递状态会互相覆盖，
        # 所以在存储层就拒掉，而不是等到编排器那里才发现。
        if role in ROOM_NEEDS_SESSION and not session_key:
            raise ValueError(f"{role} 成员必须给一个自己的 session_key")
        mid = p.get("member_id") or f"m_{uuid.uuid4().hex[:10]}"
        ts = now_iso()
        with self._lock:
            dup = self._db.execute(
                "SELECT member_id FROM room_members WHERE room_id=? AND display_name=?",
                (room_id, name)).fetchone()
            if dup:
                raise ValueError(f"成员已存在: {name}")
            if session_key:
                same = self._db.execute(
                    "SELECT display_name FROM room_members"
                    " WHERE room_id=? AND session_key=?",
                    (room_id, session_key)).fetchone()
                if same:
                    raise ValueError(
                        f"session_key 已被成员「{same['display_name']}」占用，"
                        "每个成员要用自己的会话")
            self._db.execute(
                "INSERT INTO room_members"
                " (member_id,room_id,display_name,role,session_key,model,"
                " tts_engine,tts_voice,created_at)"
                " VALUES (?,?,?,?,?,?,?,?,?)",
                (mid, room_id, name, role, session_key, p.get("model"),
                 (p.get("tts_engine") or "").strip() or None,
                 (p.get("tts_voice") or "").strip() or None, ts))
            self._db.commit()
        self._audit("room.member_added", artifact_id=room_id, actor=name,
                    payload={"member_id": mid, "role": role})
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM room_members WHERE member_id=?", (mid,)).fetchone()
        return self._row_to_member(row)

    def update_room_member(self, room_id: str, member_id: str, payload: dict) -> dict:
        """改成员（换会话、换角色、改名）。会话仍然必须是自己独占的。"""
        if not self.get_room(room_id):
            raise KeyError(room_id)
        p = dict(payload or {})
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM room_members WHERE room_id=? AND member_id=?",
                (room_id, member_id)).fetchone()
            if not row:
                raise KeyError(member_id)
            name = (p.get("display_name") or row["display_name"]).strip()
            role = p.get("role") or row["role"]
            if role not in ROOM_ROLES:
                raise ValueError(f"未知 role: {role}")
            session_key = p.get("session_key")
            session_key = (session_key if session_key is not None else row["session_key"])
            session_key = (session_key or "").strip() or None
            if role in ROOM_NEEDS_SESSION and not session_key:
                raise ValueError(f"{role} 成员必须给一个自己的 session_key")
            other = self._db.execute(
                "SELECT display_name FROM room_members"
                " WHERE room_id=? AND session_key=? AND member_id<>?",
                (room_id, session_key, member_id)).fetchone()
            if session_key and other:
                raise ValueError(
                    f"session_key 已被成员「{other['display_name']}」占用，"
                    "每个成员要用自己的会话")
            dup = self._db.execute(
                "SELECT member_id FROM room_members"
                " WHERE room_id=? AND display_name=? AND member_id<>?",
                (room_id, name, member_id)).fetchone()
            if dup:
                raise ValueError(f"成员已存在: {name}")
            self._db.execute(
                "UPDATE room_members SET display_name=?, role=?, session_key=?, model=?,"
                " tts_engine=?, tts_voice=?"
                " WHERE room_id=? AND member_id=?",
                (name, role, session_key, p.get("model", row["model"]),
                 p.get("tts_engine", row["tts_engine"]),
                 p.get("tts_voice", row["tts_voice"]),
                 room_id, member_id))
            self._db.commit()
            out = self._db.execute(
                "SELECT * FROM room_members WHERE member_id=?", (member_id,)).fetchone()
        self._audit("room.member_updated", artifact_id=room_id, actor=name,
                    payload={"member_id": member_id, "role": role})
        return self._row_to_member(out)

    def remove_room_member(self, room_id: str, member_id: str) -> bool:
        """移除成员。已发的消息留在转录里（append-only，不追溯）。"""
        if not self.get_room(room_id):
            raise KeyError(room_id)
        with self._lock:
            row = self._db.execute(
                "SELECT display_name FROM room_members WHERE room_id=? AND member_id=?",
                (room_id, member_id)).fetchone()
            if not row:
                return False
            self._db.execute(
                "DELETE FROM room_members WHERE room_id=? AND member_id=?",
                (room_id, member_id))
            self._db.commit()
        self._audit("room.member_removed", artifact_id=room_id,
                    actor=row["display_name"], payload={"member_id": member_id})
        return True

    def update_room(self, room_id: str, payload: dict) -> dict:
        """改房间设置（目前是 respond_policy / bulletin / task_id / name）。"""
        if not self.get_room(room_id):
            raise KeyError(room_id)
        p = dict(payload or {})
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM rooms WHERE id=?", (room_id,)).fetchone()
            policy = p.get("respond_policy")
            if policy is not None and policy not in ROOM_POLICIES:
                raise ValueError(f"未知 respond_policy: {policy}")
            name = (p.get("name") or row["name"]).strip()
            if not name:
                raise ValueError("房间名不能为空")
            bulletin = p.get("bulletin", row["bulletin"])
            task_id = p.get("task_id", row["task_id"])
            self._db.execute(
                "UPDATE rooms SET name=?, respond_policy=?, bulletin=?, task_id=?,"
                " updated_at=? WHERE id=?",
                (name, policy or row["respond_policy"], bulletin, task_id,
                 now_iso(), room_id))
            self._db.commit()
        self._audit("room.updated", artifact_id=room_id, actor=name,
                    payload={"respond_policy": policy or row["respond_policy"]})
        return self.get_room(room_id)

    def list_room_members(self, room_id: str) -> list:
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM room_members WHERE room_id=? ORDER BY created_at",
                (room_id,)).fetchall()
        return [self._row_to_member(r) for r in rows]

    def find_member(self, room_id: str, name: str):
        """按显示名找成员（@ 寻址用）。找不到返回 None。"""
        want = (name or "").strip().lstrip("@")
        if not want:
            return None
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM room_members WHERE room_id=? AND display_name=?",
                (room_id, want)).fetchone()
        return self._row_to_member(row) if row else None

    def post_room_message(self, room_id: str, payload: dict):
        """落一条明文消息，返回 (message, created)。

        created=False 有两种命中，都在返回的 message 里能看出来：
          · 幂等键命中（idem_hit=True）—— 同一封信重发一次，正常重试语义
          · 内容指纹命中（dup_hit=True）—— 这个成员已经说过同样的话，
            原消息原样返回，**不写库、不发事件**。这就是「不重复自己的内容」
            在存储层的硬保证：不依赖模型自觉。
        """
        room = self.get_room(room_id)
        if not room:
            raise KeyError(room_id)
        p = dict(payload or {})
        text = (p.get("text") or "").strip()
        if not text:
            raise ValueError("消息正文不能为空")
        role = p.get("role") or "bot"
        if role not in ("user", "bot"):
            raise ValueError(f"未知 role: {role}")
        kind = p.get("kind") or "text"
        if kind not in ROOM_KINDS:
            raise ValueError(f"未知 kind: {kind}")
        idem = p.get("idempotency_key") or None
        member_id = p.get("member_id") or None
        author = p.get("author") or None
        if member_id and not author:
            with self._lock:
                row = self._db.execute(
                    "SELECT display_name FROM room_members WHERE member_id=?",
                    (member_id,)).fetchone()
            if row:
                author = row["display_name"]
        elif not author:
            author = p.get("author")
        mentions = p.get("mentions")
        if mentions is None:
            mentions = self._auto_mentions(room_id, text)
        elif isinstance(mentions, str):
            mentions = [mentions]
        else:
            mentions = [str(m) for m in mentions]
        if idem:
            with self._lock:
                row = self._db.execute(
                    "SELECT * FROM room_messages WHERE room_id=? AND idempotency_key=?",
                    (room_id, idem)).fetchone()
            if row:
                msg = self._row_to_message(row)
                msg["idem_hit"] = True
                return msg, False
        # 指纹去重只对「有身份」的发言者做：匿名消息（member_id 为空）
        # 每次都算新发言，否则人工随手打两句同样的话就会被吞掉。
        # 调用方显式传 dedupe=False 可以关掉（例如要故意发一条重复强调）。
        fingerprint = None
        if member_id and p.get("dedupe", True):
            fingerprint = message_fingerprint(text) or None
            if fingerprint:
                with self._lock:
                    row = self._db.execute(
                        "SELECT * FROM room_messages"
                        " WHERE room_id=? AND member_id=? AND fingerprint=?",
                        (room_id, member_id, fingerprint)).fetchone()
                if row:
                    msg = self._row_to_message(row)
                    msg["dup_hit"] = True
                    msg["duplicate_of_seq"] = row["seq"]
                    return msg, False
        ts = now_iso()
        with self._lock:
            seq = int(self._db.execute(
                "SELECT COALESCE(MAX(seq),0)+1 FROM room_messages WHERE room_id=?",
                (room_id,)).fetchone()[0] or 1)
            try:
                self._db.execute(
                    "INSERT INTO room_messages (room_id,seq,task_id,role,author,member_id,"
                    "text,kind,source,reply_to,mentions_json,idempotency_key,state,"
                    "fingerprint,audio_path,audio_engine,audio_voice,created_at)"
                    " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (room_id, seq, p.get("task_id") or room.get("task_id"), role, author,
                     member_id, text, kind, p.get("source") or "agent", p.get("reply_to"),
                     _jdump(mentions), idem, p.get("state") or "visible", fingerprint,
                     (p.get("audio_path") or "").strip() or None,
                     (p.get("audio_engine") or "").strip() or None,
                     (p.get("audio_voice") or "").strip() or None, ts))
            except sqlite3.IntegrityError as exc:
                # 唯一索引撞了：并发下两个请求同时插同一指纹，
                # 后到的那个退化成「已存在」，而不是把整个请求打成 500。
                if "idx_room_msg_fp" not in str(exc) and "UNIQUE" not in str(exc).upper():
                    raise
                with self._lock:
                    row = self._db.execute(
                        "SELECT * FROM room_messages"
                        " WHERE room_id=? AND member_id=? AND fingerprint=?",
                        (room_id, member_id, fingerprint)).fetchone()
                msg = self._row_to_message(row)
                msg["dup_hit"] = True
                msg["duplicate_of_seq"] = row["seq"]
                return msg, False
            self._db.commit()
            row = self._db.execute(
                "SELECT * FROM room_messages WHERE room_id=? AND seq=?",
                (room_id, seq)).fetchone()
        msg = self._row_to_message(row)
        self._audit("room.message", artifact_id=room_id, actor=author or role,
                    payload={"seq": msg["seq"], "kind": kind, "mentions": mentions,
                             "fingerprint": fingerprint})
        self.bus.publish("room.message", {"room_id": room_id, "message": msg})
        return msg, True

    def member_speech_history(self, room_id: str, member_id: str,
                              limit: int = 12) -> list:
        """某个成员在房间里说过的话（新的在前）。

        给编排器用：投递指令里带上「你此前说过」，模型才有依据避免重复。
        只取正文，不带 mentions / 投递状态 —— 这段是要塞进 prompt 的，
        越干净越省 token。
        """
        with self._lock:
            rows = self._db.execute(
                "SELECT seq, text, created_at FROM room_messages"
                " WHERE room_id=? AND member_id=? ORDER BY seq DESC LIMIT ?",
                (room_id, member_id, int(limit or 12))).fetchall()
        return [{"seq": r["seq"], "text": r["text"], "created_at": r["created_at"]}
                for r in rows]

    def room_messages(self, room_id: str, after_seq: int = 0, limit: int = 30,
                      before_seq: int = 0) -> list:
        """读一段转录，按 seq 升序。

        两个方向：
          after_seq  给它 → 取 seq > after_seq 的（向前翻，尾巴方向）
          before_seq 给它 → 取 seq < before_seq 的（往回翻历史）

        翻页用游标，不要用「消息条数」：房间里可能正有人在发言，
        用条数当游标会漏消息。这里的游标永远是 seq。
        """
        after_seq = int(after_seq or 0)
        before_seq = int(before_seq or 0)
        with self._lock:
            if before_seq > 0:
                rows = self._db.execute(
                    "SELECT * FROM room_messages WHERE room_id=? AND seq<?"
                    " ORDER BY seq DESC LIMIT ?",
                    (room_id, before_seq, int(limit))).fetchall()
                rows = list(reversed(rows))
            else:
                rows = self._db.execute(
                    "SELECT * FROM room_messages WHERE room_id=? AND seq>?"
                    " ORDER BY seq LIMIT ?",
                    (room_id, after_seq, int(limit))).fetchall()
        messages = [self._row_to_message(r) for r in rows]
        for msg in messages:
            with self._lock:
                msg["deliveries"] = [dict(r) for r in self._db.execute(
                    "SELECT * FROM room_deliveries WHERE room_id=? AND msg_seq=?",
                    (room_id, msg["seq"])).fetchall()]
        return messages

    def room_message_bounds(self, room_id: str) -> dict:
        """这个房间的消息范围：最早/最新的 seq、总数。

        网页拿它来画「还有更早的消息吗」和「转录是空的吗」。
        """
        with self._lock:
            row = self._db.execute(
                "SELECT COALESCE(MIN(seq),0) lo, COALESCE(MAX(seq),0) hi,"
                " COUNT(*) n FROM room_messages WHERE room_id=?",
                (room_id,)).fetchone()
        return {"oldest_seq": int(row["lo"] or 0), "latest_seq": int(row["hi"] or 0),
                "count": int(row["n"] or 0)}

    def room_deliveries(self, room_id: str, limit: int = 200) -> list:
        """房间里的投递记录（带成员显示名），给网页显示「投递到哪一步了」。"""
        with self._lock:
            rows = self._db.execute(
                "SELECT d.*, m.display_name FROM room_deliveries d"
                " LEFT JOIN room_members m ON m.member_id = d.member_id"
                " WHERE d.room_id=? ORDER BY d.created_at DESC, d.msg_seq DESC"
                " LIMIT ?",
                (room_id, int(limit))).fetchall()
        out = []
        for r in rows:
            item = dict(r)
            item.pop("created_at", None)
            out.append(item)
        return out

    def room_delivery_count(self, room_id):
        """这个房间已经用掉多少次自动投递预算。

        只数**真的投出去过**的那些（submitted/accepted/completed/failed/rejected）。
        skipped 不算：策略关掉、成员没会话、任务不匹配这些「本来就没投」的情况
        不该消耗预算 —— 否则房间空转几次就把额度用光了。
        """
        with self._lock:
            return self._db.execute(
                "SELECT COUNT(*) FROM room_deliveries"
                " WHERE room_id=? AND state<>'skipped'", (room_id,)).fetchone()[0]

    def room_next_seq(self, room_id: str) -> int:
        with self._lock:
            row = self._db.execute(
                "SELECT COALESCE(MAX(seq),0) FROM room_messages WHERE room_id=?",
                (room_id,)).fetchone()
        return int(row[0] or 0)

    def delivery_state(self, room_id: str, seq: int, member_id: str):
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM room_deliveries"
                " WHERE room_id=? AND msg_seq=? AND member_id=?",
                (room_id, int(seq), member_id)).fetchone()
        return dict(row) if row else None

    def record_delivery(self, room_id: str, seq: int, member_id: str, state: str,
                        item_id=None, reason=None):
        """记一次投递结果。

        state 描述的是「投递动作本身」：submitted/accepted/skipped/rejected/
        completed/failed。它**不代表** agent 真的照做了 —— 那是 agent 自己
        回写房间消息才算数。
        """
        ts = now_iso()
        with self._lock:
            self._db.execute(
                "INSERT INTO room_deliveries"
                " (room_id,msg_seq,member_id,state,item_id,reason,created_at)"
                " VALUES (?,?,?,?,?,?,?)"
                " ON CONFLICT(room_id,msg_seq,member_id) DO UPDATE SET"
                " state=excluded.state, item_id=excluded.item_id,"
                " reason=excluded.reason, created_at=excluded.created_at",
                (room_id, int(seq), member_id, state, item_id, reason, ts))
            self._db.commit()
        self.bus.publish("room.delivery", {"room_id": room_id, "seq": int(seq),
                                           "member_id": member_id, "state": state,
                                           "reason": reason})

    # ---- 项目室 · 内部小工具

    def _auto_mentions(self, room_id: str, text: str) -> list:
        """没显式给 mentions 时，从正文里认 @显示名。

        @名字 后面不能再紧跟 ASCII 字母/数字/下划线：
        "@workerb" 不该命中 "worker"，而 "@worker 看一下"（后面跟中文）要命中。
        """
        out = []
        for m in self.list_room_members(room_id):
            name = m.get("display_name") or ""
            if not name:
                continue
            if re.search(re.escape("@" + name) + r"(?![A-Za-z0-9_])", text):
                out.append(name)
        return out

    def _row_to_room(self, row) -> dict:
        return {"id": row["id"], "name": row["name"],
                "respond_policy": row["respond_policy"],
                "bulletin": row["bulletin"] or "", "task_id": row["task_id"],
                "created_at": row["created_at"], "updated_at": row["updated_at"]}

    def _row_to_member(self, row) -> dict:
        keys = row.keys()
        out = {"member_id": row["member_id"], "room_id": row["room_id"],
               "display_name": row["display_name"], "role": row["role"],
               "session_key": row["session_key"] or "", "model": row["model"],
               "created_at": row["created_at"]}
        # 迁移前的老行没有这几列：读不到的按 None 给，别让前端炸。
        out["tts_engine"] = row["tts_engine"] if "tts_engine" in keys else None
        out["tts_voice"] = row["tts_voice"] if "tts_voice" in keys else None
        return out

    def _row_to_message(self, row) -> dict:
        keys = row.keys()
        out = {"seq": row["seq"], "room_id": row["room_id"], "task_id": row["task_id"],
               "role": row["role"], "author": row["author"] or "",
               "member_id": row["member_id"] or "", "text": row["text"],
               "kind": row["kind"], "source": row["source"],
               "reply_to": row["reply_to"],
               "mentions": _jload(row["mentions_json"], []) or [],
               "idempotency_key": row["idempotency_key"],
               "state": row["state"], "created_at": row["created_at"]}
        for col in ("fingerprint", "audio_path", "audio_engine", "audio_voice"):
            out[col] = row[col] if col in keys else None
        return out

    # -------------------------------------------------------------- 统计

    def stats(self) -> dict:
        with self._lock:
            rows = self._db.execute(
                "SELECT kind, status, COUNT(*) c FROM artifacts GROUP BY kind, status").fetchall()
        by_kind: dict = {}
        by_status: dict = {}
        for r in rows:
            by_kind[r["kind"]] = by_kind.get(r["kind"], 0) + int(r["c"])
            by_status[r["status"]] = by_status.get(r["status"], 0) + int(r["c"])
        with self._lock:
            open_notes = int(self._db.execute(
                "SELECT COUNT(*) c FROM annotations WHERE status='open'").fetchone()["c"] or 0)
        return {"total": sum(by_kind.values()), "by_kind": by_kind,
                "by_status": by_status, "open_notes": open_notes,
                "events": self.bus.stats(), "data_dir": self.data_dir}


def _norm_rect(rect: dict) -> dict:
    """归一化矩形到 0-1，越界夹紧；w/h 至少 0.005（否则点太小点不中）。"""
    def _f(v, default=0.0):
        try:
            return float(v)
        except (TypeError, ValueError):
            return default
    x = min(max(_f(rect.get("x")), 0.0), 1.0)
    y = min(max(_f(rect.get("y")), 0.0), 1.0)
    w = min(max(_f(rect.get("w"), 0.05), 0.005), 1.0 - x)
    h = min(max(_f(rect.get("h"), 0.05), 0.005), 1.0 - y)
    return {"x": round(x, 4), "y": round(y, 4), "w": round(w, 4), "h": round(h, 4)}

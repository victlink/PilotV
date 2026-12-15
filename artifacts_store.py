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
# role 只是「只读派生镜像」：取值域留着给旧 GET / 旧前端读徽标，
# 但**不再参与任何授权/校验**。真正的身份是 is_host，真正的发言来源是
# input_mode —— 用户明确说过「agent 角色不是审查、指挥这类职能」。
ROOM_ROLES = ("worker", "reviewer", "human", "host")
# 成员的发言来源（这是本轮唯一的"角色"概念）：
#   microphone     人对着话筒说，ASR 转文字落库
#   external_audio 外部音源（只做枚举，本轮不采集）
#   model          模型控制，由编排器下发指令让 agent 自己说
#   android_app    安卓 App 控制，通过 ADB 操作手机/平板上的 AI App
ROOM_INPUT_MODES = ("microphone", "external_audio", "model", "android_app")
# 消息来源盖章：agent=agent 自己回写，human=网页上的人，api=脚本/MCP 调用。
ROOM_SOURCES = ("agent", "human", "api")
# 已废弃：会话键要求改由 input_mode 决定（input_mode == 'model' 才必须有会话），
# 不再按 role 判断。v1 的 ROOM_NEEDS_SESSION 常量已删除 —— 全仓没有其它引用，
# 留着只会诱导后来的人又在 role 上做授权。
#
# 同理：role 现在只是 (is_host, input_mode) 的只读派生镜像（见 _role_mirror），
# 任何新代码都不要用 role 做判断。

# rollcall（点名制）的语义，和上面几个并列：
#   host 发言里 @ 到谁，就只投给谁；没 @ 任何人时，房间里所有非 human 成员
#   都**收到上下文但不自动回复**（编排器把投递记成 listening，不发消息）。
#   这样「所有 agent 都监听全部上下文、主持人要求回复时才回复」才成立，
#   又不会因为每句话都把全员叫醒而烧 token。
ROOM_LISTENING_STATES = ("listening",)

# 房间人数上限（含主持人）。1 = 只有主持人一个人直播；9 = 一个主视频位
# + 8 个图标位，再多图标栏就挤成马赛克了，所以上限写死 9。
# 库里 NULL 表示"没设过"，读出来按默认 6 —— 不写 NOT NULL DEFAULT 的理由
# 与 room_members 那组 ALTER 完全一致（见 _ROOM_COLUMN_MIGRATIONS 上方注释）。
ROOM_DEFAULT_CAPACITY = 6
ROOM_MIN_CAPACITY = 1
ROOM_MAX_CAPACITY = 9


def now_iso() -> str:
    return datetime.now(CST).isoformat(timespec="seconds")


def _as_bool(value) -> bool:
    """把表单/JSON 里五花八门的真假值归一成 bool。

    前端勾选框给的是字符串 "0"/"1"，MCP 脚本给的是 JSON bool，
    老数据里还可能是整数 0/1 或 None，全都要能读。
    """
    if isinstance(value, bool):
        return value
    if value is None:
        return False
    if isinstance(value, (int, float)):
        return value != 0
    return str(value).strip().lower() in ("1", "true", "yes", "on", "y", "t")


def _norm_capacity(value) -> int:
    """把表单/JSON 传进来的「房间人数上限」归一成 1..9 的整数。

    写入路径用的：非法值必须**报错**，不能悄悄夹紧。用户把上限填成 0 或 12
    却看到"保存成功"，比直接告诉他范围更难排查。
    """
    try:
        cap = int(value)
    except (TypeError, ValueError):
        raise ValueError(
            f"房间人数上限必须是 {ROOM_MIN_CAPACITY}..{ROOM_MAX_CAPACITY} 的整数："
            f"{value!r}") from None
    # 2.5 这类"看着像数字但不是人数"的值也要拒：int() 会悄悄取整成 2，
    # 用户看到"保存成功"却得到一个不是自己填的上限。
    if isinstance(value, float) and not value.is_integer():
        raise ValueError(
            f"房间人数上限必须是 {ROOM_MIN_CAPACITY}..{ROOM_MAX_CAPACITY} 的整数："
            f"{value!r}")
    if cap < ROOM_MIN_CAPACITY or cap > ROOM_MAX_CAPACITY:
        raise ValueError(
            f"房间人数上限必须是 {ROOM_MIN_CAPACITY}..{ROOM_MAX_CAPACITY} 的整数："
            f"{cap}")
    return cap


def _coerce_capacity(raw, default: int = ROOM_DEFAULT_CAPACITY) -> int:
    """读库路径用的：NULL / 非法值一律回落到默认 6，绝不抛异常。

    读接口不该因为一行脏数据整页 500：上限坏掉的最坏结果是"按默认 6 人"，
    而不是房间打不开。
    """
    if raw is None or raw == "":
        return default
    try:
        cap = int(raw)
    except (TypeError, ValueError):
        return default
    if cap < ROOM_MIN_CAPACITY or cap > ROOM_MAX_CAPACITY:
        return default
    return cap


def _legacy_identity_from_role(role, session_key) -> tuple:
    """老调用方只给 `role` 时的身份推导 —— 与库迁移的回填 SQL 一一对应。

    第二轮起 role 不再参与校验，但**不能**因此让老调用方（旧 rooms.js、
    既有脚本、外部 MCP 客户端）把「主持人」加成「worker」：它们的语义就是
    靠 role 表达的。所以只在调用方没显式给 is_host / input_mode 时，
    按下面的映射兜底，且映射与 `_backfill_room_member_identity()` 完全一致：

        host            → is_host=1，有会话走模型、没会话走话筒
        human           → is_host=0，话筒输入
        worker/reviewer → is_host=0，模型控制
        其它/空         → is_host=0，模型控制（绝不悄悄变成主持人）

    返回 (is_host, input_mode)。
    """
    raw = str(role or "").strip().lower()
    if raw == "host":
        has_session = bool(str(session_key or "").strip())
        return 1, ("model" if has_session else "microphone")
    if raw == "human":
        return 0, "microphone"
    return 0, "model"


def _role_mirror(is_host: int, input_mode: str) -> str:
    """把 (is_host, input_mode) 折成写库用的 role 镜像值。

    老读端（旧 rooms.js 徽标、外部脚本）仍会读 role，写派生值能保证它们
    看到的是「人类没被标成 worker」这类合理结果。
    """
    if is_host:
        return "host"
    return "human" if input_mode == "microphone" else "worker"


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


def _member_profile_json(payload: dict, existing=None) -> str | None:
    """把安卓 App / 音源设备这类成员专属字段并进 profile_json。

    这些字段没有独立列：新增和编辑必须共用同一套合并逻辑。以前只有新增
    会写，编辑成员时前端明明带了 android_app_package，后端却整包忽略，
    于是"改了包名"永远不生效，android_app 成员一直退回默认 App。
    """
    raw = payload.get("profile_json")
    if raw is None:
        raw = existing
    data = {}
    if raw:
        try:
            data = json.loads(raw) or {}
        except (json.JSONDecodeError, TypeError):
            data = {}
    if not isinstance(data, dict):
        data = {}
    for field in ("android_app_package", "adb_device_id", "audio_device",
                  "android_app_config_json"):
        if field in payload:
            value = str(payload.get(field) or "").strip()
            if value:
                data[field] = value
            else:
                data.pop(field, None)
    return json.dumps(data, ensure_ascii=False) if data else None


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
                    speak_order_json TEXT NOT NULL DEFAULT '[]',
                    speak_cursor   INTEGER NOT NULL DEFAULT 0,
                    speak_state    TEXT NOT NULL DEFAULT 'idle',
                    speak_awaiting_member_id TEXT,
                    speak_awaiting_seq       INTEGER,
                    speak_awaiting_consumed_seq INTEGER,
                    speak_awaiting_since     TEXT,
                    created_at     TEXT,
                    updated_at     TEXT
                );

                CREATE TABLE IF NOT EXISTS room_members (
                    member_id    TEXT PRIMARY KEY,
                    room_id      TEXT NOT NULL,
                    display_name TEXT NOT NULL,
                    -- role 是只读派生镜像（is_host/input_mode 算出来的），
                    -- 新写入一律用派生值，不再信客户端。
                    role         TEXT NOT NULL DEFAULT 'worker',
                    session_key  TEXT,
                    model        TEXT,
                    tts_engine   TEXT,
                    tts_voice    TEXT,
                    -- microphone / external_audio / model：谁在说这话
                    input_mode   TEXT NOT NULL DEFAULT 'model',
                    -- 房内至多 1，0/1
                    is_host      INTEGER NOT NULL DEFAULT 0,
                    -- 人格设定：粘贴原文，不做职能描述
                    character    TEXT,
                    background   TEXT,
                    profile_json TEXT,
                    last_input_seq INTEGER NOT NULL DEFAULT 0,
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
                    -- 界面点头像点名：只把主持人当前这条输入交给被点名者，
                    -- 指令里不带此前其他人的回复、也不带他自己说过的话。
                    -- 手打 @ / 解除禁言补读等旧路径为 0，保持增量窗口语义。
                    focus_current   INTEGER NOT NULL DEFAULT 0,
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
        "rooms": (
            ("speak_order_json", "TEXT NOT NULL DEFAULT '[]'"),
            ("speak_cursor", "INTEGER NOT NULL DEFAULT 0"),
            ("speak_state", "TEXT NOT NULL DEFAULT 'idle'"),
            ("speak_awaiting_member_id", "TEXT"),
            ("speak_awaiting_seq", "INTEGER"),
            ("speak_awaiting_consumed_seq", "INTEGER"),
            ("speak_awaiting_since", "TEXT"),
            # 房间级语音开关（NULL = 默认开）。关闭 = 纯文字聊天室：
            # 后端不再为 agent 的总结合成 TTS，前端也不自动播放历史音频。
            # 同样留 NULL 表示"老行按默认开"，不写 NOT NULL DEFAULT 1，
            # 理由与 room_members 那组相同（见下面的长注释）。
            ("voice_enabled", "INTEGER"),
            # 直播形态（第三轮）的两个新列，同样留 NULL 表示"老行按默认"：
            #   capacity    人数上限（含主持人），NULL = 默认 6，合法 1..9
            #   host_mic_on 主持话筒开关，NULL = 默认开（1）
            # 绝不写 NOT NULL DEFAULT：那会把老行一次性填成具体值，从此分不清
            # 「老行还没迁移」和「用户确实选了 6 / 确实静音了」。
            ("capacity", "INTEGER"),
            ("host_mic_on", "INTEGER"),
        ),
        # 这一组**必须可空**（不要写 NOT NULL DEFAULT）：
        # ALTER TABLE ... ADD COLUMN x TEXT NOT NULL DEFAULT 'model' 会把所有老行
        # 直接填成 'model'，从此再也分不清「老行还没迁移」和「用户确实选了 model」，
        # 回填语句就会在每次启动反复覆盖用户后来的编辑。
        # 留 NULL 当作一次性迁移标记（回填后不再为 NULL），幂等且不需要额外的
        # migrated 标记列；新库仍由上面的 CREATE 提供 NOT NULL DEFAULT 强约束。
        "room_members": (("tts_engine", "TEXT"), ("tts_voice", "TEXT"),
                         ("last_input_seq", "INTEGER NOT NULL DEFAULT 0"),
                         ("input_mode", "TEXT"),
                         ("is_host", "INTEGER"),
                         ("character", "TEXT"),
                         ("background", "TEXT"),
                         ("profile_json", "TEXT"),
                         # 是否被主持人禁言（NULL = 默认不禁言）。
                         # 禁言 = 不投递、不记 listening、不推进 last_input_seq；
                         # 解除后下一次被点名会补齐"禁言期间的全部未读内容"。
                         ("muted", "INTEGER")),
        "room_messages": (("fingerprint", "TEXT"), ("audio_path", "TEXT"),
                          ("audio_engine", "TEXT"), ("audio_voice", "TEXT"),
                          # 可空：老行 NULL 视为 0（旧增量语义），见 _row_to_message
                          ("focus_current", "INTEGER")),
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
        # 列补齐之后才能回填（回填 SQL 要读 input_mode）。
        self._backfill_room_member_identity()

    def _backfill_room_member_identity(self):
        """把老库的 role 语义一次性搬到 (is_host, input_mode)。

        幂等守卫一律是 `input_mode IS NULL`（= 尚未迁移的老行），所以每次启动
        都跑也不会覆盖用户后来的编辑 —— 这正是 ALTER 那五列必须可空的原因。
        role 侧统一 LOWER(TRIM()) 归一，容忍历史脏值（'host '、'HOST' 等）。

        character / background 刻意留 NULL：PRD 明写「留空由设定者补」，
        编造默认人格文本等于替用户写人设，绝对不做。
        """
        # ① 旧 host → 主持人；有会话说明它本来就是模型驱动，没会话则当话筒。
        self._db.execute(
            "UPDATE room_members"
            "   SET is_host = 1,"
            "       input_mode = CASE WHEN TRIM(COALESCE(session_key, '')) <> ''"
            "                         THEN 'model' ELSE 'microphone' END"
            " WHERE input_mode IS NULL"
            "   AND LOWER(TRIM(COALESCE(role, ''))) = 'host'")
        # ② 旧 human → 话筒输入、非主持。
        self._db.execute(
            "UPDATE room_members SET is_host = 0, input_mode = 'microphone'"
            " WHERE input_mode IS NULL"
            "   AND LOWER(TRIM(COALESCE(role, ''))) = 'human'")
        # ③ 旧 worker / reviewer → 模型控制、非主持。
        self._db.execute(
            "UPDATE room_members SET is_host = 0, input_mode = 'model'"
            " WHERE input_mode IS NULL"
            "   AND LOWER(TRIM(COALESCE(role, ''))) IN ('worker', 'reviewer')")
        # ④ 兜底：role 为空/未知/拼写异常 → 模型控制、非主持。
        #    绝不因为「看不懂」就把人悄悄变成主持人。
        self._db.execute(
            "UPDATE room_members SET is_host = 0, input_mode = 'model'"
            " WHERE input_mode IS NULL")
        # ⑤ 主持人唯一性收敛：房内多个 host 时保住最早的那个（created_at, member_id），
        #    其余降级。这条每次都跑，但收敛之后不再命中，天然幂等。
        self._db.execute(
            "UPDATE room_members SET is_host = 0"
            " WHERE is_host = 1"
            "   AND member_id <> ("
            "        SELECT r2.member_id FROM room_members r2"
            "         WHERE r2.room_id = room_members.room_id"
            "           AND r2.is_host = 1"
            "         ORDER BY COALESCE(r2.created_at, '') ASC, r2.member_id ASC"
            "         LIMIT 1)")
        # 逐条 execute + 统一 commit（不用 executescript：它会隐式提交，
        # 打乱调用方的 WAL/事务节奏）。
        self._db.commit()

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
        # 人数上限：传了就校验，没传存 NULL（读出来按默认 6）。
        # 存 NULL 而不是存 6，是为了让"用户没设过"和"用户明确设成 6"可分。
        raw_cap = p.get("capacity")
        capacity = None if raw_cap is None or raw_cap == "" \
            else _norm_capacity(raw_cap)
        ts = now_iso()
        with self._lock:
            self._db.execute(
                "INSERT INTO rooms (id,name,respond_policy,bulletin,task_id,"
                " capacity,created_at,updated_at)"
                " VALUES (?,?,?,?,?,?,?,?)",
                (rid, name, policy, p.get("bulletin"), p.get("task_id"),
                 capacity, ts, ts))
            self._db.commit()
        self._audit("room.created", artifact_id=rid, actor=p.get("actor") or name,
                    payload={"name": name, "respond_policy": policy,
                             "capacity": capacity})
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
        session_key = (p.get("session_key") or "").strip() or None
        # 身份（是不是主持人）与输入方式（谁说这话）分开表达；
        # role 不再是可选项，只做派生镜像。老调用方只给 role 时按
        # _legacy_identity_from_role 兜底，语义与库迁移回填完全一致。
        legacy_host, legacy_mode = _legacy_identity_from_role(
            p.get("role"), session_key)
        input_mode = (p.get("input_mode") or "").strip().lower() or legacy_mode
        if input_mode not in ROOM_INPUT_MODES:
            raise ValueError(
                f"未知 input_mode: {input_mode}"
                f"（只支持 {'/'.join(ROOM_INPUT_MODES)}）")
        if p.get("is_host") is None:
            is_host = 1 if legacy_host else 0
        else:
            is_host = 1 if _as_bool(p.get("is_host")) else 0
        # 会话只属于模型成员：话筒/外部音源/安卓 App 不是"模型在说话"，
        # 留一个没用的会话键只会去和真正的 agent 抢唯一性，所以直接置空。
        # 模型成员的 session_key 由后端自动生成：用户只需给显示名/人格/模型，
        # 不必理解"每个 agent 要一个独占会话"这种内部概念。
        if input_mode == "model" and not session_key:
            session_key = f"pilotv-{room_id}-{uuid.uuid4().hex[:12]}"
        if input_mode != "model":
            session_key = None

        # 安卓 App / 音源设备字段没有独立列，统一并进 profile_json。
        profile_json = _member_profile_json(p)

        mid = p.get("member_id") or f"m_{uuid.uuid4().hex[:10]}"
        role_mirror = _role_mirror(is_host, input_mode)
        ts = now_iso()
        with self._lock:
            dup = self._db.execute(
                "SELECT member_id FROM room_members WHERE room_id=? AND display_name=?",
                (room_id, name)).fetchone()
            if dup:
                raise ValueError(f"成员已存在: {name}")
            # 人数上限是**服务端硬约束**：前端会禁用「添加角色」按钮，但表单
            # 能被绕过（curl / MCP / 旧页面 / 两个人的页签同时提交），
            # 所以真正的闸门必须在这里，且在同一个事务里数一次人数。
            room_row = self._db.execute(
                "SELECT capacity FROM rooms WHERE id=?", (room_id,)).fetchone()
            cap = _coerce_capacity(
                room_row["capacity"]
                if room_row is not None and "capacity" in room_row.keys() else None)
            count = int(self._db.execute(
                "SELECT COUNT(*) AS c FROM room_members WHERE room_id=?",
                (room_id,)).fetchone()["c"] or 0)
            if count >= cap:
                raise ValueError(
                    f"房间人数已达上限（{cap} 人，含主持人）："
                    "请先在房间设置里调大上限，或移除成员")
            # 主持人至多 1 个（裁决：不强制"恰好 1"，但绝不允许 2）。
            if is_host:
                other = self._db.execute(
                    "SELECT display_name FROM room_members"
                    " WHERE room_id=? AND is_host=1", (room_id,)).fetchone()
                if other:
                    raise ValueError(
                        f"房间里已经有主持人「{other['display_name']}」：主持人至多 1 个")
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
                "  tts_engine,tts_voice,input_mode,is_host,character,background,"
                "  profile_json,created_at)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (mid, room_id, name, role_mirror, session_key, p.get("model"),
                 (p.get("tts_engine") or "").strip() or None,
                 (p.get("tts_voice") or "").strip() or None,
                 input_mode, is_host,
                 (p.get("character") or "").strip() or None,
                 (p.get("background") or "").strip() or None,
                 profile_json, ts))
            self._db.commit()
        self._audit("room.member_added", artifact_id=room_id, actor=name,
                    payload={"member_id": mid, "role": role_mirror,
                             "input_mode": input_mode, "is_host": is_host})
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM room_members WHERE member_id=?", (mid,)).fetchone()
        return self._row_to_member(row)

    def update_room_member(self, room_id: str, member_id: str, payload: dict) -> dict:
        """改成员（换会话、换输入方式、换人格、改名、禁言/解除禁言）。

        会话仍然必须是自己独占的，主持人仍然至多 1 个；
        role 按 (is_host, input_mode) 重新派生，不接受客户端直传。
        muted 只是"能不能读这条房间的内容"，与身份/输入方式完全正交，
        所以单独一列，不参与 role 派生。
        """
        if not self.get_room(room_id):
            raise KeyError(room_id)
        p = dict(payload or {})
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM room_members WHERE room_id=? AND member_id=?",
                (room_id, member_id)).fetchone()
            if not row:
                raise KeyError(member_id)
            keys = row.keys()
            name = (p.get("display_name") or row["display_name"]).strip()
            cur_mode = (row["input_mode"] if "input_mode" in keys else None) or "model"
            cur_host = int((row["is_host"] if "is_host" in keys else 0) or 0)
            session_key = p.get("session_key")
            session_key = (session_key if session_key is not None else row["session_key"])
            session_key = (session_key or "").strip() or None
            legacy_host, legacy_mode = _legacy_identity_from_role(
                p.get("role"), session_key)
            # 显式 input_mode > 显式 role 的老语义 > 沿用现值。
            input_mode = ((p.get("input_mode") or "").strip().lower()
                          or (legacy_mode if p.get("role") else cur_mode))
            if input_mode not in ROOM_INPUT_MODES:
                raise ValueError(
                    f"未知 input_mode: {input_mode}"
                    f"（只支持 {'/'.join(ROOM_INPUT_MODES)}）")
            if p.get("is_host") is None:
                # 没显式给 is_host：给了 role 就按 role 语义走，否则沿用现值。
                is_host = 1 if legacy_host else cur_host
            else:
                is_host = 1 if _as_bool(p.get("is_host")) else 0
            if input_mode == "model" and not session_key:
                # 新成员由 add 时生成；这里兜底：老数据/改成 model 的成员
                # 若一直没有会话键，补一个，绝不因为"没填"就报错卡住用户。
                session_key = f"pilotv-{room_id}-{uuid.uuid4().hex[:12]}"
            if input_mode != "model":
                session_key = None
            other = self._db.execute(
                "SELECT display_name FROM room_members"
                " WHERE room_id=? AND session_key=? AND member_id<>?",
                (room_id, session_key, member_id)).fetchone()
            if session_key and other:
                raise ValueError(
                    f"session_key 已被成员「{other['display_name']}」占用，"
                    "每个成员要用自己的会话")
            # 改成主持人时**换位**而不是拒绝：房内已经有别人是主持人，就把那位
            # 降成普通成员。为什么不是 raise：自从"唯一主持人不能删"这条闸门落地，
            # 拒绝就成了死锁 —— 用户既删不掉旧主持，也升不了新主持，主持人永远
            # 换不了。换位在同一个事务里完成，任何时刻房内主持人都只有 1 个。
            demote_host = None
            if is_host and not cur_host:
                host_row = self._db.execute(
                    "SELECT member_id, display_name, input_mode FROM room_members"
                    " WHERE room_id=? AND is_host=1 AND member_id<>?",
                    (room_id, member_id)).fetchone()
                if host_row:
                    demote_host = host_row
                    # 降级只动身份，不动它自己的输入方式/会话：
                    # 把一个原本是 model 的主持人顺手改成话筒，等于悄悄改了它的配置。
                    keep_mode = (host_row["input_mode"] or "microphone")
                    self._db.execute(
                        "UPDATE room_members SET is_host=0, role=?"
                        " WHERE room_id=? AND member_id=?",
                        (_role_mirror(0, keep_mode), room_id, host_row["member_id"]))
            dup = self._db.execute(
                "SELECT member_id FROM room_members"
                " WHERE room_id=? AND display_name=? AND member_id<>?",
                (room_id, name, member_id)).fetchone()
            if dup:
                raise ValueError(f"成员已存在: {name}")
            role_mirror = _role_mirror(is_host, input_mode)
            # 禁言：不传沿用现值（老行可能是 NULL → 仍是"不禁言"）。
            if p.get("muted") is None:
                muted = int((row["muted"] if "muted" in keys else 0) or 0)
                muted = 1 if muted else 0
            else:
                muted = 1 if _as_bool(p.get("muted")) else 0
            self._db.execute(
                "UPDATE room_members SET display_name=?, role=?, session_key=?, model=?,"
                " tts_engine=?, tts_voice=?, input_mode=?, is_host=?,"
                " character=?, background=?, profile_json=?, muted=?"
                " WHERE room_id=? AND member_id=?",
                (name, role_mirror, session_key, p.get("model", row["model"]),
                 p.get("tts_engine", row["tts_engine"]),
                 p.get("tts_voice", row["tts_voice"]),
                 input_mode, is_host,
                 (p.get("character") if p.get("character") is not None
                  else (row["character"] if "character" in keys else None)),
                 (p.get("background") if p.get("background") is not None
                  else (row["background"] if "background" in keys else None)),
                 _member_profile_json(
                     p, row["profile_json"] if "profile_json" in keys else None),
                 muted,
                 room_id, member_id))
            self._db.commit()
            out = self._db.execute(
                "SELECT * FROM room_members WHERE member_id=?", (member_id,)).fetchone()
        self._audit("room.member_updated", artifact_id=room_id, actor=name,
                    payload={"member_id": member_id, "role": role_mirror,
                             "input_mode": input_mode, "is_host": is_host,
                             "muted": muted,
                             "demoted_host": (demote_host["member_id"]
                                              if demote_host is not None else None)})
        return self._row_to_member(out)

    def remove_room_member(self, room_id: str, member_id: str) -> bool:
        """移除成员。已发的消息留在转录里（append-only，不追溯）。

        **不允许移除房间里唯一的主持人**：主持人是编排器识别「谁在发指令」
        的唯一依据（room_orchestrator._handle_rollcall 按 is_host 判定）。
        删掉之后主持人接着说的一切都会被当成普通成员发言而静默丢弃 ——
        整间房永久失聪，界面上又看不出任何异常。这条闸门放在存储层，
        前端按钮、REST、MCP 三条入口一起被拦住。
        """
        if not self.get_room(room_id):
            raise KeyError(room_id)
        with self._lock:
            row = self._db.execute(
                "SELECT display_name, is_host FROM room_members"
                " WHERE room_id=? AND member_id=?",
                (room_id, member_id)).fetchone()
            if not row:
                return False
            if int(row["is_host"] or 0):
                hosts = int(self._db.execute(
                    "SELECT COUNT(*) AS c FROM room_members"
                    " WHERE room_id=? AND is_host=1", (room_id,)).fetchone()["c"] or 0)
                if hosts <= 1:
                    raise ValueError(
                        "房间里唯一的主持人不能移除：没有主持人，"
                        "房间里的发言就没人能驱动了。请先把另一位成员设为主持人。")
            self._db.execute(
                "DELETE FROM room_members WHERE room_id=? AND member_id=?",
                (room_id, member_id))
            self._db.commit()
        self._audit("room.member_removed", artifact_id=room_id,
                    actor=row["display_name"], payload={"member_id": member_id})
        return True

    def ensure_host_member(self, room_id: str, display_name: str = "主持人") -> bool:
        """房间没有主持人时补一个（自愈）。已经有主持人则什么都不做。

        为什么需要它：历史版本允许移除主持人成员，删完之后房间里就再也没有
        is_host=1 的人 —— 主持人说的每一句都被编排器当成普通成员发言丢掉，
        整间房永久失聪。新版本已经在 remove_room_member 里拦住了这条路，
        但**已经坏掉的房间**还得能自愈，否则只能手动改库。

        自愈策略（按顺序）：
          1. 房间里已有 is_host=1 → 不需要动，返回 False；
          2. 有同名成员 → 就地升格成主持人（话筒输入、清掉会话键）；
          3. 什么也没有 → 建一个话筒主持人成员。

        与 add_room_member 刻意不同：**绕过人数上限**。这是修复而不是加人，
        被上限卡住就等于修不了（上限本来就只是前端体验约束，不是安全边界）。
        """
        if not self.get_room(room_id):
            raise KeyError(room_id)
        name = (display_name or "").strip() or "主持人"
        with self._lock:
            host = self._db.execute(
                "SELECT member_id, display_name FROM room_members"
                " WHERE room_id=? AND is_host=1 LIMIT 1", (room_id,)).fetchone()
            if host is not None:
                return False
            same = self._db.execute(
                "SELECT member_id FROM room_members"
                " WHERE room_id=? AND display_name=? LIMIT 1",
                (room_id, name)).fetchone()
            if same is not None:
                # 同名成员升格：主持人是"人说话"，会话键与模型都清掉，
                # 否则编排器会拿一个 agent 的会话去跑主持人的指令。
                self._db.execute(
                    "UPDATE room_members SET is_host=1, role=?, input_mode=?,"
                    " session_key=NULL, model=NULL, muted=0"
                    " WHERE room_id=? AND member_id=?",
                    (_role_mirror(1, "microphone"), "microphone",
                     room_id, same["member_id"]))
                self._db.commit()
                self._audit("room.host_promoted", artifact_id=room_id,
                            actor=name, payload={"member_id": same["member_id"]})
                return True
            member_id = f"m_{uuid.uuid4().hex[:10]}"
            self._db.execute(
                "INSERT INTO room_members (member_id, room_id, display_name, role,"
                " session_key, model, created_at, input_mode, is_host, muted)"
                " VALUES (?,?,?,?,?,?,?,?,?,?)",
                (member_id, room_id, name, _role_mirror(1, "microphone"),
                 None, None, now_iso(), "microphone", 1, 0))
            # 人数上限是软约束：修复时补的人若把容量顶破，同步把上限抬到
            # 「现有成员数」，否则后续添加成员会莫名其妙撞上限。
            count = int(self._db.execute(
                "SELECT COUNT(*) AS c FROM room_members WHERE room_id=?",
                (room_id,)).fetchone()["c"] or 0)
            room_row = self._db.execute(
                "SELECT capacity FROM rooms WHERE id=?", (room_id,)).fetchone()
            cap = _coerce_capacity(
                room_row["capacity"]
                if room_row is not None and "capacity" in room_row.keys() else None)
            if count > cap:
                self._db.execute("UPDATE rooms SET capacity=? WHERE id=?",
                                 (count, room_id))
            self._db.commit()
        self._audit("room.host_restored", artifact_id=room_id, actor=name,
                    payload={"member_id": member_id})
        return True

    def delete_room(self, room_id: str) -> bool:
        """删除整个房间及其所有关联数据（成员 / 转录 / 投递）。

        与 remove_room_member 不同，这是不可逆的整间清除，所以四张表在一个
        事务里一起删：rooms 本身没有外键级联，漏删任何一张都会留下孤儿行
        （下次按 room_id 查询还能翻出旧消息/旧投递）。编排器对「房间不存在」
        有容错（返回 room-not-found），删掉正在使用的房间不会让后台崩掉。

        返回 True 表示确实删掉了一间房；False 表示 room_id 本就不存在。
        """
        with self._lock:
            row = self._db.execute(
                "SELECT name FROM rooms WHERE id=?", (room_id,)).fetchone()
            if not row:
                return False
            name = row["name"]
            # 逐条 execute + 统一 commit（沿用本文件的事务约定，见 :634）：
            # sqlite3 默认隔离级别会把这几条 DELETE 包进同一个事务，
            # 要么一起删掉，要么一起回滚，不会留下孤儿行。
            self._db.execute("DELETE FROM room_deliveries WHERE room_id=?", (room_id,))
            self._db.execute("DELETE FROM room_messages WHERE room_id=?", (room_id,))
            self._db.execute("DELETE FROM room_members WHERE room_id=?", (room_id,))
            self._db.execute("DELETE FROM rooms WHERE id=?", (room_id,))
            self._db.commit()
        # 清掉该房间的主位偏好等浏览器本地状态由前端负责；这里只落库审计。
        self._audit("room.deleted", artifact_id=room_id, actor=name,
                    payload={"name": name})
        return True

    def update_room(self, room_id: str, payload: dict) -> dict:
        """改房间设置（respond_policy / bulletin / task_id / name / speak_order /
        voice_enabled / capacity / host_mic_on）。"""
        if not self.get_room(room_id):
            raise KeyError(room_id)
        p = dict(payload or {})
        # 发言顺序单独处理：它要顺带重置游标/轮次并校验成员归属，
        # 不混进下面那条普通 UPDATE —— 校验失败时不应连带其它字段一起被改。
        speak_order = p.pop("speak_order", None)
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
            # 语音开关：不传就沿用现值（老行可能是 NULL → 仍是"默认开"）。
            if p.get("voice_enabled") is None:
                voice = (row["voice_enabled"]
                         if "voice_enabled" in row.keys() else None)
            else:
                voice = 1 if _as_bool(p.get("voice_enabled")) else 0
            # 人数上限：不传（None / 空串）沿用现值；传了必须 1..9。
            # 刻意允许把上限调到**低于**当前人数（超员态）：用户想先收紧上限
            # 再逐个移除成员时不该被拦住；前端会把"成员 7/6"标出来，
            # 添加成员仍由 add_room_member 的硬约束挡住。
            raw_cap = p.get("capacity")
            if raw_cap is None or raw_cap == "":
                capacity = (row["capacity"] if "capacity" in row.keys() else None)
            else:
                capacity = _norm_capacity(raw_cap)
            # 主持话筒：不传沿用现值（NULL 仍是"默认开"）。
            if p.get("host_mic_on") is None:
                mic = (row["host_mic_on"] if "host_mic_on" in row.keys() else None)
            else:
                mic = 1 if _as_bool(p.get("host_mic_on")) else 0
            self._db.execute(
                "UPDATE rooms SET name=?, respond_policy=?, bulletin=?, task_id=?,"
                " voice_enabled=?, capacity=?, host_mic_on=?, updated_at=? WHERE id=?",
                (name, policy or row["respond_policy"], bulletin, task_id, voice,
                 capacity, mic, now_iso(), room_id))
            self._db.commit()
        self._audit("room.updated", artifact_id=room_id, actor=name,
                    payload={"respond_policy": policy or row["respond_policy"],
                             "capacity": capacity, "host_mic_on": mic})
        room = self.get_room(room_id)
        if speak_order is not None:
            room = self.set_speak_order(room_id, speak_order)
        return room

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

    # ---- 项目室 · 发言顺序 / 增量游标（语音聊天室 rollcall）

    def find_member_by_name(self, room_id: str, name: str):
        """find_member 的语义化别名（作者名 → member_id 兜底用）。"""
        return self.find_member(room_id, name)

    def set_speak_order(self, room_id: str, member_ids: list) -> dict:
        """设置有序发言表并重置本轮游标。

        逐个校验 member_id 属于该房间、**只有模型控制的成员**可入表、无重复，
        否则 ValueError。
        不清零任何成员的 last_input_seq —— 顺序变了，已消费的增量边界仍在。
        """
        if not self.get_room(room_id):
            raise KeyError(room_id)
        if not isinstance(member_ids, (list, tuple)):
            raise ValueError("speak_order 必须是数组")
        clean = []
        seen = set()
        with self._lock:
            for raw in member_ids:
                mid = str(raw)
                if mid in seen:
                    raise ValueError(f"发言顺序里有重复成员: {mid}")
                row = self._db.execute(
                    "SELECT input_mode FROM room_members"
                    " WHERE room_id=? AND member_id=?",
                    (room_id, mid)).fetchone()
                if not row:
                    raise ValueError(f"成员不属于该房间: {mid}")
                mode = (row["input_mode"] if "input_mode" in row.keys() else None) or "model"
                # 安卓 App 成员由后端 ADB 适配器代发（和模型一样能被点名），
                # 必须能排进发言顺序；只有"人在说话"的话筒/外部音源不能排。
                if mode not in ("model", "android_app"):
                    raise ValueError(
                        f"只有模型控制或安卓 App 成员能排入发言顺序: {mid}")
                seen.add(mid)
                clean.append(mid)
            self._db.execute(
                "UPDATE rooms SET speak_order_json=?, speak_cursor=0, speak_state='idle',"
                " speak_awaiting_member_id=NULL, speak_awaiting_seq=NULL,"
                " speak_awaiting_consumed_seq=NULL, speak_awaiting_since=NULL,"
                " updated_at=? WHERE id=?",
                (_jdump(clean), now_iso(), room_id))
            self._db.commit()
        self._audit("room.speak_order_set", artifact_id=room_id,
                    payload={"speak_order": clean})
        self.bus.publish("room.speak", {"room_id": room_id, "state": "idle",
                                        "cursor": 0, "speak_order": clean})
        return self.get_room(room_id)

    def append_speak_member(self, room_id: str, member_id: str) -> list:
        """把**模型控制**的成员追加到发言顺序表末尾（不动游标/状态）。
        点名一个还没排进顺序表的成员时用；不重置已经开始的轮次。
        """
        with self._lock:
            row = self._db.execute(
                "SELECT speak_order_json FROM rooms WHERE id=?", (room_id,)).fetchone()
            if not row:
                raise KeyError(room_id)
            order = _jload(row["speak_order_json"], []) or []
            if member_id in order:
                return order
            m = self._db.execute(
                "SELECT input_mode FROM room_members"
                " WHERE room_id=? AND member_id=?",
                (room_id, member_id)).fetchone()
            if not m:
                raise ValueError(f"成员不属于该房间: {member_id}")
            mode = (m["input_mode"] if "input_mode" in m.keys() else None) or "model"
            # 同 set_speak_order：安卓 App 由 ADB 适配器代发，可点名、可入顺序表。
            if mode not in ("model", "android_app"):
                raise ValueError(
                    f"只有模型控制或安卓 App 成员能排入发言顺序: {member_id}")
            order.append(member_id)
            self._db.execute(
                "UPDATE rooms SET speak_order_json=?, updated_at=? WHERE id=?",
                (_jdump(order), now_iso(), room_id))
            self._db.commit()
        self.bus.publish("room.speak", {"room_id": room_id, "speak_order": order})
        return order

    def set_speak_cursor(self, room_id: str, cursor: int) -> int:
        """把轮次指针指到指定下标（点名成员时对齐顺序表）。
        不动 speak_state —— 随后的 begin_speak_turn 才负责占用发言位。
        """
        with self._lock:
            row = self._db.execute(
                "SELECT speak_order_json FROM rooms WHERE id=?", (room_id,)).fetchone()
            if not row:
                raise KeyError(room_id)
            order = _jload(row["speak_order_json"], []) or []
            c = max(0, min(int(cursor or 0), len(order)))
            self._db.execute(
                "UPDATE rooms SET speak_cursor=?, updated_at=? WHERE id=?",
                (c, now_iso(), room_id))
            self._db.commit()
        return c

    def begin_speak_turn(self, room_id: str, member_id: str,
                         trigger_seq: int, consumed_seq: int) -> bool:
        """原子占用发言位：仅当 speak_state != 'awaiting' 时写入并返回 True。

        并发点名 fail closed —— 第二个 begin 因 WHERE 条件不满足返回 False。
        consumed_seq 是本次投递指令实际使用的增量窗口最大 seq，供成功后推进游标。
        """
        ts = now_iso()
        with self._lock:
            cur = self._db.execute(
                "UPDATE rooms SET speak_state='awaiting',"
                " speak_awaiting_member_id=?, speak_awaiting_seq=?,"
                " speak_awaiting_consumed_seq=?, speak_awaiting_since=?, updated_at=?"
                " WHERE id=? AND speak_state<>'awaiting'",
                (member_id, int(trigger_seq), int(consumed_seq), ts, ts, room_id))
            ok = cur.rowcount > 0
            self._db.commit()
        if ok:
            self.bus.publish("room.speak", {
                "room_id": room_id, "state": "awaiting", "member_id": member_id,
                "seq": int(trigger_seq), "consumed_seq": int(consumed_seq), "since": ts})
        return ok

    def finish_speak_turn(self, room_id: str, member_id: str) -> bool:
        """成员成功回写总结：推进 last_input_seq 到 consumed_seq 并前移游标。

        仅当 awaiting 且 member_id 匹配时生效；游标 >= 顺序表长度 → round_done。
        """
        with self._lock:
            row = self._db.execute(
                "SELECT speak_state, speak_awaiting_member_id, speak_awaiting_consumed_seq,"
                " speak_cursor, speak_order_json FROM rooms WHERE id=?", (room_id,)).fetchone()
            if not row or row["speak_state"] != "awaiting" \
                    or row["speak_awaiting_member_id"] != member_id:
                return False
            consumed = int(row["speak_awaiting_consumed_seq"] or 0)
            order = _jload(row["speak_order_json"], []) or []
            cursor = int(row["speak_cursor"] or 0) + 1
            state = "round_done" if cursor >= len(order) else "idle"
            # 只在成功回写时推进，且单调 MAX —— 失败/超时不推进，不丢内容。
            self._db.execute(
                "UPDATE room_members SET last_input_seq=MAX(last_input_seq,?)"
                " WHERE room_id=? AND member_id=?", (consumed, room_id, member_id))
            self._db.execute(
                "UPDATE rooms SET speak_cursor=?, speak_state=?,"
                " speak_awaiting_member_id=NULL, speak_awaiting_seq=NULL,"
                " speak_awaiting_consumed_seq=NULL, speak_awaiting_since=NULL,"
                " updated_at=? WHERE id=?", (cursor, state, now_iso(), room_id))
            self._db.commit()
        self.bus.publish("room.speak", {"room_id": room_id, "state": state,
                                        "member_id": member_id, "cursor": cursor,
                                        "consumed_seq": consumed})
        return True

    def skip_speak_turn(self, room_id: str, member_id: str, reason: str) -> bool:
        """跳过/超时：游标前移但不动 last_input_seq（内容留给下一位/下一轮补）。"""
        with self._lock:
            row = self._db.execute(
                "SELECT speak_state, speak_awaiting_member_id, speak_cursor,"
                " speak_order_json FROM rooms WHERE id=?", (room_id,)).fetchone()
            if not row or row["speak_state"] != "awaiting" \
                    or row["speak_awaiting_member_id"] != member_id:
                return False
            order = _jload(row["speak_order_json"], []) or []
            cursor = int(row["speak_cursor"] or 0) + 1
            state = "round_done" if cursor >= len(order) else "idle"
            self._db.execute(
                "UPDATE rooms SET speak_cursor=?, speak_state=?,"
                " speak_awaiting_member_id=NULL, speak_awaiting_seq=NULL,"
                " speak_awaiting_consumed_seq=NULL, speak_awaiting_since=NULL,"
                " updated_at=? WHERE id=?", (cursor, state, now_iso(), room_id))
            self._db.commit()
        self.bus.publish("room.speak", {"room_id": room_id, "state": state,
                                        "member_id": member_id, "cursor": cursor,
                                        "reason": reason or "skipped"})
        return True

    def skip_muted_member(self, room_id: str, member_id: str, reason: str) -> bool:
        """他**正是被等的那个发言者**时，把游标越过他；其余情况一行 DB 都不写。

        语义（v4 收窄，别再把范围放大）：
          只有 `speak_state == 'awaiting'` 且 `speak_awaiting_member_id == member_id`
          才算命中 —— 这时与 skip_speak_turn 完全一致（cursor+1、状态回
          idle/round_done、一次性清空 speak_awaiting_*、publish room.speak、返回 True）。
          其它一切情况返回 **False 且不写库**。

        为什么必须收窄（BUG-1，线上一步就能踩到）：
          旧实现还有一条 `elif member_id in order:` 分支，会无条件把
          `speak_state` 改成 idle/round_done。主持人禁言一个「排在后面的」成员时，
          这条分支就会踩坏**正在发言的那个人**：awaiting 仍指着他，state 却已经不是
          'awaiting' 了，于是 finish_speak_turn / skip_speak_turn /
          interrupt_speak_turn / speak_interrupt 四条路全部判失败 ——
          房间永久卡在"有人在发言但谁也推进不了"的死状态。

        排队中的禁言成员不在这里提前动 cursor：由 speak_next **懒跳过**
        （见 orchestrator.speak_next 的有界循环）。谁在什么时刻被越过属于
        "推进轮次"的职责，不该混进"改一个成员的属性"里。

        关键（两条路径都一样）：**不动 last_input_seq**。禁言期间的消息一条都没被
        消费，等他被解除禁言、再次被点名时，_incremental_window 会从"禁言前最后
        一次已读"一路补到现在 —— 这就是「解除禁言后读到禁言期间所有未读内容」的
        实现基础。
        """
        with self._lock:
            row = self._db.execute(
                "SELECT speak_state, speak_awaiting_member_id, speak_cursor,"
                " speak_order_json FROM rooms WHERE id=?", (room_id,)).fetchone()
            if not row or row["speak_state"] != "awaiting" \
                    or row["speak_awaiting_member_id"] != member_id:
                return False
            order = _jload(row["speak_order_json"], []) or []
            cursor = int(row["speak_cursor"] or 0) + 1
            state = "round_done" if cursor >= len(order) else "idle"
            self._db.execute(
                "UPDATE rooms SET speak_cursor=?, speak_state=?,"
                " speak_awaiting_member_id=NULL, speak_awaiting_seq=NULL,"
                " speak_awaiting_consumed_seq=NULL, speak_awaiting_since=NULL,"
                " updated_at=? WHERE id=?", (cursor, state, now_iso(), room_id))
            self._db.commit()
        self.bus.publish("room.speak", {"room_id": room_id, "state": state,
                                        "member_id": member_id, "cursor": cursor,
                                        "reason": reason or "muted"})
        return True

    def end_speak_round(self, room_id: str, reason: str = "") -> dict:
        """把整轮收尾：游标推到顺序表末尾、state=round_done、清空 awaiting_*。

        只有一个用途：speak_next 走完有界循环后，发现"剩下的人全都被禁言/已移除"，
        没有一个能开口 —— 与其把游标停在中间让下一次点击继续原地打转，
        不如干脆宣布本轮结束（用户可以「再来一轮」或调整顺序）。

        刻意不做的事：不动任何成员的 last_input_seq、不记投递、不重置 cursor 到 0
        （reset_speak_round 才是"从头再来"）。cursor 取 max(现值, len(order)) 保证
        只进不退。
        """
        with self._lock:
            row = self._db.execute(
                "SELECT speak_cursor, speak_order_json FROM rooms WHERE id=?",
                (room_id,)).fetchone()
            order = (_jload(row["speak_order_json"], []) or []) if row else []
            cursor = max(int((row["speak_cursor"] if row else 0) or 0), len(order))
            if row:
                self._db.execute(
                    "UPDATE rooms SET speak_cursor=?, speak_state='round_done',"
                    " speak_awaiting_member_id=NULL, speak_awaiting_seq=NULL,"
                    " speak_awaiting_consumed_seq=NULL, speak_awaiting_since=NULL,"
                    " updated_at=? WHERE id=?", (cursor, now_iso(), room_id))
                self._db.commit()
        self.bus.publish("room.speak", {"room_id": room_id, "state": "round_done",
                                        "cursor": cursor,
                                        "reason": reason or "all_skipped"})
        room = self.get_room(room_id)
        return room or {}

    def interrupt_speak_turn(self, room_id: str, member_id: str, reason: str) -> bool:
        """主持人打断：清 awaiting、状态回 idle，**游标与 last_input_seq 都不动**。

        与 skip_speak_turn 的唯一差别是游标不前移 —— 被中断者仍然是
        「下一个该发言的人」，主持人可以直接再说「继续」把它重新叫起来。
        原子性裁决：只有当下确实是在等这个人，才允许清；否则返回 False，
        由调用方按「已经结束」处理（finish 赢了竞态）。

        注意持久态写 'idle' 而不是 'interrupted'：持久态只需要表达"没人在
        发言"，'interrupted' 是**事件**语义，由下面的 SSE 承载。把它写成持久
        state 会让重启后的房间永久卡在一个不存在的状态里。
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

    def clear_room_messages(self, room_id: str) -> int:
        """清屏：删掉本房间所有发言记录，并把增量游标一起归零。

        只 DELETE room_messages 是不够的：新消息会从 seq=1 重新开始，但
        room_members.last_input_seq 还停在旧的高水位，编排器的增量裁窗会
        把清空后的所有消息当成"已经读过"，从此谁都不再发言。投递状态也
        一并清掉，否则界面上还挂着上一次的记录，看着像没清干净。
        """
        with self._lock:
            row = self._db.execute(
                "SELECT COUNT(*) FROM room_messages WHERE room_id=?",
                (room_id,)).fetchone()
            count = int(row[0] or 0) if row else 0
            self._db.execute(
                "DELETE FROM room_messages WHERE room_id=?", (room_id,))
            self._db.execute(
                "DELETE FROM room_deliveries WHERE room_id=?", (room_id,))
            self._db.execute(
                "UPDATE room_members SET last_input_seq=0 WHERE room_id=?",
                (room_id,))
            self._db.execute(
                "UPDATE rooms SET speak_cursor=0, speak_state='idle',"
                " speak_awaiting_member_id=NULL, speak_awaiting_seq=NULL,"
                " speak_awaiting_consumed_seq=NULL, speak_awaiting_since=NULL,"
                " updated_at=? WHERE id=?", (now_iso(), room_id))
            self._db.commit()
        self._audit("room.messages_cleared", artifact_id=room_id,
                    payload={"count": count})
        self.bus.publish("room.messages_cleared",
                         {"room_id": room_id, "count": count})
        return count

    def reset_speak_round(self, room_id: str) -> dict:
        """主持人显式「再来一轮」：cursor=0、state=idle、清 awaiting；
        不动任何成员的 last_input_seq，也不自动投递。"""
        with self._lock:
            self._db.execute(
                "UPDATE rooms SET speak_cursor=0, speak_state='idle',"
                " speak_awaiting_member_id=NULL, speak_awaiting_seq=NULL,"
                " speak_awaiting_consumed_seq=NULL, speak_awaiting_since=NULL,"
                " updated_at=? WHERE id=?", (now_iso(), room_id))
            self._db.commit()
        room = self.get_room(room_id)
        self.bus.publish("room.speak", {"room_id": room_id, "state": "idle",
                                        "cursor": 0, "reason": "restart"})
        return room

    def get_member_input_seq(self, room_id: str, member_id: str) -> int:
        with self._lock:
            row = self._db.execute(
                "SELECT last_input_seq FROM room_members"
                " WHERE room_id=? AND member_id=?", (room_id, member_id)).fetchone()
        return int(row["last_input_seq"] or 0) if row else 0

    def set_member_input_seq(self, room_id: str, member_id: str, seq: int) -> None:
        """单调推进：SET last_input_seq=MAX(last_input_seq, ?)。"""
        with self._lock:
            self._db.execute(
                "UPDATE room_members SET last_input_seq=MAX(last_input_seq,?)"
                " WHERE room_id=? AND member_id=?", (int(seq or 0), room_id, member_id))
            self._db.commit()

    def incremental_messages(self, room_id: str, after_seq: int,
                             limit: int = 200) -> list:
        """增量窗口：seq > 游标、可见明文（text/voice）、升序。
        activity/status 噪音永不进窗口。
        """
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM room_messages WHERE room_id=? AND seq>?"
                " AND kind IN ('text','voice') AND state='visible'"
                " ORDER BY seq ASC LIMIT ?",
                (room_id, int(after_seq or 0), int(limit or 200))).fetchall()
        return [self._row_to_message(r) for r in rows]

    def update_room_message_audio(self, room_id: str, seq: int,
                                  audio_path: str, engine: str, voice: str) -> None:
        """把 TTS 合成结果的站内 URL 与引擎/音色回填到消息行。"""
        with self._lock:
            self._db.execute(
                "UPDATE room_messages SET audio_path=?, audio_engine=?, audio_voice=?"
                " WHERE room_id=? AND seq=?",
                (audio_path, engine, voice, room_id, int(seq)))
            self._db.commit()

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
        # 作者名 → member_id 兜底：agent 回写常常只带 author（MCP 老参数），
        # 没有 member_id 就没法做指纹去重、TTS 归因、游标推进。
        # 只对 bot/agent 发言做，且只归因到非 human 成员；
        # host/人自己发言保持原样，避免改变既有重复文本的行为。
        if not member_id and author and role == "bot" \
                and (p.get("source") or "agent") == "agent":
            _m = self.find_member(room_id, author)
            if _m and _m.get("role") != "human":
                member_id = _m["member_id"]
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
                    "focus_current,fingerprint,audio_path,audio_engine,audio_voice,created_at)"
                    " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (room_id, seq, p.get("task_id") or room.get("task_id"), role, author,
                     member_id, text, kind, p.get("source") or "agent", p.get("reply_to"),
                     _jdump(mentions), idem, p.get("state") or "visible",
                     1 if p.get("focus_current") else 0, fingerprint,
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

        listening 同样不算：它是「听见但不回」，没有起 turn、没有烧 token，
        根本不是一次投递。只数 skipped 的旧写法会让 9 人房里主持人闲聊 3 句就攒出
        24 条 listening，直接撞上 20 次预算 → 「下一位」永远返回
        speak-budget-exhausted（房间看着一切正常却推不动，极难排查）。
        """
        with self._lock:
            return self._db.execute(
                "SELECT COUNT(*) FROM room_deliveries"
                " WHERE room_id=? AND state NOT IN ('skipped','listening')",
                (room_id,)).fetchone()[0]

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
        keys = row.keys()
        out = {"id": row["id"], "name": row["name"],
               "respond_policy": row["respond_policy"],
               "bulletin": row["bulletin"] or "", "task_id": row["task_id"],
               "created_at": row["created_at"], "updated_at": row["updated_at"]}
        # 迁移前的老行没有 speak_* 列：读不到就按中性默认值给，别让前端炸。
        out["speak_order"] = (_jload(row["speak_order_json"], []) or []
                              if "speak_order_json" in keys else [])
        out["speak_cursor"] = int(row["speak_cursor"] or 0) if "speak_cursor" in keys else 0
        out["speak_state"] = (row["speak_state"] or "idle") if "speak_state" in keys else "idle"
        out["speak_awaiting_member_id"] = (
            (row["speak_awaiting_member_id"] or "")
            if "speak_awaiting_member_id" in keys else "")
        out["speak_awaiting_seq"] = (
            int(row["speak_awaiting_seq"] or 0) if "speak_awaiting_seq" in keys else 0)
        out["speak_awaiting_consumed_seq"] = (
            int(row["speak_awaiting_consumed_seq"] or 0)
            if "speak_awaiting_consumed_seq" in keys else 0)
        out["speak_awaiting_since"] = (
            (row["speak_awaiting_since"] or "") if "speak_awaiting_since" in keys else "")
        # 语音开关：NULL / 缺列都按 1（开）处理。这是"语音室"的默认形态，
        # 老房间升级上来不该突然只剩文字。
        raw_voice = row["voice_enabled"] if "voice_enabled" in keys else None
        out["voice_enabled"] = 0 if raw_voice is not None and not int(raw_voice) else 1
        # 人数上限：NULL / 缺列 / 脏值一律按默认 6（读接口不能因为一行脏数据 500）。
        out["capacity"] = _coerce_capacity(
            row["capacity"] if "capacity" in keys else None)
        # 主持话筒：NULL / 缺列都按 1（开）—— 建好的房间默认能说话，
        # 不该升级上来突然变哑巴。
        raw_mic = row["host_mic_on"] if "host_mic_on" in keys else None
        out["host_mic_on"] = 0 if raw_mic is not None and not int(raw_mic) else 1
        return out

    def _row_to_member(self, row) -> dict:
        keys = row.keys()
        out = {"member_id": row["member_id"], "room_id": row["room_id"],
               "display_name": row["display_name"], "role": row["role"],
               "session_key": row["session_key"] or "", "model": row["model"],
               "created_at": row["created_at"]}
        # 迁移前的老行没有这几列：读不到的按 None 给，别让前端炸。
        out["tts_engine"] = row["tts_engine"] if "tts_engine" in keys else None
        out["tts_voice"] = row["tts_voice"] if "tts_voice" in keys else None
        # 增量游标：老行读不到按 0，等于「从房间开头开始消费」。
        out["last_input_seq"] = (
            int(row["last_input_seq"] or 0) if "last_input_seq" in keys else 0)
        # 身份/输入方式/人格一律归一，绝不让前端碰到 None：
        # input_mode 老行（或极端竞态下）可能是 NULL，按 "model" 兜底；
        # is_host 统一成 int 0/1（前端直接当布尔用）；
        # character/background/profile_json 统一成字符串，空串表示"没设定"。
        out["input_mode"] = (
            (row["input_mode"] if "input_mode" in keys else None) or "model")
        out["is_host"] = int(
            (row["is_host"] if "is_host" in keys else 0) or 0)
        out["character"] = (
            (row["character"] if "character" in keys else None) or "")
        out["background"] = (
            (row["background"] if "background" in keys else None) or "")
        out["profile_json"] = (
            (row["profile_json"] if "profile_json" in keys else None) or "")
        # 把成员专属字段从 profile_json 摊平成顶层字段：编辑表单要回填它们，
        # 否则"改包名"界面上永远显示空，用户以为没保存成功。
        profile = {}
        try:
            profile = json.loads(out["profile_json"] or "{}") or {}
        except (json.JSONDecodeError, TypeError):
            profile = {}
        if not isinstance(profile, dict):
            profile = {}
        for field in ("android_app_package", "adb_device_id", "audio_device",
                      "android_app_config_json"):
            out[field] = str(profile.get(field) or "")
        # 禁言：老行/缺列按 0（不禁言）。归一成 int 0/1，前端直接当布尔用。
        out["muted"] = 1 if int(
            (row["muted"] if "muted" in keys else 0) or 0) else 0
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
        # 老库没有这列：按 0 处理（旧的增量窗口语义），不会让禁言补读丢内容。
        out["focus_current"] = (int(row["focus_current"] or 0)
                                if "focus_current" in keys else 0)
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

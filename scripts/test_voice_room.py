"""语音聊天室的回归测试：数据模型、去重、点名制路由、TTS/ASR 模块。

只测逻辑，不测「机器上装没装模型」—— 那些是环境问题，
换台机器结论就变了，不该进回归测试。要探环境用 scripts/_probe_*.py。

跑法：python scripts/test_voice_room.py
"""
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import artifacts_store as store_mod
import room_orchestrator as orch
import voice_asr as asr
import voice_tts as tts


def make_store():
    return store_mod.ArtifactStore(tempfile.mkdtemp())


# --------------------------------------------------------------- 数据模型


class SchemaTests(unittest.TestCase):
    def test_host_role_and_rollcall_policy_exist(self):
        self.assertIn("host", store_mod.ROOM_ROLES)
        self.assertIn("rollcall", store_mod.ROOM_POLICIES)
        self.assertIn("voice", store_mod.ROOM_KINDS)

    def test_host_member_requires_session_key(self):
        """模型成员（含主持人）的 session_key 由后端自动生成；话筒主持人没有会话是合法形态。

        v2 起「主持人」是身份、不是职能：同为主持人，可以是模型自动执行
        （input_mode=model），也可以是人在话筒后面说（input_mode=microphone）。
        会话键不要求用户手填 —— 后端给每个模型成员生成一个独占键。
        """
        s = make_store()
        rid = s.create_room({"name": "r"})["id"]
        # 模型主持人没传会话键 → 自动生成，不再报错
        m = s.add_room_member(rid, {"display_name": "h",
                                    "input_mode": "model", "is_host": 1})
        self.assertTrue(m["session_key"])
        self.assertTrue(m["session_key"].startswith("pilotv-"))
        self.assertEqual(m["role"], "host")
        self.assertEqual(m["is_host"], 1)
        self.assertEqual(m["input_mode"], "model")
        # 另一个房间里的话筒主持人：合法，且不会留下无用的会话键
        rid2 = s.create_room({"name": "r2"})["id"]
        h2 = s.add_room_member(rid2, {"display_name": "话筒主持", "role": "host"})
        self.assertEqual(h2["is_host"], 1)
        self.assertEqual(h2["input_mode"], "microphone")
        self.assertEqual(h2["session_key"], "")
        s.close()

    def test_member_tts_fields_roundtrip(self):
        s = make_store()
        rid = s.create_room({"name": "r"})["id"]
        m = s.add_room_member(rid, {
            "display_name": "w", "role": "worker", "session_key": "sk",
            "tts_engine": "edge-tts", "tts_voice": "zh-CN-XiaoxiaoNeural"})
        self.assertEqual(m["tts_engine"], "edge-tts")
        self.assertEqual(m["tts_voice"], "zh-CN-YunxiNeural".replace("Yunxi", "Xiaoxiao"))
        # 只改音色，引擎要保留
        m2 = s.update_room_member(rid, m["member_id"],
                                  {"tts_voice": "zh-CN-YunxiNeural"})
        self.assertEqual(m2["tts_engine"], "edge-tts")
        self.assertEqual(m2["tts_voice"], "zh-CN-YunxiNeural")
        s.close()

    def test_message_audio_fields_roundtrip(self):
        s = make_store()
        rid = s.create_room({"name": "r"})["id"]
        m = s.add_room_member(rid, {"display_name": "w", "role": "worker",
                                    "session_key": "sk"})
        msg, _ = s.post_room_message(rid, {
            "text": "hi", "kind": "voice", "member_id": m["member_id"],
            "audio_path": "/api/artifacts/voice/audio/x.mp3",
            "audio_engine": "edge-tts", "audio_voice": "zh-CN-XiaoxiaoNeural"})
        self.assertEqual(msg["kind"], "voice")
        self.assertEqual(msg["audio_engine"], "edge-tts")
        self.assertEqual(msg["audio_voice"], "zh-CN-XiaoxiaoNeural")
        s.close()


class DeleteRoomTests(unittest.TestCase):
    """删除整间房：四张表级联清空，且不误伤其它房间。"""

    def _conn(self, s):
        return s._db

    def test_delete_room_cascades_all_tables(self):
        s = make_store()
        try:
            rid = s.create_room({"name": "待删房"})["id"]
            other = s.create_room({"name": "保留房"})["id"]
            s.add_room_member(rid, {"display_name": "主持人", "role": "host",
                                    "session_key": "sk-h"})
            msg, _ = s.post_room_message(rid, {"text": "你好", "role": "user"})
            s.record_delivery(rid, msg["seq"], "member-x", "delivered")
            # 另一间房也放一条，验证删除是精确按 room_id 的。
            s.post_room_message(other, {"text": "保留的消息", "role": "user"})

            def counts(target):
                c = self._conn(s)
                return {
                    "rooms": c.execute("SELECT COUNT(*) FROM rooms WHERE id=?", (target,)).fetchone()[0],
                    "members": c.execute("SELECT COUNT(*) FROM room_members WHERE room_id=?", (target,)).fetchone()[0],
                    "messages": c.execute("SELECT COUNT(*) FROM room_messages WHERE room_id=?", (target,)).fetchone()[0],
                    "deliveries": c.execute("SELECT COUNT(*) FROM room_deliveries WHERE room_id=?", (target,)).fetchone()[0],
                }

            self.assertTrue(all(v > 0 for v in counts(rid).values()), counts(rid))
            self.assertTrue(s.delete_room(rid))
            self.assertEqual(counts(rid), {"rooms": 0, "members": 0,
                                           "messages": 0, "deliveries": 0})
            self.assertIsNone(s.get_room(rid))
            # 保留房的消息仍在。
            self.assertEqual(counts(other)["messages"], 1)
        finally:
            s.close()

    def test_delete_missing_room_returns_false(self):
        s = make_store()
        try:
            self.assertFalse(s.delete_room("room_does_not_exist"))
        finally:
            s.close()


class MigrationTests(unittest.TestCase):
    """老库（没有新列）必须能直接打开。"""

    OLD_SCHEMA = """
    CREATE TABLE rooms (id TEXT PRIMARY KEY, name TEXT NOT NULL,
        respond_policy TEXT NOT NULL DEFAULT 'mentions', bulletin TEXT,
        task_id TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE room_members (member_id TEXT PRIMARY KEY, room_id TEXT NOT NULL,
        display_name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'worker',
        session_key TEXT, model TEXT, created_at TEXT,
        UNIQUE(room_id, display_name));
    CREATE TABLE room_messages (room_id TEXT NOT NULL, seq INTEGER NOT NULL,
        task_id TEXT, role TEXT NOT NULL DEFAULT 'bot', author TEXT,
        member_id TEXT, text TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'text',
        source TEXT NOT NULL DEFAULT 'agent', reply_to INTEGER,
        mentions_json TEXT, idempotency_key TEXT,
        state TEXT NOT NULL DEFAULT 'visible', created_at TEXT,
        PRIMARY KEY (room_id, seq));
    CREATE TABLE room_deliveries (room_id TEXT NOT NULL, msg_seq INTEGER NOT NULL,
        member_id TEXT NOT NULL, state TEXT NOT NULL, item_id TEXT,
        reason TEXT, created_at TEXT, PRIMARY KEY (room_id, msg_seq, member_id));
    """

    def _old_db(self, extra=""):
        import sqlite3
        d = tempfile.mkdtemp()
        conn = sqlite3.connect(str(Path(d) / "artifacts.db"))
        conn.executescript(self.OLD_SCHEMA + extra)
        conn.commit()
        conn.close()
        return d

    def test_old_db_opens_and_gains_columns(self):
        d = self._old_db(
            "INSERT INTO rooms VALUES ('r1','老房间','mentions',NULL,NULL,"
            "'2026-01-01','2026-01-01');"
            "INSERT INTO room_members VALUES ('m1','r1','老成员','worker',"
            "'sk1','model-x','2026-01-01');")
        s = store_mod.ArtifactStore(d)
        room = s.get_room("r1")
        self.assertEqual(room["name"], "老房间")
        member = room["members"][0]
        # 新列在老行上要是 None，不能 KeyError
        self.assertIsNone(member["tts_engine"])
        self.assertIsNone(member["tts_voice"])
        s.close()

    def test_old_db_messages_gain_audio_columns(self):
        d = self._old_db(
            "INSERT INTO room_messages VALUES ('r1',1,NULL,'bot','老成员','m1',"
            "'老消息','text','agent',NULL,NULL,NULL,'visible','2026-01-01');")
        s = store_mod.ArtifactStore(d)
        msg = s.room_messages("r1")[0]
        for col in ("fingerprint", "audio_path", "audio_engine", "audio_voice"):
            self.assertIn(col, msg)
            self.assertIsNone(msg[col])
        s.close()

    def test_old_db_with_duplicate_fingerprints_migrates(self):
        """老数据里同一个人说过两遍同样的话，建唯一索引前要去重。"""
        # 老 room_messages 是 14 列（不含 fingerprint/audio_*），
        # 所以每条 INSERT 给 14 个值。多写一个就会
        # "has 14 columns but 15 values were supplied"。
        d = self._old_db(
            "INSERT INTO rooms VALUES ('r','老房间','mentions',NULL,NULL,"
            "'2026-01-01','2026-01-01');"
            "INSERT INTO room_messages VALUES "
            "('r',1,NULL,'bot','A','mA','一样的话','text','agent',NULL,NULL,"
            "NULL,'visible','t');"
            "INSERT INTO room_messages VALUES "
            "('r',2,NULL,'bot','A','mA','一样的话','text','agent',NULL,NULL,"
            "NULL,'visible','t');"
            "INSERT INTO room_messages VALUES "
            "('r',3,NULL,'bot','A','mA','另一句','text','agent',NULL,NULL,"
            "NULL,'visible','t');")
        s = store_mod.ArtifactStore(d)
        # 迁移会补 fingerprint 列（老行都是 NULL），唯一索引只约束非空指纹，
        # 所以这里三条都该留着；真正去重发生在新消息写入时。
        seqs = [m["seq"] for m in s.room_messages("r")]
        self.assertEqual(seqs, [1, 2, 3])
        # 再发一条和 seq=1 内容相同的，应该被去重挡住
        m = s.add_room_member("r", {"display_name": "A", "role": "worker",
                                    "session_key": "sk"})
        msg, created = s.post_room_message("r", {
            "text": "一样的话", "member_id": m["member_id"]})
        # seq=1 的 member_id 也是 mA，但指纹列当时是 NULL，
        # 所以这条是新指纹 —— 只要不报错就说明迁移后的索引可用。
        self.assertTrue(created)
        s.close()


# ----------------------------------------------------------------- 去重


# ---------------------------------------- 第二轮：身份 / 输入方式 / 人格迁移


class IdentityMigrationTests(unittest.TestCase):
    """老库只有 role 一列 → 一次性搬到 (is_host, input_mode)。

    五条回填 SQL 的守卫都是 `input_mode IS NULL`，所以「启动两次」是这套迁移
    最重要的性质：第二次不许覆盖用户后来的编辑。
    """

    OLD_SCHEMA = MigrationTests.OLD_SCHEMA
    _old_db = MigrationTests._old_db

    def _member(self, s, mid):
        with s._lock:
            row = s._db.execute(
                "SELECT * FROM room_members WHERE member_id=?", (mid,)).fetchone()
        return s._row_to_member(row)

    def test_migrate_adds_identity_columns_idempotent(self):
        d = self._old_db(
            "INSERT INTO rooms VALUES ('r1','老房间','mentions',NULL,NULL,"
            "'2026-01-01','2026-01-01');"
            "INSERT INTO room_members VALUES ('m1','r1','老成员','worker',"
            "'sk1','model-x','2026-01-01');")
        s = store_mod.ArtifactStore(d)
        m = self._member(s, "m1")
        # 老行迁移后：字段齐全、input_mode 不为 NULL
        self.assertEqual(m["input_mode"], "model")
        self.assertEqual(m["is_host"], 0)
        self.assertEqual(m["character"], "")
        self.assertEqual(m["background"], "")
        # 用户改成话筒输入（这一行从此不再满足 input_mode IS NULL）
        s.update_room_member("r1", "m1", {"input_mode": "microphone"})
        s.close()
        # 第二次启动：不抛异常，且绝不覆盖用户编辑
        s2 = store_mod.ArtifactStore(d)
        m2 = self._member(s2, "m1")
        self.assertEqual(m2["input_mode"], "microphone",
                         "第二次启动把用户的编辑覆盖回 model 了")
        s2.close()

    def test_backfill_host_human_worker_reviewer(self):
        d = self._old_db(
            "INSERT INTO rooms VALUES ('r1','a','mentions',NULL,NULL,'2026-01-01','2026-01-01');"
            "INSERT INTO rooms VALUES ('r2','b','mentions',NULL,NULL,'2026-01-01','2026-01-01');"
            "INSERT INTO rooms VALUES ('r3','c','mentions',NULL,NULL,'2026-01-01','2026-01-01');"
            "INSERT INTO rooms VALUES ('r4','d','mentions',NULL,NULL,'2026-01-01','2026-01-01');"
            "INSERT INTO rooms VALUES ('r5','e','mentions',NULL,NULL,'2026-01-01','2026-01-01');"
            "INSERT INTO room_members VALUES "
            "('m-h1','r1','模型主持','host','sk-h','x','2026-01-01');"
            "INSERT INTO room_members VALUES "
            "('m-h2','r2','话筒主持','host',NULL,'x','2026-01-01');"
            "INSERT INTO room_members VALUES "
            "('m-hu','r3','观众','human',NULL,'x','2026-01-01');"
            "INSERT INTO room_members VALUES "
            "('m-w','r4','工程师','worker','sk-w','x','2026-01-01');"
            "INSERT INTO room_members VALUES "
            "('m-r','r5','评审','reviewer','sk-r','x','2026-01-01');")
        s = store_mod.ArtifactStore(d)
        got = {mid: (self._member(s, mid)["is_host"],
                     self._member(s, mid)["input_mode"])
               for mid in ("m-h1", "m-h2", "m-hu", "m-w", "m-r")}
        self.assertEqual(got["m-h1"], (1, "model"))
        self.assertEqual(got["m-h2"], (1, "microphone"))
        self.assertEqual(got["m-hu"], (0, "microphone"))
        self.assertEqual(got["m-w"], (0, "model"))
        self.assertEqual(got["m-r"], (0, "model"))
        s.close()

    def test_backfill_host_singleton_converges(self):
        """同房两个 role='host' → 只留最早那个（created_at, member_id）。"""
        d = self._old_db(
            "INSERT INTO rooms VALUES ('r1','x','mentions',NULL,NULL,'2026-01-01','2026-01-01');"
            "INSERT INTO room_members VALUES "
            "('m-late','r1','后来的','host','sk-2','x','2026-03-01');"
            "INSERT INTO room_members VALUES "
            "('m-early','r1','最早的','host','sk-1','x','2026-01-01');")
        s = store_mod.ArtifactStore(d)
        self.assertEqual(self._member(s, "m-early")["is_host"], 1)
        self.assertEqual(self._member(s, "m-late")["is_host"], 0)
        s.close()

    def test_backfill_unknown_role_falls_back_to_model(self):
        """role 为空/未知/纯空白 → 模型控制、非主持（绝不悄悄变成主持人）。

        老库的 role 是 NOT NULL，所以「NULL」这一档在旧库里等价于空串，
        这里用空串与纯空白各覆盖一次。
        """
        d = self._old_db(
            "INSERT INTO rooms VALUES ('r1','x','mentions',NULL,NULL,'2026-01-01','2026-01-01');"
            "INSERT INTO room_members VALUES ('m-1','r1','空角色','',NULL,'x','2026-01-01');"
            "INSERT INTO room_members VALUES ('m-2','r1','怪角色','reviewer2',NULL,'x','2026-01-01');"
            "INSERT INTO room_members VALUES ('m-3','r1','空白角色','   ',NULL,'x','2026-01-01');")
        s = store_mod.ArtifactStore(d)
        for mid in ("m-1", "m-2", "m-3"):
            m = self._member(s, mid)
            self.assertEqual((m["is_host"], m["input_mode"]), (0, "model"))
        s.close()


class IdentityValidationTests(unittest.TestCase):
    """建/改成员时对 input_mode / is_host 的校验。"""

    def test_add_member_input_mode_enum(self):
        s = make_store()
        rid = s.create_room({"name": "r"})["id"]
        with self.assertRaises(ValueError):
            s.add_room_member(rid, {"display_name": "x", "input_mode": "screen"})
        # external_audio 是枚举里合法的（本轮只做枚举，不采集）
        m = s.add_room_member(rid, {"display_name": "外音", "input_mode": "external_audio"})
        self.assertEqual(m["input_mode"], "external_audio")
        self.assertEqual(m["session_key"], "")
        s.close()

    def test_add_member_model_auto_session(self):
        s = make_store()
        rid = s.create_room({"name": "r"})["id"]
        # 模型成员不填会话键 → 后端自动生成独占键；两次生成不能撞车
        a = s.add_room_member(rid, {"display_name": "a", "input_mode": "model"})
        b = s.add_room_member(rid, {"display_name": "b", "input_mode": "model"})
        self.assertTrue(a["session_key"])
        self.assertTrue(b["session_key"])
        self.assertNotEqual(a["session_key"], b["session_key"])
        # 用户显式指定仍然尊重（老数据/外部客户端兼容）
        c = s.add_room_member(rid, {"display_name": "c", "input_mode": "model",
                                    "session_key": "sk-custom"})
        self.assertEqual(c["session_key"], "sk-custom")
        # 话筒成员就算误传了会话也要落成 NULL：人的嘴没有 sessionKey
        m = s.add_room_member(rid, {"display_name": "人", "input_mode": "microphone",
                                    "session_key": "sk-ignore"})
        self.assertEqual(m["session_key"], "")
        s.close()

    def test_second_host_rejected(self):
        s = make_store()
        rid = s.create_room({"name": "r"})["id"]
        s.add_room_member(rid, {"display_name": "主持", "is_host": 1,
                                "session_key": "sk-a"})
        with self.assertRaises(ValueError):
            s.add_room_member(rid, {"display_name": "第二个主持", "is_host": 1,
                                    "session_key": "sk-b"})
        # 非主持随意加
        m = s.add_room_member(rid, {"display_name": "普通", "session_key": "sk-c"})
        self.assertEqual(m["is_host"], 0)
        s.close()

    def test_zero_host_allowed(self):
        """裁决 2：不强制恰好 1 个主持人，0 个也能建。"""
        s = make_store()
        rid = s.create_room({"name": "r"})["id"]
        s.add_room_member(rid, {"display_name": "a", "session_key": "sk-a"})
        self.assertEqual(len(s.list_room_members(rid)), 1)
        s.close()

    def test_update_member_to_second_host_swaps(self):
        """升另一位当主持人 = 换位，不是报错。

        旧语义是 raise（"主持人至多 1 个"）。自从"唯一主持人不能删"这条闸门
        落地后，raise 会造成死锁：删不掉旧主持，也升不了新主持，主持人永远换
        不了。现在改成在同一个事务里把原主持人降级 —— 不变量("任何时刻至多
        1 个主持人")仍然成立，用户也有了一条换人的正常路径。
        """
        s = make_store()
        rid = s.create_room({"name": "r"})["id"]
        s.add_room_member(rid, {"display_name": "主持", "is_host": 1,
                                "session_key": "sk-a"})
        b = s.add_room_member(rid, {"display_name": "b", "session_key": "sk-b"})
        promoted = s.update_room_member(rid, b["member_id"], {"is_host": 1})
        self.assertEqual(promoted["is_host"], 1)
        members = s.list_room_members(rid)
        hosts = [m for m in members if m["is_host"]]
        self.assertEqual([m["member_id"] for m in hosts], [b["member_id"]])
        old_host = next(m for m in members if m["display_name"] == "主持")
        self.assertEqual(old_host["is_host"], 0, "原主持人必须被降级")
        # 把主持人自己再改一次不该撞自己
        again = s.update_room_member(rid, b["member_id"], {"is_host": 1})
        self.assertEqual(again["is_host"], 1)
        self.assertEqual(len([m for m in s.list_room_members(rid) if m["is_host"]]), 1)
        s.close()

    def test_character_background_roundtrip(self):
        """人格是自由文本，原样存取；空 = 未设定（不编造默认人设）。"""
        s = make_store()
        rid = s.create_room({"name": "r"})["id"]
        m = s.add_room_member(rid, {
            "display_name": "老王", "session_key": "sk-w",
            "character": "说话慢、爱打比方，遇到分歧先复述对方观点",
            "background": "做过十年分布式存储，熟悉 Raft 与一致性哈希"})
        self.assertEqual(m["character"], "说话慢、爱打比方，遇到分歧先复述对方观点")
        self.assertEqual(m["background"], "做过十年分布式存储，熟悉 Raft 与一致性哈希")
        m2 = s.add_room_member(rid, {"display_name": "小李", "session_key": "sk-l"})
        self.assertEqual(m2["character"], "")
        self.assertEqual(m2["background"], "")
        # 只改性格，背景要保留
        m3 = s.update_room_member(rid, m["member_id"], {"character": "改成话多"})
        self.assertEqual(m3["character"], "改成话多")
        self.assertEqual(m3["background"], "做过十年分布式存储，熟悉 Raft 与一致性哈希")
        s.close()

    def test_legacy_role_payload_keeps_working(self):
        """老调用方只给 role 时不能被降级成 worker（与回填映射一致）。"""
        s = make_store()
        rid = s.create_room({"name": "r"})["id"]
        h = s.add_room_member(rid, {"display_name": "主持", "role": "host",
                                    "session_key": "sk-h"})
        self.assertEqual((h["is_host"], h["input_mode"], h["role"]), (1, "model", "host"))
        rid2 = s.create_room({"name": "r2"})["id"]
        hu = s.add_room_member(rid2, {"display_name": "观众", "role": "human"})
        self.assertEqual((hu["is_host"], hu["input_mode"], hu["role"]),
                         (0, "microphone", "human"))
        # role 只是镜像：改 input_mode 之后镜像跟着变（改成模型必须补会话）
        up = s.update_room_member(rid2, hu["member_id"],
                                 {"input_mode": "model", "session_key": "sk-hu"})
        self.assertEqual(up["role"], "worker")
        s.close()


class SpeakOrderFilterTests(unittest.TestCase):
    """发言顺序表只收模型成员：话筒/外部音源不参与轮次。"""

    def setUp(self):
        self.s = make_store()
        self.rid = self.s.create_room({"name": "r"})["id"]
        self.model = self.s.add_room_member(
            self.rid, {"display_name": "agent", "session_key": "sk-a"})
        self.mic = self.s.add_room_member(
            self.rid, {"display_name": "话筒人", "input_mode": "microphone"})

    def tearDown(self):
        self.s.close()

    def test_speak_order_rejects_non_model(self):
        with self.assertRaises(ValueError):
            self.s.set_speak_order(self.rid, [self.model["member_id"],
                                              self.mic["member_id"]])
        # 只放模型成员可以
        self.s.set_speak_order(self.rid, [self.model["member_id"]])
        self.assertEqual(self.s.get_room(self.rid)["speak_cursor"], 0)

    def test_append_speak_member_rejects_non_model(self):
        with self.assertRaises(ValueError):
            self.s.append_speak_member(self.rid, self.mic["member_id"])
        order = self.s.append_speak_member(self.rid, self.model["member_id"])
        self.assertEqual(order, [self.model["member_id"]])

    def test_speak_order_accepts_android_app(self):
        """安卓 App 成员由 ADB 适配器代发，和模型一样能排入发言顺序。"""
        app = self.s.add_room_member(
            self.rid, {"display_name": "小平板", "input_mode": "android_app",
                       "android_app_package": "com.google.android.apps.bard"})
        self.s.set_speak_order(self.rid, [app["member_id"],
                                          self.model["member_id"]])
        self.assertEqual(self.s.get_room(self.rid)["speak_order"],
                         [app["member_id"], self.model["member_id"]])

    def test_append_speak_member_accepts_android_app(self):
        app = self.s.add_room_member(
            self.rid, {"display_name": "小平板2", "input_mode": "android_app"})
        order = self.s.append_speak_member(self.rid, app["member_id"])
        self.assertEqual(order, [app["member_id"]])


class InterruptStoreTests(unittest.TestCase):
    """打断的存储层语义：清 awaiting、回 idle、游标与增量游标都不动。"""

    def setUp(self):
        self.s = make_store()
        self.rid = self.s.create_room({"name": "r", "respond_policy": "rollcall"})["id"]
        self.a = self.s.add_room_member(self.rid, {"display_name": "A",
                                                   "session_key": "sk-a"})
        self.b = self.s.add_room_member(self.rid, {"display_name": "B",
                                                   "session_key": "sk-b"})
        self.s.set_speak_order(self.rid, [self.a["member_id"], self.b["member_id"]])
        self.s.set_member_input_seq(self.rid, self.a["member_id"], 3)
        # A 正在发言：state=awaiting, cursor=0, consumed_seq=5
        self.assertTrue(self.s.begin_speak_turn(
            self.rid, self.a["member_id"], trigger_seq=6, consumed_seq=5))
        self.events = []
        self.s.bus.add_listener(lambda e, p: self.events.append((e, p)))

    def tearDown(self):
        self.s.close()

    def test_interrupt_keeps_cursor_and_input_seq(self):
        self.assertTrue(self.s.interrupt_speak_turn(
            self.rid, self.a["member_id"], "主持人打断"))
        room = self.s.get_room(self.rid)
        # 游标不前移：被中断者仍是「下一个该发言的人」
        self.assertEqual(room["speak_cursor"], 0)
        # last_input_seq 不动（内容没被消费，下一轮还能被重读）
        self.assertEqual(
            self.s.get_member_input_seq(self.rid, self.a["member_id"]), 3)
        # 持久态只回 idle，不写 interrupted
        self.assertEqual(room["speak_state"], "idle")
        self.assertEqual(room["speak_awaiting_member_id"], "")
        self.assertFalse(room["speak_awaiting_seq"])

    def test_interrupt_publishes_event_not_state(self):
        self.s.interrupt_speak_turn(self.rid, self.a["member_id"], "主持人打断")
        speaks = [p for e, p in self.events if e == "room.speak"]
        interrupted = [p for p in speaks if p.get("state") == "interrupted"]
        self.assertEqual(len(interrupted), 1)
        self.assertEqual(interrupted[0]["member_id"], self.a["member_id"])
        self.assertEqual(interrupted[0]["cursor"], 0)
        self.assertEqual(interrupted[0]["reason"], "主持人打断")

    def test_interrupt_not_awaiting_returns_false(self):
        """没人被等着（或等的是别人）→ 不动，交给调用方按已结束处理。"""
        self.assertFalse(self.s.interrupt_speak_turn(
            self.rid, self.b["member_id"], "打错人"))
        self.assertTrue(self.s.interrupt_speak_turn(
            self.rid, self.a["member_id"], "正常"))
        # 已经 idle 了，再打断一次不再生效
        self.assertFalse(self.s.interrupt_speak_turn(
            self.rid, self.a["member_id"], "重复"))


class FingerprintTests(unittest.TestCase):
    def test_punctuation_and_space_insensitive(self):
        self.assertEqual(
            store_mod.message_fingerprint("我建议用方案 A，理由是省 token。"),
            store_mod.message_fingerprint("  我建议用方案 A，理由是省 token！ "))

    def test_repeated_punctuation_collapses(self):
        """「方案。！」和「方案。」是同一句，不能因为多一个点就判成不同。"""
        self.assertEqual(
            store_mod.message_fingerprint("方案可以。"),
            store_mod.message_fingerprint("方案可以。，"))

    def test_fullwidth_and_halfwidth_space_equal(self):
        self.assertEqual(
            store_mod.message_fingerprint("方案A更好"),
            store_mod.message_fingerprint("方案 A 更好"))

    def test_case_insensitive_for_latin(self):
        self.assertEqual(
            store_mod.message_fingerprint("用 Redis 做缓存"),
            store_mod.message_fingerprint("用 redis 做缓存"))

    def test_different_wording_not_deduped(self):
        """措辞不同就不该算重复，否则会把真正的多元意见压成一条。"""
        self.assertNotEqual(
            store_mod.message_fingerprint("我建议用方案 A。"),
            store_mod.message_fingerprint("或者也可以考虑方案 B。"))

    def test_different_numbers_not_deduped(self):
        self.assertNotEqual(
            store_mod.message_fingerprint("预算 3000 元"),
            store_mod.message_fingerprint("预算 5000 元"))

    def test_empty_text(self):
        self.assertEqual(store_mod.message_fingerprint(""), "")
        self.assertEqual(store_mod.message_fingerprint("   "), "")


class DedupeTests(unittest.TestCase):
    def test_same_content_blocked_for_same_member(self):
        s = make_store()
        rid = s.create_room({"name": "r"})["id"]
        m = s.add_room_member(rid, {"display_name": "w", "role": "worker",
                                    "session_key": "sk"})
        a, ca = s.post_room_message(rid, {
            "text": "我建议用方案 A。", "member_id": m["member_id"]})
        b, cb = s.post_room_message(rid, {
            "text": "  我建议用方案 A！ ", "member_id": m["member_id"]})
        self.assertTrue(ca)
        self.assertFalse(cb)
        self.assertTrue(b.get("dup_hit"))
        self.assertEqual(b.get("duplicate_of_seq"), a["seq"])
        s.close()

    def test_different_content_accepted(self):
        s = make_store()
        rid = s.create_room({"name": "r"})["id"]
        m = s.add_room_member(rid, {"display_name": "w", "role": "worker",
                                    "session_key": "sk"})
        s.post_room_message(rid, {"text": "方案 A", "member_id": m["member_id"]})
        _, created = s.post_room_message(rid, {
            "text": "方案 B", "member_id": m["member_id"]})
        self.assertTrue(created)
        s.close()

    def test_anonymous_messages_always_new(self):
        """没身份的消息不去重：人工随手打两遍同样的话不该被吞。"""
        s = make_store()
        rid = s.create_room({"name": "r"})["id"]
        _, c1 = s.post_room_message(rid, {"text": "随便说"})
        _, c2 = s.post_room_message(rid, {"text": "随便说"})
        self.assertTrue(c1)
        self.assertTrue(c2)
        s.close()

    def test_dedupe_can_be_disabled(self):
        s = make_store()
        rid = s.create_room({"name": "r"})["id"]
        m = s.add_room_member(rid, {"display_name": "w", "role": "worker",
                                    "session_key": "sk"})
        s.post_room_message(rid, {"text": "同一句", "member_id": m["member_id"]})
        msg, created = s.post_room_message(rid, {
            "text": "同一句", "member_id": m["member_id"], "dedupe": False})
        self.assertTrue(created)
        self.assertIsNone(msg["fingerprint"])
        s.close()

    def test_idempotency_key_still_works(self):
        """幂等键和内容指纹是两套机制，都要还在。"""
        s = make_store()
        rid = s.create_room({"name": "r"})["id"]
        m = s.add_room_member(rid, {"display_name": "w", "role": "worker",
                                    "session_key": "sk"})
        s.post_room_message(rid, {"text": "幂等", "member_id": m["member_id"],
                                  "idempotency_key": "k1"})
        msg, created = s.post_room_message(rid, {
            "text": "幂等", "member_id": m["member_id"], "idempotency_key": "k1"})
        self.assertFalse(created)
        self.assertTrue(msg.get("idem_hit"))
        s.close()

    def test_speech_history_for_prompt(self):
        s = make_store()
        rid = s.create_room({"name": "r"})["id"]
        m = s.add_room_member(rid, {"display_name": "w", "role": "worker",
                                    "session_key": "sk"})
        for t in ("第一句", "第二句", "第三句"):
            s.post_room_message(rid, {"text": t, "member_id": m["member_id"]})
        hist = s.member_speech_history(rid, m["member_id"], limit=2)
        self.assertEqual(len(hist), 2)
        # 新的在前
        self.assertEqual(hist[0]["text"], "第三句")
        s.close()


# ------------------------------------------------------------- 点名制


class RollcallTests(unittest.TestCase):
    def setUp(self):
        self.o = orch.RoomOrchestrator.__new__(orch.RoomOrchestrator)
        self.members = [
            # 第二轮起：身份看 is_host、发言来源看 input_mode，role 只是派生镜像。
            {"member_id": "m-host", "display_name": "小明", "role": "host",
             "is_host": 1, "input_mode": "model", "session_key": "sk-h"},
            {"member_id": "m-w", "display_name": "阿工程", "role": "worker",
             "is_host": 0, "input_mode": "model", "session_key": "sk-w"},
            {"member_id": "m-r", "display_name": "阿评审", "role": "reviewer",
             "is_host": 0, "input_mode": "model", "session_key": "sk-r"},
            {"member_id": "m-hu", "display_name": "观众", "role": "human",
             "is_host": 0, "input_mode": "microphone", "session_key": ""},
        ]
        self.room = {"id": "r1", "name": "语音室",
                     "respond_policy": "rollcall", "members": self.members}

    def test_named_members_get_delivered(self):
        msg = {"seq": 1, "author": "小明",
               "mentions": ["阿工程", "阿评审"], "text": "你们说说"}
        names = [m["display_name"] for m in self.o._targets(self.room, msg)]
        self.assertEqual(sorted(names), ["阿工程", "阿评审"])

    def test_unnamed_host_leaves_all_listening(self):
        """没点名：没人该开口，但全员都在听。"""
        msg = {"seq": 2, "author": "小明", "mentions": [], "text": "大家想想"}
        self.assertEqual(self.o._targets(self.room, msg), [])
        listening = [m["display_name"] for m in self.o._listening_targets(self.room, msg)]
        self.assertEqual(sorted(listening), ["阿工程", "阿评审"])

    def test_host_itself_not_a_target(self):
        """主持人自己不该被投递 —— 别回灌给自己。"""
        msg = {"seq": 3, "author": "小明", "mentions": ["小明", "阿工程"],
               "text": "@小明 @阿工程"}
        names = [m["display_name"] for m in self.o._targets(self.room, msg)]
        self.assertEqual(names, ["阿工程"])

    def test_human_members_never_delivered(self):
        msg = {"seq": 4, "author": "小明", "mentions": ["观众"], "text": "x"}
        names = [m["display_name"] for m in self.o._targets(self.room, msg)]
        self.assertEqual(names, [])

    def test_off_policy_delivers_nothing(self):
        room = dict(self.room, respond_policy="off")
        msg = {"seq": 5, "author": "小明", "mentions": ["阿工程"], "text": "x"}
        self.assertEqual(self.o._targets(room, msg), [])
        self.assertEqual(self.o._listening_targets(room, msg), [])

    def test_other_policies_have_no_listening_state(self):
        """listening 是点名制专属；别的策略「听」和「说」是同一件事。"""
        msg = {"seq": 6, "author": "小明", "mentions": [], "text": "x"}
        for policy in ("mentions", "everyone", "member"):
            room = dict(self.room, respond_policy=policy)
            self.assertEqual(self.o._listening_targets(room, msg), [],
                             f"policy={policy} 不该有 listening")

    def test_instruction_marks_host_and_history(self):
        class FakeStore:
            def member_speech_history(self, rid, mid, limit=12):
                return [{"seq": 5, "text": "我建议用方案 A", "created_at": "x"},
                        {"seq": 3, "text": "先看数据", "created_at": "x"}]

        self.o.store = FakeStore()
        worker = self.members[1]
        msg = {"seq": 7, "author": "小明", "text": "@阿工程 你说说看"}
        text = self.o._instruction(self.room, worker, msg)
        # 主持人要标出来
        self.assertIn("小明（主持人）", text)
        # 历史发言要带上，且按时间顺序
        self.assertIn("你此前在这个房间说过的话", text)
        self.assertLess(text.index("先看数据"), text.index("我建议用方案 A"))
        # 要有「别重复」的提示
        self.assertIn("不要重复", text)


# ------------------------------------------------------------------ TTS


class TtsTests(unittest.TestCase):
    def test_two_engines_registered(self):
        ids = [e["id"] for e in tts.list_engines()]
        self.assertIn("windows-sapi", ids)
        self.assertIn("edge-tts", ids)

    def test_unknown_engine_raises_unavailable(self):
        with self.assertRaises(tts.TTSError) as ctx:
            tts.get_engine("nope")
        self.assertEqual(ctx.exception.kind, tts.ERR_UNAVAILABLE)

    def test_voice_name_is_sanitized(self):
        """音色名要进 shell，不清洗会有注入风险。"""
        clean = tts.WindowsSapiEngine._clean_voice("Microsoft Huihui Desktop'; rm -rf /;")
        self.assertNotIn(";", clean)
        self.assertNotIn(" ", clean)
        self.assertNotIn("'", clean)

    def test_audio_path_uses_uuid_not_user_input(self):
        """文件名不能带用户输入：空格/引号/中文会搞坏路径。"""
        d = tempfile.mkdtemp()
        p = tts.new_audio_path(d, ".mp3")
        base = Path(p).name
        self.assertTrue(base.startswith("tts-"))
        self.assertTrue(base.endswith(".mp3"))
        # 只含安全字符
        import re
        self.assertRegex(base, r"^tts-[0-9a-f]{16}\.mp3$")

    def test_empty_text_rejected(self):
        with self.assertRaises(tts.TTSError):
            import asyncio
            asyncio.run(tts.EdgeTtsEngine().synth("   ", tempfile.mkdtemp(), "x.mp3"))


# ------------------------------------------------------------------ ASR


class AsrTests(unittest.TestCase):
    def test_srt_parsing(self):
        srt = ("1\n00:00:00,000 --> 00:00:02,500\n大家好\n\n"
               "2\n00:00:02.500 --> 00:00:05.000\n今天讨论方案 A\n")
        segs = asr.parse_srt(srt)
        self.assertEqual(len(segs), 2)
        self.assertEqual(segs[0].start, 0.0)
        self.assertEqual(segs[0].end, 2.5)
        self.assertEqual(segs[0].text, "大家好")
        # 点号分隔的时间轴也要认
        self.assertEqual(segs[1].start, 2.5)

    def test_srt_parsing_empty(self):
        self.assertEqual(asr.parse_srt(""), [])
        self.assertEqual(asr.parse_srt("garbage without timeline"), [])

    def test_srt_time_parsing(self):
        self.assertEqual(asr._srt_time("00:01:02,500"), 62.5)
        self.assertEqual(asr._srt_time("00:00:03.250"), 3.25)
        self.assertEqual(asr._srt_time("nonsense"), 0.0)

    def test_runtime_key_alignment(self):
        """平台键必须和上游 funasr-runtime.mjs 的 runtimeKey() 一致，
        否则装好的运行时找不到。"""
        key = asr._runtime_key()
        self.assertIn("-", key)
        plat, _arch = key.split("-", 1)
        self.assertIn(plat, ("win32", "darwin", "linux"))

    def test_status_never_raises(self):
        """诊断接口不该因为环境缺失而抛异常。"""
        info = asr.status()
        self.assertIn("ready", info)
        self.assertIn("problems", info)

    def test_missing_audio_file(self):
        import asyncio
        with self.assertRaises(asr.AsrError):
            asyncio.run(asr.transcribe("/nonexistent/nope.wav"))


# ---------------------------------------------------------- Qwen3 远端引擎


class Qwen3RemoteTests(unittest.TestCase):
    """远端 Qwen3 引擎的纯逻辑测试。不碰网络——网络失败路径用假响应测。"""

    def setUp(self):
        import voice_qwen3_remote
        self.q3 = voice_qwen3_remote

    def test_remote_url_default_and_override(self):
        """默认指向 leo-mac；环境变量能覆盖（自定义接入的核心）。"""
        import os
        saved = os.environ.pop("PILOTV_QWEN3_VOICE_URL", None)
        try:
            self.assertIn("100.117.103.34", self.q3.remote_url())
            os.environ["PILOTV_QWEN3_VOICE_URL"] = "http://other-host:9000/"
            self.assertEqual(self.q3.remote_url(), "http://other-host:9000")
        finally:
            os.environ.pop("PILOTV_QWEN3_VOICE_URL", None)
            if saved is not None:
                os.environ["PILOTV_QWEN3_VOICE_URL"] = saved

    def test_engine_registers_into_registry(self):
        """注册后成员表单的 tts_engine 下拉才能出现它。"""
        import voice_qwen3_remote
        voice_qwen3_remote.register_remote_tts(tts)
        self.assertIn("qwen3-remote", tts._ENGINES)
        eng = tts.get_engine("qwen3-remote")
        self.assertEqual(eng.id, "qwen3-remote")
        self.assertTrue(eng.freeform_voice)  # CustomVoice/VoiceDesign 都吃

    def test_voices_never_touch_network(self):
        """列音色是只读操作，不该依赖远端在线。"""
        eng = tts.get_engine("qwen3-remote") if "qwen3-remote" in tts._ENGINES \
            else self.q3.Qwen3RemoteTtsEngine()
        voices = eng.voices()
        self.assertTrue(voices)
        self.assertTrue(any(v["id"] for v in voices))

    def test_synth_empty_text_rejected(self):
        import asyncio
        eng = self.q3.Qwen3RemoteTtsEngine()
        with self.assertRaises(tts.TTSError):
            asyncio.run(eng.synth("   ", "Vivian", "/tmp/unused.wav"))

    def test_transcribe_missing_file(self):
        import asyncio
        with self.assertRaises(asr.AsrError):
            asyncio.run(self.q3.transcribe_remote("/nonexistent/nope.wav"))

    def test_transcribe_returns_same_shape_as_local(self):
        """远端转写结果结构必须和本地 FunASR 一致，前端不用区分来源。"""
        payload = {
            "text": "大家好",
            "segments": [{"text": "大家好", "start": 0.0, "end": 2.5}],
        }
        import json

        async def fake_request(url, data=None, headers=None):
            return 200, json.dumps(payload).encode()

        import asyncio
        orig = self.q3._async_request
        self.q3._async_request = fake_request
        try:
            import tempfile, os
            d = tempfile.mkdtemp()
            p = os.path.join(d, "a.wav")
            with open(p, "wb") as fh:
                fh.write(b"RIFF....WAVE")
            result = asyncio.run(self.q3.transcribe_remote(p))
        finally:
            self.q3._async_request = orig
        self.assertEqual(result["text"], "大家好")
        self.assertEqual(result["engine"], "qwen3-remote-asr")
        self.assertEqual(len(result["segments"]), 1)
        self.assertEqual(result["segments"][0]["end"], 2.5)

    def test_transcribe_http_error_maps_to_failed(self):
        import asyncio
        import tempfile, os

        async def fake_request(url, data=None, headers=None):
            return 500, b"model not loaded"

        orig = self.q3._async_request
        self.q3._async_request = fake_request
        try:
            d = tempfile.mkdtemp()
            p = os.path.join(d, "a.wav")
            with open(p, "wb") as fh:
                fh.write(b"RIFF")
            with self.assertRaises(asr.AsrError) as ctx:
                asyncio.run(self.q3.transcribe_remote(p))
        finally:
            self.q3._async_request = orig
        self.assertEqual(ctx.exception.kind, asr.ERR_FAILED)


class ClearTranscriptTests(unittest.TestCase):
    """清屏必须连游标一起清，否则清空后房间再也不发言。"""

    def setUp(self):
        self.store = make_store()
        self.room = self.store.create_room(
            {"name": "清屏测试", "respond_policy": "rollcall"})
        self.rid = self.room["id"]
        self.host = self.store.add_room_member(
            self.rid, {"display_name": "主持人", "role": "host",
                       "input_mode": "microphone"})
        self.agent = self.store.add_room_member(
            self.rid, {"display_name": "小助手", "input_mode": "model",
                       "session_key": "sk-clear-test"})

    def tearDown(self):
        self.store.close()

    def test_clear_resets_messages_cursors_and_speak_state(self):
        self.store.post_room_message(self.rid, {"text": "第一句", "role": "user"})
        self.store.post_room_message(self.rid, {"text": "第二句", "role": "user"})
        self.store.record_delivery(self.rid, 1,
                                   self.agent["member_id"], "completed")
        self.store.set_member_input_seq(self.rid, self.agent["member_id"], 2)
        self.store.set_speak_cursor(self.rid, 1)

        removed = self.store.clear_room_messages(self.rid)

        self.assertEqual(removed, 2)
        self.assertEqual(self.store.room_messages(self.rid), [])
        self.assertEqual(self.store.room_next_seq(self.rid), 0)
        self.assertEqual(self.store.room_deliveries(self.rid), [])
        room = self.store.get_room(self.rid)
        self.assertEqual(room["speak_cursor"], 0)
        self.assertEqual(room["speak_state"], "idle")
        members = {m["member_id"]: m for m in room["members"]}
        self.assertEqual(
            members[self.agent["member_id"]]["last_input_seq"], 0)

    def test_clear_is_noop_on_empty_room(self):
        self.assertEqual(self.store.clear_room_messages(self.rid), 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
"""语音聊天室 · 直播主界面第二轮（禁言 / 容量 / 话筒 / 游标）的独立回归。

只测逻辑：每个用例自己开一个临时目录里的 SQLite（ArtifactStore(data_dir)），
**绝不碰运行中的 artifacts.db**，也不连真实 gateway（18789）。

覆盖（对应本轮验收基准 3/4/5 的服务端语义）：
  · 禁言：muted=1 的成员不投递、不记 listening、last_input_seq 冻住；
          解除禁言后 _incremental_window 能补齐"禁言期间"的全部明文。
  · 容量：capacity 1..9 的硬约束（1 = 仅主持人），非法值必须 ValueError。
  · 话筒：host_mic_on=0 时主持人署名发消息必须 409 + code=host-mic-muted，
          且**不落库**；非主持人署名不受影响。
  · 游标：skip_muted_member 在"正在等他"时 cursor+1、不在顺序表时安全 no-op，
          两条路径都不动 last_input_seq。
  · 闸门顺序：_handle_rollcall 的禁言判断先于 input_mode 判断；
          _deliver 的禁言闸门在 begin_speak_turn 之前（不会先占发言位再跳过）。

跑法：python scripts/test_voice_room_live.py
"""
from pathlib import Path
import asyncio
import json
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import artifacts_console
import artifacts_store as store_mod
import room_orchestrator as orch


# ----------------------------------------------------------------- 夹具/替身


def make_store():
    return store_mod.ArtifactStore(tempfile.mkdtemp(prefix="voice-room-live-"))


def make_room(store, policy="rollcall", capacity=None, voice_enabled=0):
    """建一个「话筒主持人 + 两个模型成员」的点名制房间。

    主持人用话筒（input_mode=microphone，不需要 session_key）——
    这正是本轮"主持人占主视频位、有话筒开关"的形态。
    """
    payload = {"name": "直播验证房", "respond_policy": policy,
               "voice_enabled": voice_enabled}
    if capacity is not None:
        payload["capacity"] = capacity
    rid = store.create_room(payload)["id"]
    host = store.add_room_member(rid, {"display_name": "主持小明", "role": "host"})
    b = store.add_room_member(rid, {"display_name": "阿工程", "role": "worker",
                                    "session_key": "sk-b"})
    c = store.add_room_member(rid, {"display_name": "阿评审", "role": "reviewer",
                                    "session_key": "sk-c"})
    return rid, host, b, c


class FakeGateway:
    """最小 gateway 替身：只记录调用，永远空闲，submit 立即 final。"""

    def __init__(self):
        self.connected = True
        self._ws = None
        self.submits = []
        self.steers = []
        self.snapshots = []

    async def connect(self):
        return {}

    async def close(self):
        pass

    async def request(self, method, params, timeout=None):
        if method == "active_turn_snapshot":
            self.snapshots.append(params)
            return {"active": False, "runId": None,
                    "sessionKey": params.get("sessionKey")}
        if method == "steer_turn":
            self.steers.append(params)
            return {"accepted": True}
        if method == "abort_turn":
            return {"ok": True}
        raise AssertionError(f"未预期的 gateway 方法: {method}")

    async def submit_turn(self, params, timeout=1800):
        self.submits.append(params)
        return {"final": True}


def make_orch(store, gateway=None):
    return orch.RoomOrchestrator(store, gateway=gateway or FakeGateway(),
                                 log=lambda msg: None)


class FakeRequest:
    """够 artifacts_console 用的最小 request 替身（只喂 store / 路由参数 / payload）。"""

    def __init__(self, store, rid, payload, mid=None, orchestrator=None):
        self.app = {"artifacts_store": store}
        self.match_info = {"rid": rid}
        if mid is not None:
            self.match_info["mid"] = mid
        if orchestrator is not None:
            self.app["artifacts_room_orchestrator"] = orchestrator
        self._payload = payload
        self.remote = "127.0.0.1"
        self.cookies = {}
        self.headers = {}
        self.query = {}

    async def json(self):
        return self._payload


def call_handler(handler, store, rid, payload, mid=None, orchestrator=None):
    """调用 console 的 handler，绕过 @_guard 鉴权（鉴权不是本文件的验证对象）。"""
    fn = getattr(handler, "__wrapped__", handler)
    return fn(FakeRequest(store, rid, payload, mid=mid,
                          orchestrator=orchestrator))


def body_of(resp):
    return json.loads(resp.text)


def host_says(store, rid, text, **extra):
    """主持人（话筒）说一句：source=human、kind=text。"""
    payload = {"text": text, "author": "主持小明", "role": "user",
               "source": "human"}
    payload.update(extra)
    return store.post_room_message(rid, payload)[0]


# ------------------------------------------------------------------- 禁言语义


class MuteDeliveryTests(unittest.IsolatedAsyncioTestCase):
    """被禁言者不读取会话内容；解除后补齐禁言期间的全部未读。"""

    def setUp(self):
        self.store = make_store()
        self.rid, self.host, self.b, self.c = make_room(self.store)
        self.o = make_orch(self.store)

    async def asyncTearDown(self):
        await self.o.stop()
        self.store.close()

    async def test_muted_member_gets_no_delivery_record_at_all(self):
        """muted=1 且没被点名：一条 delivery 都不该有（连 listening 都不能有）。

        listening 也算"听过"——记一条就等于告诉它内容已经读到了，
        与"禁言期间不读取会话内容"直接冲突。
        """
        self.store.update_room_member(self.rid, self.b["member_id"], {"muted": 1})
        msg = host_says(self.store, self.rid, "禁言期间的一条公开消息")
        await self.o._handle({"room_id": self.rid, "message": msg})

        mine = [d for d in self.store.room_deliveries(self.rid)
                if d["member_id"] == self.b["member_id"]]
        self.assertEqual(mine, [], f"被禁言者不该有任何投递记录，实际: {mine}")
        # 未被禁言的阿评审仍然照常「听见而不回」
        other = [d for d in self.store.room_deliveries(self.rid)
                 if d["member_id"] == self.c["member_id"]]
        self.assertEqual([d["state"] for d in other], ["listening"])
        # 游标冻住：禁言期间的内容一条都没被消费
        self.assertEqual(self.store.get_member_input_seq(self.rid, self.b["member_id"]), 0)

    async def test_point_muted_member_records_skipped_not_delivery(self):
        """显式点名被禁言者：留一条 skipped（前端可见），但绝不是投递。

        skipped 不消耗投递预算，也不代表他读过内容 —— 这是"主持人点名后必须有
        反馈"与"禁言者不读取内容"两条要求之间的既定折中（见
        room_orchestrator._record_skip_muted）。
        """
        self.store.update_room_member(self.rid, self.b["member_id"], {"muted": 1})
        msg = host_says(self.store, self.rid, "@阿工程 你说说")
        await self.o._handle({"room_id": self.rid, "message": msg})

        rec = self.store.delivery_state(self.rid, msg["seq"], self.b["member_id"])
        self.assertIsNotNone(rec, "主持人点名被禁言者必须留下可见痕迹")
        self.assertEqual(rec["state"], "skipped")
        self.assertIn("禁言", rec["reason"])
        # 没有任何"真投递"状态（skipped/listening 之外的一律不许出现）
        real = [(d["member_id"], d["state"]) for d in self.store.room_deliveries(self.rid)
                if d["state"] not in ("skipped", "listening")]
        self.assertEqual(real, [], f"被禁言者绝不能被真投递，实际: {real}")
        self.assertEqual(self.store.get_member_input_seq(self.rid, self.b["member_id"]), 0)
        self.assertEqual(self.o.gateway.submits, [], "被禁言者不能被叫醒")
        self.assertEqual(self.o.gateway.steers, [])

    async def test_unmute_window_covers_muted_period(self):
        """解除禁言后，_incremental_window 要把禁言期间的明文全部补回来。"""
        mid = self.b["member_id"]
        self.store.update_room_member(self.rid, mid, {"muted": 1})
        m1 = host_says(self.store, self.rid, "禁言期间甲：先别说话")
        m2 = host_says(self.store, self.rid, "禁言期间乙：器等会儿再说")
        await self.o._handle({"room_id": self.rid, "message": m1})
        await self.o._handle({"room_id": self.rid, "message": m2})
        self.assertEqual(self.store.get_member_input_seq(self.rid, mid), 0)

        # 解除禁言
        self.store.update_room_member(self.rid, mid, {"muted": 0})
        member = self.store.get_room(self.rid)["members"]
        member = next(m for m in member if m["member_id"] == mid)
        self.assertEqual(member["muted"], 0)
        lines, consumed = self.o._incremental_window(
            self.store.get_room(self.rid), member)

        joined = "\n".join(lines)
        self.assertIn("禁言期间甲：先别说话", joined)
        self.assertIn("禁言期间乙：器等会儿再说", joined)
        self.assertGreaterEqual(consumed, m2["seq"])

    async def test_unmute_then_point_consumes_whole_backlog(self):
        """解除后第一次被点名，实际消费到的 seq 要盖住禁言期间的全部内容。"""
        mid = self.b["member_id"]
        self.store.update_room_member(self.rid, mid, {"muted": 1})
        host_says(self.store, self.rid, "禁言期间的内容")
        last = host_says(self.store, self.rid, "禁言期间最后一条")
        self.store.update_room_member(self.rid, mid, {"muted": 0})

        msg = host_says(self.store, self.rid, "@阿工程 你补一下")
        await self.o._handle({"room_id": self.rid, "message": msg})
        await asyncio.sleep(0)
        await asyncio.sleep(0)

        room = self.store.get_room(self.rid)
        self.assertEqual(room["speak_awaiting_member_id"], mid)
        self.assertGreaterEqual(room["speak_awaiting_consumed_seq"], last["seq"],
                                "禁言期间的未读内容必须被一次补齐")
        self.assertEqual(len(self.o.gateway.submits), 1)
        instruction = self.o.gateway.submits[0]["message"]
        self.assertIn("禁言期间的内容", instruction)
        self.assertIn("禁言期间最后一条", instruction)


# --------------------------------------------------------------------- 容量


class CapacityTests(unittest.TestCase):
    """房间人数上限 1..9：服务端硬约束，非法值必须报错而不是悄悄夹紧。"""

    def setUp(self):
        self.store = make_store()

    def tearDown(self):
        self.store.close()

    def _add(self, rid, name, session_key=None, host=False):
        payload = {"display_name": name, "role": "host" if host else "worker"}
        if session_key or not host:
            payload["session_key"] = session_key or f"sk-{name}"
        return self.store.add_room_member(rid, payload)

    def test_capacity_one_only_host(self):
        room = self.store.create_room({"name": "单人房", "capacity": 1})
        rid = room["id"]
        self.assertEqual(room["capacity"], 1)
        self._add(rid, "唯一主持", host=True)
        with self.assertRaises(ValueError) as ctx:
            self._add(rid, "第二个")
        self.assertIn("上限", str(ctx.exception))
        self.assertEqual(len(self.store.list_room_members(rid)), 1)

    def test_capacity_two_blocks_third(self):
        rid = self.store.create_room({"name": "双人房", "capacity": 2})["id"]
        self._add(rid, "主持甲", host=True)
        self._add(rid, "乙")
        with self.assertRaises(ValueError):
            self._add(rid, "丙")
        self.assertEqual(len(self.store.list_room_members(rid)), 2)

    def test_capacity_nine_fills_up(self):
        rid = self.store.create_room({"name": "满员房", "capacity": 9})["id"]
        self._add(rid, "主持甲", host=True)
        for i in range(8):
            self._add(rid, f"成员{i}")
        self.assertEqual(len(self.store.list_room_members(rid)), 9)
        with self.assertRaises(ValueError):
            self._add(rid, "第十个")
        self.assertEqual(len(self.store.list_room_members(rid)), 9)

    def test_invalid_capacity_rejected_on_create_and_update(self):
        for bad in (0, 10, "abc", 2.5, -1, "1.5"):
            with self.subTest(capacity=bad):
                with self.assertRaises(ValueError):
                    self.store.create_room({"name": f"坏上限{bad!r}",
                                            "capacity": bad})
                rid = self.store.create_room({"name": f"可改房{bad!r}"})["id"]
                with self.assertRaises(ValueError):
                    self.store.update_room(rid, {"capacity": bad})

    def test_valid_capacity_edges_accepted(self):
        rid = self.store.create_room({"name": "边界房", "capacity": 1})["id"]
        for good in (9, 1, "7", 3):
            with self.subTest(capacity=good):
                room = self.store.update_room(rid, {"capacity": good})
                self.assertEqual(room["capacity"], int(good))

    def test_capacity_null_reads_as_default_six(self):
        rid = self.store.create_room({"name": "默认房"})["id"]
        self.assertEqual(self.store.get_room(rid)["capacity"],
                         store_mod.ROOM_DEFAULT_CAPACITY)


# ---------------------------------------------------------------- 话筒开关


class HostMicTests(unittest.IsolatedAsyncioTestCase):
    """host_mic_on=0 → 主持人署名发消息 409 + host-mic-muted，且什么都不落库。"""

    def setUp(self):
        self.store = make_store()
        self.rid, self.host, self.b, self.c = make_room(self.store)

    def tearDown(self):
        self.store.close()

    async def _post(self, payload):
        return await call_handler(artifacts_console.api_room_post_message,
                                  self.store, self.rid, payload)

    async def test_muted_host_post_is_rejected_before_anything_happens(self):
        self.store.update_room(self.rid, {"host_mic_on": 0})
        resp = await self._post({"text": "主持人静音时不该发出去的话",
                                 "author": "主持小明", "role": "user",
                                 "source": "human"})
        self.assertEqual(resp.status, 409)
        body = body_of(resp)
        self.assertEqual(body.get("code"), "host-mic-muted")
        # 不落库：seq 还是 0，转录里一条都没有
        self.assertEqual(self.store.room_next_seq(self.rid), 0)
        self.assertEqual(self.store.room_messages(self.rid), [])

    async def test_non_host_post_unaffected_by_muted_mic(self):
        self.store.update_room(self.rid, {"host_mic_on": 0})
        resp = await self._post({"text": "我是另一个成员，我照常发",
                                 "author": "阿工程", "role": "user",
                                 "source": "human"})
        self.assertEqual(resp.status, 200)
        body = body_of(resp)
        self.assertTrue(body["created"])
        self.assertEqual(body["message"]["text"], "我是另一个成员，我照常发")
        self.assertEqual(self.store.room_next_seq(self.rid), 1)

    async def test_mic_on_allows_host_post(self):
        self.store.update_room(self.rid, {"host_mic_on": 1})
        resp = await self._post({"text": "话筒开着，正常发言",
                                 "author": "主持小明", "role": "user",
                                 "source": "human"})
        self.assertEqual(resp.status, 200)
        self.assertEqual(body_of(resp)["message"]["text"], "话筒开着，正常发言")

    async def test_default_host_mic_is_on(self):
        """新房间没设过 host_mic_on 时按"开"处理（NULL → 1）。"""
        self.assertEqual(self.store.get_room(self.rid)["host_mic_on"], 1)
        resp = await self._post({"text": "默认就是开着的话筒",
                                 "author": "主持小明", "role": "user",
                                 "source": "human"})
        self.assertEqual(resp.status, 200)


class MutePatchTransitionTests(unittest.IsolatedAsyncioTestCase):
    """PATCH muted 只在**库里真发生 0→1 跃迁**时才去掐发言（payload 原始值不算数）。

    为什么必须按库里的归一值判断：表单会传字符串 "0"（在 JS/Python 里都是真值），
    改名/换音色时 payload 里根本没有 muted 这个键。按 payload 判断就会把
    "解除禁言的成员"和"改个名字的成员"再往游标外推一次。
    """

    class _SpyOrch:
        def __init__(self):
            self.muted_calls = []

        async def speak_mute(self, room_id, member_id):
            self.muted_calls.append((room_id, member_id))
            return {"ok": True}

    def setUp(self):
        self.store = make_store()
        self.rid, self.host, self.b, self.c = make_room(self.store)
        self.spy = self._SpyOrch()

    def tearDown(self):
        self.store.close()

    async def _patch(self, mid, payload):
        return await call_handler(artifacts_console.api_room_update_member,
                                  self.store, self.rid, payload,
                                  mid=mid, orchestrator=self.spy)

    async def test_only_real_transition_calls_speak_mute(self):
        mid = self.b["member_id"]
        # 1) 0 → 1：要掐
        resp = await self._patch(mid, {"muted": "1"})
        self.assertEqual(resp.status, 200)
        self.assertEqual(self.store.get_room(self.rid)["members"][1]["muted"], 1)
        self.assertEqual(len(self.spy.muted_calls), 1, "禁言这一刻必须掐一次发言")

        # 2) 已经禁言，只改名字：不许再掐（也不许动游标）
        await self._patch(mid, {"display_name": "阿工程2"})
        self.assertEqual(len(self.spy.muted_calls), 1, "改名不该重复掐发言")

        # 3) 重复 PATCH muted=1：仍是 1→1，不许再掐
        await self._patch(mid, {"muted": 1})
        self.assertEqual(len(self.spy.muted_calls), 1, "1→1 不是跃迁")

        # 4) 解除：0→1 的反向，不掐
        await self._patch(mid, {"muted": 0})
        self.assertEqual(len(self.spy.muted_calls), 1, "解除禁言不需要掐")

        # 5) 字符串 "0" 不是真值：不该被当成禁言
        await self._patch(mid, {"muted": "0"})
        self.assertEqual(len(self.spy.muted_calls), 1, '字符串 "0" 不该触发禁言')

        # 6) 再禁一次：真跃迁，必须再掐一次
        await self._patch(mid, {"muted": "1"})
        self.assertEqual(len(self.spy.muted_calls), 2)
        self.assertEqual(self.spy.muted_calls[-1], (self.rid, mid))


# ------------------------------------------------------- 禁言游标（不推进已读）

class SkipMutedCursorTests(unittest.IsolatedAsyncioTestCase):
    """skip_muted_member：跳过"正在等他"的人；两种情况都不动 last_input_seq。"""

    def setUp(self):
        self.store = make_store()
        self.rid, self.host, self.b, self.c = make_room(self.store)

    def tearDown(self):
        self.store.close()

    def test_cursor_advances_when_he_is_the_one_awaited(self):
        mid = self.b["member_id"]
        self.store.set_speak_order(self.rid, [mid, self.c["member_id"]])
        self.store.set_member_input_seq(self.rid, mid, 7)
        self.assertTrue(self.store.begin_speak_turn(self.rid, mid, 3, 9))
        self.assertEqual(self.store.get_room(self.rid)["speak_awaiting_member_id"], mid)

        self.assertTrue(self.store.skip_muted_member(self.rid, mid, "被主持人禁言"))
        room = self.store.get_room(self.rid)
        self.assertEqual(room["speak_cursor"], 1)
        self.assertEqual(room["speak_state"], "idle")
        self.assertEqual(room["speak_awaiting_member_id"], "")
        # 关键：已读游标一格都不许动
        self.assertEqual(self.store.get_member_input_seq(self.rid, mid), 7)

    def test_noop_when_not_awaiting_and_not_in_order(self):
        mid = self.b["member_id"]
        self.store.set_speak_order(self.rid, [self.c["member_id"]])
        before = self.store.get_room(self.rid)
        self.assertFalse(self.store.skip_muted_member(self.rid, mid, "被主持人禁言"))
        after = self.store.get_room(self.rid)
        self.assertEqual(after["speak_cursor"], before["speak_cursor"])
        self.assertEqual(after["speak_state"], before["speak_state"])
        self.assertEqual(self.store.get_member_input_seq(self.rid, mid), 0)

    async def test_queued_muted_member_is_skipped_lazily_by_speak_next(self):
        """排队中的禁言成员：skip_muted_member 是 no-op，由 speak_next 懒跳过。

        语义在本轮被收窄过（BUG-1 修复）：旧实现连"他还没被点到、只是排在后面"
        都会把 cursor 推到他后面 + 无条件改 speak_state，于是禁言一个排队成员就会
        踩坏正在发言的人。现在 skip_muted_member 只认"他正是被等的那个发言者"，
        排队的情况交给 speak_next 的有界循环在推进时越过他。

        所以这里断言的是新契约的两个面：
          1. skip_muted_member 返回 False 且一行 DB 都不写（cursor 原地不动）；
          2. 「下一位」照样能走到下一个人，游标越过他，且他的 last_input_seq 不动。
        """
        b_mid, c_mid = self.b["member_id"], self.c["member_id"]
        self.store.set_speak_order(self.rid, [b_mid, c_mid])
        self.store.update_room_member(self.rid, b_mid, {"muted": 1})

        self.assertFalse(self.store.skip_muted_member(self.rid, b_mid, "被主持人禁言"),
                         "排队中的人不是 awaiting：这里必须是安全 no-op")
        room = self.store.get_room(self.rid)
        self.assertEqual(room["speak_cursor"], 0, "排队中的人不能被提前推走游标")
        self.assertEqual(room["speak_state"], "idle")

        o = make_orch(self.store)
        try:
            res = await o.speak_next(self.rid, source="manual")
        finally:
            await o.stop()
        self.assertTrue(res.get("ok"), f"「下一位」必须能越过禁言成员: {res}")
        self.assertEqual(res.get("delivered", {}).get("member_id"), c_mid)
        self.assertIn("阿工程", res.get("skipped") or [],
                      f"跳过谁要如实回报给前端: {res}")
        self.assertEqual(self.store.get_room(self.rid)["speak_cursor"], 1,
                         "游标要真的越过被禁言的人")
        self.assertEqual(self.store.get_member_input_seq(self.rid, b_mid), 0,
                         "被禁言者的已读游标一格都不许动")

    def test_muting_queued_member_keeps_current_speaker_intact(self):
        """BUG-1 复现：禁言一个「排在后面」的成员，不能把正在发言的人搞死。

        场景（线上一步就能碰到）：顺序表 [阿评审, 阿工程]，阿评审正在发言，
        主持人顺手禁言了排在后面的阿工程 —— 后端在 PATCH muted 0→1 时调用
        skip_muted_member(阿工程)。

        期望：
          · state 仍然是 awaiting，awaiting 仍然指向阿评审（他在发言，别动他）；
          · 阿评审照常能回写推进（finish_speak_turn == True）；
          · 主持人照常能打断他（interrupt_speak_turn == True）；
          · 游标只许前进，不许倒退。
        修复前（BUG-1）：skip_muted_member 有一条 `elif member_id in order:`
        分支无条件 `UPDATE rooms SET speak_cursor=?, speak_state=?`，把 state 改成
        idle/round_done 而 awaiting 仍指向阿评审 —— finish / skip / interrupt
        三条路全部因为 `speak_state != 'awaiting'` 返回 False，房间永久卡在
        "有人在发言但谁也推进不了"的状态。v4 把该分支删掉（排队者交给
        speak_next 懒跳过），这条用例留着当回归护栏。
        """
        b_mid, c_mid = self.b["member_id"], self.c["member_id"]
        cursor_before = 0
        self.store.set_speak_order(self.rid, [c_mid, b_mid])
        self.assertTrue(self.store.begin_speak_turn(self.rid, c_mid, 1, 1))
        self.store.skip_muted_member(self.rid, b_mid, "被主持人禁言")

        room = self.store.get_room(self.rid)
        self.assertEqual(room["speak_awaiting_member_id"], c_mid,
                         "正在发言的人不能被别人被禁言这件事顶掉")
        self.assertEqual(room["speak_state"], "awaiting",
                         "有人在发言时 state 必须还是 awaiting")
        self.assertGreaterEqual(room["speak_cursor"], cursor_before, "游标不许倒退")
        self.assertTrue(self.store.finish_speak_turn(self.rid, c_mid),
                        "正在发言的人必须还能回写推进（否则轮次死锁）")
        # 同一状态下的另一条用户路径：主持人打断
        self.assertTrue(self.store.begin_speak_turn(self.rid, c_mid, 2, 2))
        self.assertTrue(self.store.interrupt_speak_turn(self.rid, c_mid, "主持人打断"),
                        "正在发言的人必须还能被打断")


    async def test_queued_non_model_member_is_skipped_lazily(self):
        """顺序表里残留话筒成员：「下一位」越过他、投给下一个模型成员。

        顺序表本该只收模型成员（set_speak_order 会拒话筒/外部音源），但历史脏数据
        里可能残留。这类成员同样不能由模型代发（_deliver 会 skipped），而
        begin_speak_turn 没被调过 → skip_speak_turn 是 no-op → 游标不动，
        和"禁言卡轮次"是同一类死锁。所以推进时直接越过他。

        期望：越过他（cursor 前进）、真的投给后面那个模型成员、
        他的 last_input_seq 一格都不动、返回体里能看出跳过了谁。
        """
        mic = self.store.add_room_member(
            self.rid, {"display_name": "话筒客串", "input_mode": "microphone"})
        b_mid = self.b["member_id"]
        # 绕过 store 校验直接塞进顺序表（模拟历史脏数据）
        with self.store._lock:
            self.store._db.execute(
                "UPDATE rooms SET speak_order_json=?, speak_cursor=0,"
                " speak_state='idle' WHERE id=?",
                (store_mod._jdump([mic["member_id"], b_mid]), self.rid))
            self.store._db.commit()

        o = make_orch(self.store)
        try:
            res = await o.speak_next(self.rid, source="manual")
        finally:
            await o.stop()
        self.assertTrue(res.get("ok"), f"「下一位」必须越过话筒成员: {res}")
        self.assertEqual(res.get("delivered", {}).get("member_id"), b_mid,
                         "越过话筒成员后要投给下一个模型成员")
        self.assertIn("话筒客串", res.get("skipped") or [],
                      f"跳过谁要如实回报: {res}")
        self.assertIn("话筒客串", res.get("skipped_not_model") or [],
                      "按原因区分时要归到「非模型输入」")
        self.assertEqual(self.store.get_member_input_seq(self.rid, mic["member_id"]), 0,
                         "非模型成员的已读游标不许动")

    async def test_only_non_model_members_reports_clear_error(self):
        """顺序表里只剩话筒成员：不能静默换人，要报 speak-order-not-model。"""
        mic = self.store.add_room_member(
            self.rid, {"display_name": "话筒客串", "input_mode": "microphone"})
        with self.store._lock:
            self.store._db.execute(
                "UPDATE rooms SET speak_order_json=?, speak_cursor=0,"
                " speak_state='idle' WHERE id=?",
                (store_mod._jdump([mic["member_id"]]), self.rid))
            self.store._db.commit()

        o = make_orch(self.store)
        try:
            res = await o.speak_next(self.rid, source="manual")
        finally:
            await o.stop()
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("error"), "speak-order-not-model")
        self.assertIn("话筒", res.get("message") or "")
        self.assertEqual(self.store.get_room(self.rid)["speak_state"], "round_done",
                         "没人能开口时本轮要收尾，不能停在中间")


# ------------------------------------------- 闸门顺序（读代码之外的运行期复核）


class GateOrderTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.store = make_store()
        self.rid, self.host, self.b, self.c = make_room(self.store)
        self.o = make_orch(self.store)

    async def asyncTearDown(self):
        await self.o.stop()
        self.store.close()

    async def test_muted_check_wins_over_input_mode(self):
        """既被禁言又是话筒输入的成员：点他必须走"禁言"分支而不是"话筒"分支。

        分支顺序反了的话，这里拿到的 reason 会是"该成员是话筒输入"，
        而且不会把游标越过他 —— 「下一位」就会被同一个人卡死。
        """
        mic = self.store.add_room_member(
            self.rid, {"display_name": "话筒客串", "input_mode": "microphone"})
        self.store.update_room_member(self.rid, mic["member_id"], {"muted": 1})
        msg = host_says(self.store, self.rid, "@话筒客串 你说")
        await self.o._handle({"room_id": self.rid, "message": msg})

        rec = self.store.delivery_state(self.rid, msg["seq"], mic["member_id"])
        self.assertIsNotNone(rec)
        self.assertIn("禁言", rec["reason"])
        self.assertNotIn("话筒输入", rec["reason"])

    async def test_deliver_gate_does_not_take_the_speak_slot(self):
        """禁言闸门必须在 begin_speak_turn 之前：先占位再跳过会把轮次卡死。

        运行期判据：对一个被禁言的成员直接 _deliver，房间必须**仍然空闲**
        （没人被置为 awaiting），投递结果只能是 skipped。
        """
        mid = self.b["member_id"]
        self.store.update_room_member(self.rid, mid, {"muted": 1})
        member = next(m for m in self.store.get_room(self.rid)["members"]
                      if m["member_id"] == mid)
        msg = host_says(self.store, self.rid, "@阿工程 你说")
        room = self.store.get_room(self.rid)
        await self.o._deliver(room, member, msg, msg["seq"])

        after = self.store.get_room(self.rid)
        self.assertEqual(after["speak_state"], "idle")
        self.assertEqual(after["speak_awaiting_member_id"], "")
        rec = self.store.delivery_state(self.rid, msg["seq"], mid)
        self.assertEqual(rec["state"], "skipped")
        self.assertEqual(self.o.gateway.submits, [])


# ------------------------------------------- 投递预算（KNOWN-2 已修 · 回归防护）


class DeliveryBudgetTests(unittest.IsolatedAsyncioTestCase):
    """投递预算的老坑：listening 曾经也算一次投递。

    KNOWN-2（listening 吃掉投递预算）已在 v4 修好：`room_delivery_count` 现在排除
    `skipped` 和 `listening`。两条用例从 expectedFailure 转成真断言 ——
    如果哪天有人把 listening 重新算进预算，这里会立刻红。
    """

    def setUp(self):
        self.store = make_store()
        self.rid, self.host, self.b, self.c = make_room(self.store, capacity=9)
        # 撑到 9 人（这是本轮放开的新上限）：每个非主持人成员都会记一条 listening
        for i in range(6):
            self.store.add_room_member(self.rid, {
                "display_name": f"旁听{i}", "role": "worker",
                "session_key": f"sk-extra-{i}"})
        self.o = make_orch(self.store)

    async def asyncTearDown(self):
        await self.o.stop()
        self.store.close()

    async def test_listening_records_do_not_spend_delivery_budget(self):
        """KNOWN-2（已修）：listening（听见但不回）不该消耗 20 次投递预算。

        9 人房里主持人随便聊 3 句（没点名）→ 每句给 8 个非主持成员各记一条
        listening → 旧实现下 room_delivery_count 直接 24 > 20 → 「下一位」永远
        返回 speak-budget-exhausted。人数上限从 6 放宽到 9 之后这个雪球滚得更快，
        所以 v4 把 listening 从预算里摘出去了。
        """
        for i in range(3):
            msg = host_says(self.store, self.rid, f"主持人闲聊{i}")
            await self.o._handle({"room_id": self.rid, "message": msg})
        self.assertLess(self.store.room_delivery_count(self.rid),
                        orch.ROOM_DELIVERY_BUDGET,
                        "只是「听见」，不该把投递预算吃掉")

    async def test_chatty_host_does_not_block_next_speaker(self):
        """KNOWN-2 的用户可见后果（已修）：闲聊几句之后「下一位」还能用。"""
        mids = [self.b["member_id"], self.c["member_id"]]
        self.store.set_speak_order(self.rid, mids)
        for i in range(3):
            msg = host_says(self.store, self.rid, f"主持人闲聊{i}")
            await self.o._handle({"room_id": self.rid, "message": msg})
        res = await self.o.speak_next(self.rid, source="manual")
        self.assertTrue(res.get("ok"), f"「下一位」被预算挡住了: {res}")


if __name__ == "__main__":
    unittest.main(verbosity=2)

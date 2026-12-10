"""语音聊天室 · 发言顺序 / 增量窗口 / 模型覆盖 / 静默 / 超时的回归测试。

只测逻辑，用内存 SQLite + gateway 替身，不碰真实 18789。
跑法：python scripts/test_voice_room_speak.py
"""
from pathlib import Path
import asyncio
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import artifacts_store as store_mod
import room_orchestrator as orch


def make_store():
    return store_mod.ArtifactStore(tempfile.mkdtemp(prefix="voice-room-speak-"))


def make_room(store, policy="rollcall"):
    """建一个有 host + 两个 worker + 一个 human 的点名房间。"""
    room = store.create_room({"name": "语音室", "respond_policy": policy})
    rid = room["id"]
    host = store.add_room_member(rid, {"display_name": "小明", "role": "host",
                                       "session_key": "sk-host"})
    b = store.add_room_member(rid, {"display_name": "阿工程", "role": "worker",
                                    "session_key": "sk-b"})
    c = store.add_room_member(rid, {"display_name": "阿评审", "role": "reviewer",
                                    "session_key": "sk-c"})
    store.add_room_member(rid, {"display_name": "观众", "role": "human"})
    return rid, host, b, c


class FakeGateway:
    """最小 gateway 替身：记录 submit/steer/abort 调用，快照忙闲可配。"""

    def __init__(self, busy=False, run_id="run-1"):
        self.connected = True
        self._ws = None
        self.busy = busy
        self.run_id = run_id
        self.submits = []
        self.steers = []
        self.snapshots = []
        self.aborts = []
        # 让 snapshot 自己炸：模拟"判读不出来就不 abort"的那条纪律。
        self.fail_snapshot = False

    async def connect(self):
        return {}

    async def close(self):
        pass

    async def request(self, method, params, timeout=None):
        if method == "active_turn_snapshot":
            self.snapshots.append(params)
            if self.fail_snapshot:
                raise orch.GatewayError("snapshot 探针崩了")
            return {"active": self.busy,
                    "runId": self.run_id if self.busy else None,
                    "sessionKey": params.get("sessionKey")}
        if method == "steer_turn":
            self.steers.append(params)
            return {"accepted": True}
        if method == "abort_turn":
            self.aborts.append(params)
            return {"ok": True}
        raise AssertionError(f"未预期的 gateway 方法: {method}")

    async def submit_turn(self, params, timeout=1800):
        self.submits.append(params)
        return {"final": True}


def make_orch(store, gateway):
    return orch.RoomOrchestrator(store, gateway=gateway, log=lambda m: None)


# ------------------------------------------------------------- 存储层语义


class SpeakStoreTests(unittest.TestCase):
    def setUp(self):
        self.store = make_store()
        self.rid, self.host, self.b, self.c = make_room(self.store)

    def tearDown(self):
        self.store.close()

    def test_speak_order_validation_and_idempotent(self):
        room = self.store.set_speak_order(
            self.rid, [self.b["member_id"], self.c["member_id"]])
        self.assertEqual(room["speak_order"],
                         [self.b["member_id"], self.c["member_id"]])
        self.assertEqual(room["speak_cursor"], 0)
        self.assertEqual(room["speak_state"], "idle")
        again = self.store.set_speak_order(
            self.rid, [self.b["member_id"], self.c["member_id"]])
        self.assertEqual(again["speak_order"], room["speak_order"])

    def test_speak_order_rejects_bad_members(self):
        mid = self.b["member_id"]
        with self.assertRaises(ValueError):
            self.store.set_speak_order(self.rid, [mid, mid])  # 重复
        with self.assertRaises(ValueError):
            self.store.set_speak_order(self.rid, ["不存在"])  # 不属于房间
        # human 不参与自动发言
        human = self.store.find_member(self.rid, "观众")
        with self.assertRaises(ValueError):
            self.store.set_speak_order(self.rid, [human["member_id"]])

    def test_incremental_window_excludes_consumed_and_noise(self):
        store = self.store
        rid = self.rid
        store.post_room_message(rid, {"text": "第一条", "author": "小明",
                                      "role": "user", "source": "human"})
        store.post_room_message(rid, {"text": "推进提示", "author": "小明",
                                      "role": "user", "source": "human",
                                      "kind": "activity"})
        store.post_room_message(rid, {"text": "状态变化", "author": "小明",
                                      "role": "user", "source": "human",
                                      "kind": "status"})
        store.post_room_message(rid, {"text": "工程发言", "author": "阿工程",
                                      "role": "bot", "source": "agent"})
        store.post_room_message(rid, {"text": "语音转写", "author": "阿评审",
                                      "role": "bot", "source": "agent",
                                      "kind": "voice"})
        rows = store.incremental_messages(rid, 1)
        self.assertEqual([r["seq"] for r in rows], [4, 5])
        store.set_member_input_seq(rid, self.b["member_id"], 1)
        o = orch.RoomOrchestrator.__new__(orch.RoomOrchestrator)
        o.store = store
        o._log = lambda m: None
        room = store.get_room(rid)
        lines, consumed = o._incremental_window(room, self.b)
        self.assertEqual(consumed, 5)
        self.assertTrue(any("seq=4" in line for line in lines))
        self.assertTrue(any("seq=5" in line for line in lines))
        self.assertFalse(any("seq=1" in line for line in lines))
        self.assertFalse(any("状态变化" in line for line in lines))

    def test_author_to_member_id_fallback(self):
        store = self.store
        msg, created = store.post_room_message(
            self.rid, {"text": "我是工程的总结", "author": "阿工程",
                       "role": "bot", "source": "agent"})
        self.assertTrue(created)
        self.assertEqual(msg["member_id"], self.b["member_id"])
        # 主持人自己发言不被自动归因
        host_msg, _ = store.post_room_message(
            self.rid, {"text": "主持人说", "author": "小明",
                       "role": "user", "source": "human"})
        self.assertEqual(host_msg["member_id"], "")

    def test_begin_finish_turn_is_atomic_and_monotonic(self):
        store = self.store
        mid = self.b["member_id"]
        self.assertTrue(store.begin_speak_turn(self.rid, mid, 1, 9))
        # 并发点名 fail closed
        self.assertFalse(store.begin_speak_turn(self.rid, self.c["member_id"], 2, 9))
        self.assertTrue(store.finish_speak_turn(self.rid, mid))
        room = store.get_room(self.rid)
        self.assertEqual(room["speak_cursor"], 1)
        self.assertEqual(store.get_member_input_seq(self.rid, mid), 9)
        # 单调：SET 只会 MAX，不会倒退
        store.set_member_input_seq(self.rid, mid, 3)
        self.assertEqual(store.get_member_input_seq(self.rid, mid), 9)
        # 重复 finish 无效
        self.assertFalse(store.finish_speak_turn(self.rid, mid))

    def test_skip_does_not_advance_input_seq(self):
        store = self.store
        mid = self.b["member_id"]
        store.set_speak_order(self.rid, [mid, self.c["member_id"]])
        store.begin_speak_turn(self.rid, mid, 1, 9)
        self.assertTrue(store.skip_speak_turn(self.rid, mid, "timeout"))
        self.assertEqual(store.get_member_input_seq(self.rid, mid), 0)
        room = store.get_room(self.rid)
        self.assertEqual(room["speak_cursor"], 1)
        self.assertEqual(room["speak_state"], "idle")

    def test_reset_round_keeps_input_seq_and_round_done(self):
        store = self.store
        mid = self.b["member_id"]
        store.set_speak_order(self.rid, [mid])
        store.begin_speak_turn(self.rid, mid, 1, 7)
        store.finish_speak_turn(self.rid, mid)
        self.assertEqual(store.get_room(self.rid)["speak_state"], "round_done")
        store.reset_speak_round(self.rid)
        room = store.get_room(self.rid)
        self.assertEqual(room["speak_cursor"], 0)
        self.assertEqual(room["speak_state"], "idle")
        self.assertEqual(store.get_member_input_seq(self.rid, mid), 7)


# ------------------------------------------------------------- 编排器语义


class OrchestratorSpeakTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.store = make_store()
        self.rid, self.host, self.b, self.c = make_room(self.store)

    def tearDown(self):
        self.store.close()

    def _point(self, text="@阿工程 说说"):
        """host 发一条带 @ 的消息，返回落库后的 msg。"""
        return self.store.post_room_message(
            self.rid, {"text": text, "author": "小明",
                       "role": "user", "source": "human"})[0]

    def _reply(self, name="阿工程", mid=None, text="总结"):
        return self.store.post_room_message(
            self.rid, {"text": text, "author": name,
                       "member_id": mid or self.b["member_id"],
                       "role": "bot", "source": "agent", "kind": "text"})[0]

    async def _settle(self):
        """让 _deliver 里 create_task 起的 _run_turn 有机会执行完。"""
        await asyncio.sleep(0.01)

    async def test_point_named_member_delivers_only_him(self):
        gw = FakeGateway()
        o = make_orch(self.store, gw)
        self.store.set_speak_order(self.rid, [self.b["member_id"], self.c["member_id"]])
        msg = self._point()
        await o._handle({"room_id": self.rid, "message": msg})
        await self._settle()
        self.assertEqual(len(gw.submits), 1)
        self.assertEqual(gw.submits[0]["sessionKey"], "sk-b")
        # 未点名的成员记 listening，零 submit/steer
        self.assertFalse(gw.steers)
        c_deliv = self.store.delivery_state(self.rid, msg["seq"], self.c["member_id"])
        self.assertIsNotNone(c_deliv)
        self.assertEqual(c_deliv["state"], "listening")

    async def test_second_turn_prompt_only_has_incremental_messages(self):
        gw = FakeGateway()
        o = make_orch(self.store, gw)
        self.store.set_speak_order(self.rid, [self.b["member_id"]])
        # 第一轮
        first = self._point("@阿工程 第一个话题")
        await o._handle({"room_id": self.rid, "message": first})
        await self._settle()
        self.assertEqual(len(gw.submits), 1)
        self.assertIn("seq=1", gw.submits[0]["message"])
        self._reply(text="总结一")
        await o._handle({"room_id": self.rid, "message":
                         self.store.room_messages(self.rid, after_seq=1, limit=1)[0]})
        # 回写后游标推进，一轮结束
        self.assertEqual(self.store.get_member_input_seq(
            self.rid, self.b["member_id"]), 1)
        self.assertEqual(self.store.get_room(self.rid)["speak_state"], "round_done")
        # 主持人显式再来一轮
        self.store.reset_speak_round(self.rid)
        second = self._point("@阿工程 第二个话题")
        await o._handle({"room_id": self.rid, "message": second})
        await self._settle()
        self.assertEqual(len(gw.submits), 2)
        prompt = gw.submits[1]["message"]
        self.assertIn("seq=3", prompt)
        self.assertNotIn("seq=1", prompt)

    async def test_unmentioned_and_off_zero_delivery(self):
        gw = FakeGateway()
        o = make_orch(self.store, gw)
        self.store.set_speak_order(self.rid, [self.b["member_id"]])
        # 没点名 → 全员 listening
        msg = self._point("大家想想")
        await o._handle({"room_id": self.rid, "message": msg})
        self.assertFalse(gw.submits)
        self.assertFalse(gw.steers)
        for m in (self.b, self.c):
            d = self.store.delivery_state(self.rid, msg["seq"], m["member_id"])
            self.assertEqual(d["state"], "listening")
        # off 急停 → 零投递，只有 skipped 留痕
        self.store.update_room(self.rid, {"respond_policy": "off"})
        off_msg = self._point("@阿工程 说")
        await o._handle({"room_id": self.rid, "message": off_msg})
        self.assertFalse(gw.submits)
        d = self.store.delivery_state(self.rid, off_msg["seq"], self.b["member_id"])
        self.assertEqual(d["state"], "skipped")

    async def test_model_override_goes_into_submit(self):
        gw = FakeGateway()
        o = make_orch(self.store, gw)
        self.store.update_room_member(
            self.rid, self.b["member_id"], {"model": "qwen/Qwen3-8B"})
        self.store.set_speak_order(self.rid, [self.b["member_id"]])
        await o._handle({"room_id": self.rid, "message": self._point()})
        await self._settle()
        self.assertEqual(len(gw.submits), 1)
        self.assertEqual(gw.submits[0]["modelOverride"],
                         {"mode": "model", "provider": "qwen", "model": "Qwen3-8B"})

    async def test_busy_with_bound_model_skips_without_steer(self):
        gw = FakeGateway(busy=True, run_id="run-1")
        o = make_orch(self.store, gw)
        self.store.update_room_member(
            self.rid, self.b["member_id"], {"model": "qwen/Qwen3-8B"})
        self.store.set_speak_order(self.rid, [self.b["member_id"]])
        msg = self._point()
        await o._handle({"room_id": self.rid, "message": msg})
        self.assertFalse(gw.steers)
        self.assertFalse(gw.submits)
        d = self.store.delivery_state(self.rid, msg["seq"], self.b["member_id"])
        self.assertEqual(d["state"], "skipped")
        self.assertIn("steer 无法切换成员模型", d["reason"])

    async def test_busy_without_model_still_steers(self):
        gw = FakeGateway(busy=True, run_id="run-1")
        o = make_orch(self.store, gw)
        self.store.set_speak_order(self.rid, [self.b["member_id"]])
        msg = self._point()
        await o._handle({"room_id": self.rid, "message": msg})
        self.assertEqual(len(gw.steers), 1)
        self.assertFalse(gw.submits)
        d = self.store.delivery_state(self.rid, msg["seq"], self.b["member_id"])
        self.assertEqual(d["state"], "accepted")

    async def test_manual_next_emits_activity_and_reuses_idempotency_key(self):
        gw = FakeGateway()
        o = make_orch(self.store, gw)
        mid = self.b["member_id"]
        self.store.set_speak_order(self.rid, [mid])
        result = await o.speak_next(self.rid, source="manual")
        self.assertTrue(result["ok"])
        acts = self.store.room_messages(self.rid, after_seq=0, limit=50)
        activity = [m for m in acts if m["kind"] == "activity"]
        self.assertEqual(len(activity), 1)
        self.assertEqual(activity[0]["idempotency_key"],
                         f"room:{self.rid}:speak-next:0:{mid}")
        # 同一幂等键再投递不会落第二条
        _, created = self.store.post_room_message(self.rid, {
            "text": activity[0]["text"], "author": "小明", "role": "user",
            "kind": "activity", "source": "human", "dedupe": False,
            "idempotency_key": activity[0]["idempotency_key"]})
        self.assertFalse(created)

    async def test_round_done_blocks_manual_next_not_host_text(self):
        gw = FakeGateway()
        o = make_orch(self.store, gw)
        mid = self.b["member_id"]
        self.store.set_speak_order(self.rid, [mid])
        first = self._point()
        await o._handle({"room_id": self.rid, "message": first})
        reply = self._reply()
        await o._handle({"room_id": self.rid, "message": reply})
        self.assertEqual(self.store.get_room(self.rid)["speak_state"], "round_done")
        blocked = await o.speak_next(self.rid, source="manual")
        self.assertFalse(blocked["ok"])
        self.assertEqual(blocked["error"], "speak-round-done")
        # host 文字指令允许隐式重开一轮
        again = await o.speak_next(self.rid, source="host", trigger_msg=self._point("@阿工程 再来"))
        self.assertTrue(again["ok"])

    async def test_timeout_skips_without_advancing_input_seq(self):
        gw = FakeGateway()
        o = make_orch(self.store, gw)
        mid = self.b["member_id"]
        self.store.set_speak_order(self.rid, [mid])
        msg = self._point()
        with mock.patch.object(orch, "ROOM_SPEAK_TIMEOUT_SEC", 0):
            await o._handle({"room_id": self.rid, "message": msg})
            await asyncio.sleep(0.05)
        self.assertEqual(self.store.get_member_input_seq(self.rid, mid), 0)
        room = self.store.get_room(self.rid)
        self.assertEqual(room["speak_cursor"], 1)
        d = self.store.delivery_state(self.rid, msg["seq"], mid)
        self.assertEqual(d["state"], "skipped")
        self.assertIn("超时", d["reason"])

    async def test_instruction_requires_member_id_and_incremental_only(self):
        o = orch.RoomOrchestrator.__new__(orch.RoomOrchestrator)
        o.store = self.store
        o._log = lambda m: None
        room = self.store.get_room(self.rid)
        text = o._instruction(room, self.b, self._point(),
                              ["seq=1 @小明（来源 human）：@阿工程 说说"])
        self.assertIn("本次增量", text)
        self.assertIn("source=agent", text)
        self.assertIn(f"member_id: {self.b['member_id']}", text)

    def test_instruction_focus_current_drops_window_and_own_history(self):
        """界面点名：即便传了增量窗口，指令里也不许出现历史/自己的发言。"""
        o = orch.RoomOrchestrator.__new__(orch.RoomOrchestrator)
        o.store = self.store
        o._log = lambda m: None
        room = self.store.get_room(self.rid)
        text = o._instruction(
            room, self.b, self._point("请针对这个新话题作答"),
            ["seq=1 @小明（来源 human）：旧话题",
             "seq=2 @阿评审（来源 agent）：别人已经回复过的内容",
             "seq=3 @阿工程（来源 agent）：我自己以前说过的话"],
            focus_current=True)
        self.assertIn("本次发言依据：仅主持人当前这条输入", text)
        self.assertIn("请针对这个新话题作答", text)
        self.assertNotIn("本次增量", text)
        self.assertNotIn("旧话题", text)
        self.assertNotIn("别人已经回复过的内容", text)
        self.assertNotIn("我自己以前说过的话", text)
        self.assertNotIn("你此前在这个房间说过的话", text)
        self.assertIn("source=agent", text)

    async def test_point_with_focus_current_delivers_only_current_input(self):
        """带 focus_current 的点名：指令只含本次输入，但游标仍推进到最大 seq。"""
        gw = FakeGateway()
        o = make_orch(self.store, gw)
        # 先堆三段历史：别人已回复的 + 该成员自己以前说过的
        self.store.post_room_message(
            self.rid, {"text": "历史话题甲", "author": "小明",
                       "role": "user", "source": "human"})
        self._reply(name="阿评审", mid=self.c["member_id"],
                    text="别人已经回复过的内容")
        self._reply(text="我自己以前说过的话")
        point = self.store.post_room_message(
            self.rid, {"text": "@阿工程 请针对这个新话题作答",
                       "author": "小明", "role": "user", "source": "human",
                       "focus_current": 1})[0]
        self.assertEqual(point["focus_current"], 1)
        await o._handle({"room_id": self.rid, "message": point})
        await self._settle()
        self.assertEqual(len(gw.submits), 1)
        prompt = gw.submits[0]["message"]
        self.assertIn("请针对这个新话题作答", prompt)
        self.assertIn("本次发言依据：仅主持人当前这条输入", prompt)
        self.assertNotIn("历史话题甲", prompt)
        self.assertNotIn("别人已经回复过的内容", prompt)
        self.assertNotIn("我自己以前说过的话", prompt)
        # 旧内容不进本次上下文，但 consumed_seq 照常推进 —— 下一轮不会再捞回来
        room = self.store.get_room(self.rid)
        self.assertGreaterEqual(room["speak_awaiting_consumed_seq"], point["seq"])

    async def test_point_without_focus_current_keeps_incremental_window(self):
        """不带标记（手打 @ / 解除禁言补读）保持旧语义：增量窗口照常带上。"""
        gw = FakeGateway()
        o = make_orch(self.store, gw)
        self.store.post_room_message(
            self.rid, {"text": "禁言期间的未读内容", "author": "小明",
                       "role": "user", "source": "human"})
        point = self._point("@阿工程 补一下")
        self.assertEqual(point["focus_current"], 0)
        await o._handle({"room_id": self.rid, "message": point})
        await self._settle()
        self.assertEqual(len(gw.submits), 1)
        self.assertIn("禁言期间的未读内容", gw.submits[0]["message"])

    def test_model_override_malformed_returns_none(self):
        o = orch.RoomOrchestrator.__new__(orch.RoomOrchestrator)
        o._log = lambda m: None
        self.assertIsNone(o._model_override({"model": "", "display_name": "x"}))
        self.assertIsNone(o._model_override({"model": "no-slash", "display_name": "x"}))
        self.assertEqual(
            o._model_override({"model": "qwen/Qwen3-8B", "display_name": "x"}),
            {"mode": "model", "provider": "qwen", "model": "Qwen3-8B"})


# ------------------------------------------------- 点名落空：不能没反馈


class RollcallNoFeedbackTests(unittest.IsolatedAsyncioTestCase):
    """主持人点名一个「投不出去」的对象时，房间必须有可见反馈。

    背景（QA 复现的 P2）：v2 早期 `_handle_rollcall` 在
    `target 不存在` 或 `input_mode != model` 时直接 `return`，
    既不记账也不推进 —— 页面上主持人点名后**毫无变化**，和
    「点名成功、对方还没回」长得一模一样，看起来像按钮坏了。

    现在：话筒/外部音源成员落一条 skipped 供前端显示；
    名字写错（target 为 None）退化成日志 + 全员 listening。
    两种情况都**不推进 speak_cursor**。
    """

    def setUp(self):
        self.store = make_store()
        self.rid, self.host, self.b, self.c = make_room(self.store)
        self.logs = []

    def tearDown(self):
        self.store.close()

    def _orch(self, gw=None):
        return orch.RoomOrchestrator(
            self.store, gateway=gw or FakeGateway(), log=self.logs.append)

    def _host_says(self, text, mentions=None):
        payload = {"text": text, "author": "小明",
                   "role": "user", "source": "human"}
        if mentions is not None:
            payload["mentions"] = mentions
        return self.store.post_room_message(self.rid, payload)[0]

    def _mic_member(self):
        """fixture 里的「观众」：role=human → 派生 input_mode=microphone。"""
        for member in self.store.list_room_members(self.rid):
            if member["display_name"] == "观众":
                return member
        self.fail("fixture 里没有「观众」这个话筒成员")

    async def test_point_microphone_member_records_skipped(self):
        gw = FakeGateway()
        o = self._orch(gw)
        mic = self._mic_member()
        self.assertEqual(mic["input_mode"], "microphone")
        # 话筒成员排不进发言顺序（存储层就拦），所以顺序里只有两个模型成员 ——
        # 这正是线上真实形态：主持人在文字里 @ 了一个话筒成员。
        self.store.set_speak_order(
            self.rid, [self.b["member_id"], self.c["member_id"]])
        before = self.store.get_room(self.rid)

        msg = self._host_says("@观众 你来说两句", mentions=["观众"])
        await o._handle({"room_id": self.rid, "message": msg})
        await asyncio.sleep(0.01)

        # ① 没有任何模型投递
        self.assertFalse(gw.submits, "话筒成员不该被 submit")
        self.assertFalse(gw.steers)

        # ② 落了一条 skipped，理由要能读给主持人看
        deliv = self.store.delivery_state(self.rid, msg["seq"], mic["member_id"])
        self.assertIsNotNone(deliv, "点名话筒成员必须有 skipped 记录，否则前端无反馈")
        self.assertEqual(deliv["state"], "skipped")
        self.assertIn("话筒", deliv["reason"])
        self.assertIn("本人", deliv["reason"])

        # ③ 游标/状态不动：没人开口，轮次不该往前走
        after = self.store.get_room(self.rid)
        self.assertEqual(after["speak_cursor"], before["speak_cursor"])
        self.assertEqual(after["speak_state"], before["speak_state"])
        self.assertNotEqual(after["speak_state"], "awaiting")

        # ④ 日志也留痕（运维排查用）
        self.assertTrue(any("不可投递" in line for line in self.logs),
                        f"应有「不可投递」日志，实际: {self.logs}")

    async def test_point_unknown_name_logs_and_does_not_touch_cursor(self):
        gw = FakeGateway()
        o = self._orch(gw)
        self.store.set_speak_order(
            self.rid, [self.b["member_id"], self.c["member_id"]])
        before = self.store.get_room(self.rid)

        # 「查无此人」不在本房：正文自动 @ 解析不会产生 mention，
        # 但 API/MCP 客户端可以显式传 mentions（拼错名字就是这个形态）。
        msg = self._host_says("@查无此人 你来说", mentions=["查无此人"])
        await o._handle({"room_id": self.rid, "message": msg})
        await asyncio.sleep(0.01)

        self.assertFalse(gw.submits)
        after = self.store.get_room(self.rid)
        self.assertEqual(after["speak_cursor"], before["speak_cursor"])
        self.assertNotEqual(after["speak_state"], "awaiting")
        # 名字没命中 → 没有 member_id 可挂，只能靠日志
        self.assertTrue(any("点名未命中" in line for line in self.logs),
                        f"应有「点名未命中」日志，实际: {self.logs}")
        # 但模型成员仍然记了 listening（说明"这条消息确实被处理过"）
        listening = self.store.delivery_state(
            self.rid, msg["seq"], self.b["member_id"])
        self.assertIsNotNone(listening)
        self.assertEqual(listening["state"], "listening")

    async def test_point_external_audio_member_has_its_own_reason(self):
        """外部音源不能复用话筒的措辞：让主持人照着错的提示去排查很坑。"""
        gw = FakeGateway()
        o = self._orch(gw)
        ext = self.store.add_room_member(
            self.rid, {"display_name": "调音台", "input_mode": "external_audio"})
        msg = self._host_says("@调音台 播一段", mentions=["调音台"])
        await o._handle({"room_id": self.rid, "message": msg})
        await asyncio.sleep(0.01)

        self.assertFalse(gw.submits)
        deliv = self.store.delivery_state(self.rid, msg["seq"], ext["member_id"])
        self.assertIsNotNone(deliv)
        self.assertEqual(deliv["state"], "skipped")
        self.assertIn("外部音源", deliv["reason"])
        self.assertNotIn("话筒", deliv["reason"])

    async def test_point_model_member_still_delivers(self):
        """回归防护：话筒判定不能误伤模型成员。"""
        gw = FakeGateway()
        o = self._orch(gw)
        self.store.set_speak_order(self.rid, [self.b["member_id"]])
        msg = self._host_says("@阿工程 说说")
        await o._handle({"room_id": self.rid, "message": msg})
        await asyncio.sleep(0.01)
        self.assertEqual(len(gw.submits), 1)
        self.assertEqual(gw.submits[0]["sessionKey"], "sk-b")
        deliv = self.store.delivery_state(self.rid, msg["seq"], self.b["member_id"])
        self.assertIsNotNone(deliv)
        self.assertNotEqual(deliv["state"], "skipped")


# ------------------------------------------------------------- 打断语义


class InterruptOrchestratorTests(unittest.IsolatedAsyncioTestCase):
    """主持人打断：abort 网关 turn、游标不动、只发事件不写持久 interrupted。"""

    def setUp(self):
        self.store = make_store()
        self.rid, self.host, self.b, self.c = make_room(self.store)
        self.gw = FakeGateway(busy=True, run_id="run-1")
        self.o = make_orch(self.store, self.gw)
        self.events = []
        self.store.bus.add_listener(lambda e, p: self.events.append((e, p)))

    def tearDown(self):
        self.store.close()

    async def _awaiting_b(self):
        """让 B 进入「正在发言」（新轮次、awaiting、trigger_seq 已落）。"""
        self.store.set_speak_order(
            self.rid, [self.b["member_id"], self.c["member_id"]])
        msg = self.store.post_room_message(
            self.rid, {"text": "@阿工程 说说", "author": "小明",
                       "role": "user", "source": "human"})[0]
        await self.o._handle({"room_id": self.rid, "message": msg})
        await asyncio.sleep(0.01)
        room = self.store.get_room(self.rid)
        self.assertEqual(room["speak_state"], "awaiting")
        return msg

    def _speak_events(self):
        return [p for e, p in self.events if e == "room.speak"]

    async def test_interrupt_calls_abort_with_runid(self):
        await self._awaiting_b()
        res = await self.o.speak_interrupt(self.rid, reason="主持人打断")
        self.assertTrue(res["ok"])
        self.assertEqual(len(self.gw.aborts), 1)
        params = self.gw.aborts[0]
        self.assertEqual(params["sessionKey"], "sk-b")
        # runId 必须来自 active_turn_snapshot，不能猜
        self.assertEqual(params["runId"], "run-1")
        self.assertEqual(params["reason"], "主持人打断")

    async def test_interrupt_keeps_cursor_and_input_seq(self):
        msg = await self._awaiting_b()
        before = self.store.get_room(self.rid)
        await self.o.speak_interrupt(self.rid)
        room = self.store.get_room(self.rid)
        self.assertEqual(room["speak_cursor"], before["speak_cursor"])
        self.assertEqual(room["speak_state"], "idle")
        self.assertEqual(room["speak_awaiting_member_id"], "")
        # 内容没被消费：被中断者下次还能读到这段
        self.assertEqual(self.store.get_member_input_seq(
            self.rid, self.b["member_id"]), 0)
        self.assertTrue(msg["seq"])

    async def test_interrupt_records_interrupted_delivery(self):
        msg = await self._awaiting_b()
        room = self.store.get_room(self.rid)
        trigger_seq = int(room["speak_awaiting_seq"] or 0)
        await self.o.speak_interrupt(self.rid, reason="主持人打断")
        d = self.store.delivery_state(self.rid, trigger_seq, self.b["member_id"])
        self.assertEqual(d["state"], "interrupted")
        self.assertIn("打断", d["reason"])
        self.assertTrue(msg["seq"])

    async def test_interrupt_publishes_sse(self):
        await self._awaiting_b()
        await self.o.speak_interrupt(self.rid)
        interrupted = [p for p in self._speak_events()
                       if p.get("state") == "interrupted"]
        self.assertEqual(len(interrupted), 1)
        self.assertEqual(interrupted[0]["member_id"], self.b["member_id"])
        self.assertEqual(interrupted[0]["cursor"], 0)

    async def test_interrupt_when_finish_already_won(self):
        """finish 抢在 interrupt 前面成功 → no-op，不记 interrupted。"""
        msg = await self._awaiting_b()
        room = self.store.get_room(self.rid)
        trigger_seq = int(room["speak_awaiting_seq"] or 0)
        with mock.patch.object(self.store, "interrupt_speak_turn",
                               return_value=False):
            res = await self.o.speak_interrupt(self.rid)
        self.assertTrue(res["ok"])
        self.assertTrue(res["already_finished"])
        d = self.store.delivery_state(self.rid, trigger_seq, self.b["member_id"])
        self.assertNotEqual((d or {}).get("state"), "interrupted")
        self.assertFalse([p for p in self._speak_events()
                          if p.get("state") == "interrupted"])
        self.assertTrue(msg["seq"])

    async def test_interrupt_gateway_offline_still_clears_awaiting(self):
        await self._awaiting_b()
        self.gw.connected = False
        res = await self.o.speak_interrupt(self.rid)
        self.assertTrue(res["ok"])
        self.assertFalse(self.gw.aborts)
        room = self.store.get_room(self.rid)
        self.assertEqual(room["speak_state"], "idle")
        # reason 里必须写清为什么没取消成功（可观测，不静默降级）
        self.assertIn("网关未取消", res["delivered"]["reason"])

    async def test_interrupt_snapshot_ambiguous_no_abort(self):
        await self._awaiting_b()
        self.gw.fail_snapshot = True
        res = await self.o.speak_interrupt(self.rid)
        self.assertTrue(res["ok"])
        self.assertFalse(self.gw.aborts, "判读不出就不能 abort")
        self.assertEqual(self.store.get_room(self.rid)["speak_state"], "idle")
        self.assertIn("网关未取消", res["delivered"]["reason"])

    async def test_interrupt_no_active_turn_still_clears(self):
        await self._awaiting_b()
        self.gw.busy = False  # turn 已自行结束
        res = await self.o.speak_interrupt(self.rid)
        self.assertTrue(res["ok"])
        self.assertTrue(res["aborted"].get("no_active_turn"))
        self.assertEqual(self.store.get_room(self.rid)["speak_state"], "idle")
        self.assertIn("已自行结束", res["delivered"]["reason"])

    async def test_interrupt_not_awaiting_409(self):
        res = await self.o.speak_interrupt(self.rid)
        self.assertFalse(res["ok"])
        self.assertEqual(res["error"], "speak-not-awaiting")

    async def test_interrupt_not_rollcall(self):
        self.store.update_room(self.rid, {"respond_policy": "mentions"})
        res = await self.o.speak_interrupt(self.rid)
        self.assertFalse(res["ok"])
        self.assertEqual(res["error"], "speak-not-rollcall")

    async def test_host_text_interrupt_word_triggers_abort(self):
        """主持人说「停一下」必须打断，而不是被当成普通发言丢掉。"""
        await self._awaiting_b()
        stop = self.store.post_room_message(
            self.rid, {"text": "停一下", "author": "小明",
                       "role": "user", "source": "human"})[0]
        await self.o._handle({"room_id": self.rid, "message": stop})
        self.assertEqual(len(self.gw.aborts), 1)
        room = self.store.get_room(self.rid)
        self.assertEqual(room["speak_state"], "idle")
        self.assertEqual(room["speak_cursor"], 0)

    async def test_host_text_interrupt_without_target_is_not_silent(self):
        """没人在发言时收到「停」：不打断，但也不能毫无痕迹。"""
        self.store.set_speak_order(
            self.rid, [self.b["member_id"], self.c["member_id"]])
        stop = self.store.post_room_message(
            self.rid, {"text": "停下", "author": "小明",
                       "role": "user", "source": "human"})[0]
        await self.o._handle({"room_id": self.rid, "message": stop})
        self.assertFalse(self.gw.aborts)
        states = [self.store.delivery_state(self.rid, stop["seq"], m["member_id"])
                  for m in (self.b, self.c)]
        self.assertTrue(all(d is not None and d["state"] == "listening"
                            for d in states))

    async def test_non_host_mention_does_not_deliver(self):
        """非主持人 @ 别人：零投递（点名制下自转必须禁用）。"""
        await self._awaiting_b()
        # 先让 B 结束这一轮，避免 awaiting 状态干扰
        self._reply_and_settle = None
        before = len(self.gw.submits)
        chat = self.store.post_room_message(
            self.rid, {"text": "@阿评审 你说说", "author": "阿工程",
                       "member_id": self.b["member_id"],
                       "role": "bot", "source": "agent"})[0]
        await self.o._handle({"room_id": self.rid, "message": chat})
        self.assertEqual(len(self.gw.submits), before)

    async def test_deliver_skips_non_model_member(self):
        """旧顺序表里残留了话筒成员：投递要落 skipped 且不碰 gateway。

        v4 起「下一位」不再把非模型成员送到 _deliver：speak_next 的懒跳过会在
        推进时直接越过他（否则 begin_speak_turn 没被调过、skip_speak_turn 是
        no-op，游标不动 → 轮次钉死在同一个人身上）。所以这里拆成两步验：
          1. speak_next 只看到话筒成员时，报 speak-order-not-model，不碰 gateway；
          2. 脏数据真流到 _deliver 时，仍然落 skipped + 说明原因（兜底不变）。
        """
        mic = self.store.add_room_member(
            self.rid, {"display_name": "话筒人", "input_mode": "microphone"})
        # 绕过 store 校验直接塞进顺序表（模拟历史脏数据）
        with self.store._lock:
            self.store._db.execute(
                "UPDATE rooms SET speak_order_json=?, speak_cursor=0,"
                " speak_state='idle' WHERE id=?", (store_mod._jdump([mic["member_id"]]), self.rid))
            self.store._db.commit()
        trigger = self.store.post_room_message(
            self.rid, {"text": "继续", "author": "小明",
                       "role": "user", "source": "human"})[0]
        before = len(self.gw.submits)
        res = await self.o.speak_next(
            self.rid, source="host", trigger_msg=trigger)
        self.assertFalse(res["ok"])
        self.assertEqual(res["error"], "speak-order-not-model")
        self.assertIn("话筒", res["message"])
        self.assertEqual(res.get("skipped"), ["话筒人"])
        self.assertEqual(len(self.gw.submits), before)

        # 兜底闸门：直接 _deliver 时仍然落 skipped 且说清 input_mode
        room = self.store.get_room(self.rid)
        member = next(m for m in room["members"] if m["member_id"] == mic["member_id"])
        await self.o._deliver(room, member, trigger, trigger["seq"])
        d = self.store.delivery_state(self.rid, trigger["seq"], mic["member_id"])
        self.assertEqual(d["state"], "skipped")
        self.assertIn("input_mode=microphone", d["reason"])
        self.assertEqual(len(self.gw.submits), before)

    async def test_instruction_includes_character_and_background(self):
        """人格设定粘贴原文，位置在房间公告之后、消息头之前。"""
        self.store.update_room_member(self.rid, self.b["member_id"], {
            "character": "说话慢、爱打比方",
            "background": "做过十年分布式存储"})
        room = self.store.get_room(self.rid)
        member = next(m for m in room["members"]
                      if m["member_id"] == self.b["member_id"])
        msg = self.store.room_messages(self.rid, after_seq=0, limit=1)
        trigger = msg[0] if msg else {"seq": 1, "author": "小明", "text": "x"}
        text = self.o._instruction(room, member, trigger,
                                   ["seq=1 @小明（来源 human）：说说"])
        self.assertIn("[你的人格设定 · 性格]", text)
        self.assertIn("说话慢、爱打比方", text)
        self.assertIn("[你的人格设定 · 知识背景]", text)
        self.assertIn("做过十年分布式存储", text)
        self.assertLess(text.index("[你的人格设定 · 性格]"),
                        text.index(f"[房间「{room.get('name')}」"))

    async def test_instruction_without_persona_has_no_section(self):
        room = self.store.get_room(self.rid)
        member = next(m for m in room["members"]
                      if m["member_id"] == self.b["member_id"])
        text = self.o._instruction(room, member, {"seq": 1, "author": "小明",
                                                  "text": "x"}, [])
        self.assertNotIn("人格设定", text)


class HostInterjectionTests(unittest.IsolatedAsyncioTestCase):
    """主持人插话：一开口就让当前发言人静默，说完再让被打断的人接着说。

    旧行为是"非打断类指令在有人发言时直接丢掉"，等于主持人插话没人理；
    新行为见 _handle_rollcall 的 ①②③④ 四选一。
    """

    def setUp(self):
        self.store = make_store()
        self.rid, self.host, self.b, self.c = make_room(self.store)
        self.store.set_speak_order(self.rid, [self.b["member_id"], self.c["member_id"]])

    def tearDown(self):
        self.store.close()

    def _host_says(self, text):
        return self.store.post_room_message(
            self.rid, {"text": text, "author": "小明",
                       "role": "user", "source": "human"})[0]

    async def _awaiting_b(self, gw):
        o = make_orch(self.store, gw)
        first = self._host_says("@阿工程 说说")
        await o._handle({"room_id": self.rid, "message": first})
        await asyncio.sleep(0.01)
        self.assertEqual(self.store.get_room(self.rid)["speak_state"], "awaiting")
        return o, first

    async def test_plain_interjection_interrupts_without_stop_word(self):
        """主持人只插一句「等一下」也要让 agent 立刻闭嘴（不再要求刹车词）。"""
        gw = FakeGateway()
        o, first = await self._awaiting_b(gw)
        # agent 正在生成（网关侧 turn 还活着）—— 这才是"需要 abort"的真实状态
        gw.busy = True
        interject = self._host_says("等一下，我先说两句")
        await o._handle({"room_id": self.rid, "message": interject})
        self.assertEqual(len(gw.aborts), 1, "应调用 abort_turn 掐掉正在飞的 turn")
        room = self.store.get_room(self.rid)
        self.assertEqual(room["speak_state"], "idle")
        self.assertEqual(room["speak_cursor"], 0, "游标要停在他身上，才能接着说完")
        d = self.store.delivery_state(self.rid, first["seq"], self.b["member_id"])
        self.assertEqual(d["state"], "interrupted")
        # 插话后挂起了"接着说"的任务
        self.assertIn(self.rid, o._resume_tasks)

    async def test_interjection_then_resume_redelivers_same_member(self):
        """主持人插一句、没点别人 → 落那 1.5s 后被打断的人接着说（带续说指令）。"""
        gw = FakeGateway()
        o, _first = await self._awaiting_b(gw)
        before = len(gw.submits)
        interject = self._host_says("等一下")
        with mock.patch.object(orch, "ROOM_RESUME_DELAY_SEC", 0.02):
            await o._handle({"room_id": self.rid, "message": interject})
            await asyncio.sleep(0.08)
        self.assertEqual(len(gw.submits), before + 1, "被打断者要自己接着说")
        self.assertEqual(gw.submits[-1]["sessionKey"], "sk-b")
        self.assertIn("接着你被打断的地方", gw.submits[-1]["message"])
        self.assertEqual(self.store.get_room(self.rid)["speak_state"], "awaiting")

    async def test_interjection_with_mention_switches_and_never_resumes(self):
        """主持人插话时点了别人 → 换人，被打断者不再自动续说。"""
        gw = FakeGateway()
        o, _first = await self._awaiting_b(gw)
        before = len(gw.submits)
        interject = self._host_says("@阿评审 你来说")
        with mock.patch.object(orch, "ROOM_RESUME_DELAY_SEC", 0.02):
            await o._handle({"room_id": self.rid, "message": interject})
            await asyncio.sleep(0.08)
        self.assertEqual(len(gw.submits), before + 1)
        self.assertEqual(gw.submits[-1]["sessionKey"], "sk-c", "该换阿评审说")
        self.assertNotIn(self.rid, o._resume_tasks, "点了别人就不能再自动续说")

    async def test_stop_word_does_not_resume(self):
        """主持人明确喊「停」且没点别人 → 就此结束，不自动恢复。"""
        gw = FakeGateway()
        o, _first = await self._awaiting_b(gw)
        before = len(gw.submits)
        stop = self._host_says("停一下")
        with mock.patch.object(orch, "ROOM_RESUME_DELAY_SEC", 0.02):
            await o._handle({"room_id": self.rid, "message": stop})
            await asyncio.sleep(0.08)
        self.assertEqual(len(gw.submits), before, "喊停后不该有人自动接着说")
        self.assertNotIn(self.rid, o._resume_tasks)

    async def test_resume_cancelled_by_manual_next(self):
        """挂了"接着说"之后主持人点了「下一位」：续说任务必须被撤掉。"""
        gw = FakeGateway()
        o, _first = await self._awaiting_b(gw)
        with mock.patch.object(orch, "ROOM_RESUME_DELAY_SEC", 5.0):
            interject = self._host_says("等一下")
            await o._handle({"room_id": self.rid, "message": interject})
            self.assertIn(self.rid, o._resume_tasks)
            await o.speak_next(self.rid, source="manual")
            self.assertNotIn(self.rid, o._resume_tasks)

    async def test_resume_noop_when_cursor_moved_on(self):
        """游标已经不在他身上（主持人换人了）：_resume_member 静默放弃。"""
        gw = FakeGateway()
        o, _first = await self._awaiting_b(gw)
        interject = self._host_says("等一下")
        await o._handle({"room_id": self.rid, "message": interject})
        before = len(gw.submits)
        self.store.set_speak_cursor(self.rid, 1)
        await o._resume_member(self.rid, self.b["member_id"], interject)
        self.assertEqual(len(gw.submits), before)

    async def test_casual_ack_does_not_interrupt(self):
        """主持人只是"嗯 / 对 / 好的 / 有道理"→ 谁都不打断，agent 继续念完。"""
        for text in ("嗯", "嗯嗯", "对", "好的", "有道理", "我觉得这个可以", "哈哈", "OK"):
            with self.subTest(text=text):
                self.tearDown(); self.setUp()
                gw = FakeGateway(busy=True)
                o, first = await self._awaiting_b(gw)
                before = len(gw.submits)
                before_state = self.store.delivery_state(
                    self.rid, first["seq"], self.b["member_id"])["state"]
                ack = self._host_says(text)
                await o._handle({"room_id": self.rid, "message": ack})
                self.assertEqual(len(gw.aborts), 0, f"{text!r} 不该 abort 正在飞的 turn")
                self.assertEqual(len(gw.submits), before, f"{text!r} 不该重新投递")
                room = self.store.get_room(self.rid)
                self.assertEqual(room["speak_state"], "awaiting", f"{text!r} 后应继续等回写")
                self.assertNotIn(self.rid, o._resume_tasks, f"{text!r} 不该挂续说任务")
                d = self.store.delivery_state(self.rid, first["seq"], self.b["member_id"])
                self.assertEqual(d["state"], before_state, "被打断者的投递状态不该变")

    async def test_ack_message_still_reaches_transcript(self):
        """附和也要落库、也要记 listening（前端要看得见"这句收到了"）。"""
        gw = FakeGateway()
        o, _first = await self._awaiting_b(gw)
        ack = self._host_says("嗯")
        await o._handle({"room_id": self.rid, "message": ack})
        room = self.store.get_room(self.rid)
        # 除正在发言的那位，其他成员都该有一条 listening
        others = [m["member_id"] for m in room["members"]
                  if m["member_id"] != self.b["member_id"]]
        states = [self.store.delivery_state(self.rid, ack["seq"], mid) for mid in others]
        self.assertTrue(any(d and d["state"] == "listening" for d in states),
                        "附和消息至少要记一条 listening")

    async def test_directive_that_looks_like_ack_still_interrupts(self):
        """带导播字眼的一律不算附和：'好的，我们继续' 仍然打断并推进轮次。"""
        for text in ("好的，那我们继续", "好，下一个", "嗯，你接着讲"):
            with self.subTest(text=text):
                self.tearDown(); self.setUp()
                gw = FakeGateway(busy=True)
                o, first = await self._awaiting_b(gw)
                said = self._host_says(text)
                await o._handle({"room_id": self.rid, "message": said})
                self.assertEqual(len(gw.aborts), 1, f"{text!r} 应该打断")
                d = self.store.delivery_state(self.rid, first["seq"],
                                              self.b["member_id"])
                self.assertEqual(d["state"], "interrupted")

    async def test_resume_instruction_forbids_repeating(self):
        room = self.store.get_room(self.rid)
        member = next(m for m in room["members"]
                      if m["member_id"] == self.b["member_id"])
        text = o_instruction = make_orch(self.store, FakeGateway())._instruction(
            room, member, {"seq": 9, "author": "小明", "text": "等一下"}, [],
            resume=True)
        self.assertIn("接着你被打断的地方", text)
        self.assertIn("严禁从头重复", text)
        self.assertNotIn("请只针对上面的本次增量写一段总结", o_instruction)


if __name__ == "__main__":
    unittest.main(verbosity=2)

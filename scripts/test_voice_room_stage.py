"""语音聊天室 · 第四轮：主持人自愈 / 主持人保护 / 模型目录。

对应三条线上问题：
  1. 「让某个 agent 发言，一直没有文字和语音回复」——
     根因不是模型，是**房间里没有主持人身份**（历史版本允许把主持人成员删掉），
     或者设置里改过「主持人名称」导致 message.author 对不上任何成员：
     这两种情况下主持人的每句话都落到「非 host 发言 → 静默」分支，
     界面上发了消息、房间里毫无反应。
     这里锁死两条：没有主持人时能自愈并真的投递；自定义署名也能被认成主持人。
  2. 主持人不能被删到 0 个（remove_room_member 的闸门）。
  3. 成员模型必须能列出 PilotV 已配置的模型库（gateway model_catalog_list）。

跑法：python scripts/test_voice_room_stage.py
"""
from pathlib import Path
import asyncio
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts"))

from test_voice_room_live import (  # noqa: E402  复用同一套夹具/替身
    FakeGateway, make_orch, make_store,
)


def make_broken_room(store):
    """一个**没有主持人成员**的点名制房间（线上 2c155625a7b0 的真实形态）。"""
    rid = store.create_room({"name": "没有主持人的房间",
                             "respond_policy": "rollcall"})["id"]
    member = store.add_room_member(rid, {"display_name": "啊啊",
                                         "input_mode": "model",
                                         "session_key": "aa"})
    return rid, member


class HostSelfHealTests(unittest.IsolatedAsyncioTestCase):
    """主持人身份缺失时，房间必须能自己恢复并真的把发言投出去。"""

    def setUp(self):
        self.store = make_store()
        self.rid, self.member = make_broken_room(self.store)
        self.o = make_orch(self.store)

    async def asyncTearDown(self):
        await self.o.stop()
        self.store.close()

    async def test_hostless_room_restores_host_and_delivers(self):
        """没有主持人成员：补建一个，并且这次点名真的投到 agent。"""
        self.assertFalse(
            any(m.get("is_host") for m in self.store.get_room(self.rid)["members"]),
            "前置条件：这个房间本来就没有主持人")
        msg = self.store.post_room_message(self.rid, {
            "text": "@啊啊 说句话", "author": "主持人", "role": "user",
            "source": "human", "mentions": ["啊啊"],
        })[0]
        await self.o._handle({"room_id": self.rid, "message": msg})
        await asyncio.sleep(0)
        await asyncio.sleep(0)

        room = self.store.get_room(self.rid)
        hosts = [m for m in room["members"] if m.get("is_host")]
        self.assertEqual(len(hosts), 1, "没有主持人的房间必须被自愈成 1 个主持人")
        self.assertEqual(hosts[0]["display_name"], "主持人")
        # 真的投出去了：这正是「一直没有文字和语音回复」的修复点。
        self.assertEqual(len(self.o.gateway.submits), 1)
        self.assertEqual(self.o.gateway.submits[0]["sessionKey"], "aa")
        self.assertEqual(room["speak_state"], "awaiting")

    async def test_custom_host_name_still_counts_as_host(self):
        """设置里改过「主持人名称」：署名对不上成员，仍按主持人处理。

        只改设置不会改成员行，所以 message.author 会和成员显示名不同。
        这条路径以前也是静默丢弃 —— 房间里看起来"agent 就是不回"。
        """
        host = self.store.add_room_member(self.rid, {
            "display_name": "11", "input_mode": "microphone", "is_host": 1})
        msg = self.store.post_room_message(self.rid, {
            "text": "@啊啊 你来", "author": "主持人", "role": "user",
            "source": "human", "mentions": ["啊啊"],
        })[0]
        await self.o._handle({"room_id": self.rid, "message": msg})
        await asyncio.sleep(0)
        await asyncio.sleep(0)

        self.assertEqual(len(self.o.gateway.submits), 1,
                         "自定义主持人署名的发言也必须能驱动投递")
        self.assertEqual(self.store.get_room(self.rid)["speak_awaiting_member_id"],
                         self.member["member_id"])
        # 不应该因为"署名对不上"又补一个主持人出来。
        hosts = [m for m in self.store.get_room(self.rid)["members"]
                 if m.get("is_host")]
        self.assertEqual([m["member_id"] for m in hosts], [host["member_id"]])

    async def test_agent_reply_is_never_mistaken_for_host(self):
        """agent 回写（role=bot / source=agent）不许被当成主持人。"""
        self.store.add_room_member(self.rid, {
            "display_name": "11", "input_mode": "microphone", "is_host": 1})
        msg = self.store.post_room_message(self.rid, {
            "text": "我说完了", "author": "没有这个成员", "role": "bot",
            "source": "agent",
        })[0]
        await self.o._handle({"room_id": self.rid, "message": msg})
        await asyncio.sleep(0)

        self.assertEqual(self.o.gateway.submits, [],
                         "agent 的产出不能被当成主持人指令去驱动新发言")


class HostProtectionTests(unittest.IsolatedAsyncioTestCase):
    """主持人不能被删到 0 个 —— 删掉之后整间房永久失聪，界面上还看不出来。"""

    def setUp(self):
        self.store = make_store()
        self.rid = self.store.create_room({"name": "保护主持人",
                                           "respond_policy": "rollcall"})["id"]
        self.host = self.store.add_room_member(self.rid, {
            "display_name": "主持人", "input_mode": "microphone", "is_host": 1})
        self.agent = self.store.add_room_member(self.rid, {
            "display_name": "阿工程", "input_mode": "model",
            "session_key": "sk-b"})

    def tearDown(self):
        self.store.close()

    def test_last_host_cannot_be_removed(self):
        with self.assertRaises(ValueError) as ctx:
            self.store.remove_room_member(self.rid, self.host["member_id"])
        self.assertIn("主持人", str(ctx.exception))
        names = [m["display_name"] for m in self.store.get_room(self.rid)["members"]]
        self.assertIn("主持人", names, "拒绝之后主持人必须还在")

    def test_promoting_another_member_swaps_host(self):
        """换主持人靠"升另一位"完成 —— 不能靠删（删被闸门拦住，否则死锁）。

        房内任何时刻主持人只有 1 个：升 B 的同时把 A 降下来。
        """
        promoted = self.store.update_room_member(
            self.rid, self.agent["member_id"], {"is_host": 1})
        self.assertEqual(promoted["is_host"], 1)
        hosts = [m for m in self.store.get_room(self.rid)["members"]
                 if m.get("is_host")]
        self.assertEqual([m["member_id"] for m in hosts], [self.agent["member_id"]])
        old = next(m for m in self.store.get_room(self.rid)["members"]
                   if m["member_id"] == self.host["member_id"])
        self.assertEqual(old["is_host"], 0, "原主持人必须被降级")
        # 旧主持人自己的输入方式没被顺手改掉。
        self.assertEqual(old["input_mode"], "microphone")

    def test_non_host_removal_unaffected(self):
        self.assertTrue(self.store.remove_room_member(self.rid,
                                                     self.agent["member_id"]))


class EnsureHostMemberTests(unittest.IsolatedAsyncioTestCase):

    def setUp(self):
        self.store = make_store()
        self.rid, self.member = make_broken_room(self.store)

    def tearDown(self):
        self.store.close()

    def test_ensure_is_idempotent(self):
        self.assertTrue(self.store.ensure_host_member(self.rid, "主持人"))
        self.assertFalse(self.store.ensure_host_member(self.rid, "主持人"),
                         "已经有主持人时不该再建一个")
        hosts = [m for m in self.store.get_room(self.rid)["members"]
                 if m.get("is_host")]
        self.assertEqual(len(hosts), 1)

    def test_ensure_bypasses_capacity(self):
        """修复不该被人数上限卡住：被卡住就等于修不了。"""
        rid = self.store.create_room({"name": "满员房", "respond_policy": "rollcall",
                                      "capacity": 1})["id"]
        self.store.add_room_member(rid, {"display_name": "占位", "input_mode": "model",
                                         "session_key": "sk-1"})
        self.assertTrue(self.store.ensure_host_member(rid, "主持人"))
        names = [m["display_name"] for m in self.store.get_room(rid)["members"]]
        self.assertIn("主持人", names)
        # 上限被同步抬到实际人数，后续不会再莫名撞上限。
        self.assertGreaterEqual(self.store.get_room(rid)["capacity"], len(names))


class ModelCatalogTests(unittest.IsolatedAsyncioTestCase):
    """成员模型下拉的数据源：gateway 的 model_catalog_list。"""

    class CatalogGateway(FakeGateway):
        def __init__(self, payload):
            super().__init__()
            self.payload = payload

        async def request(self, method, params, timeout=None):
            if method == "model_catalog_list":
                return self.payload
            return await super().request(method, params, timeout=timeout)

    async def test_list_models_normalizes_catalog(self):
        store = make_store()
        self.addCleanup(store.close)
        gw = self.CatalogGateway({
            "items": [
                {"id": "oMlx/Qwen4", "displayName": "Qwen4", "provider": "oMlx",
                 "model": "Qwen4", "available": True},
                {"id": "oMlx/Qwen3-tts", "displayName": "Qwen3-tts",
                 "available": True},
                {"id": "local-executor/opencode", "displayName": "OpenCode",
                 "available": True},
                {"id": "", "displayName": "坏数据"},
            ],
            "defaultSelection": {"provider": "oMlx", "model": "Qwen4"},
            "router": {"enabled": False, "autoAvailable": False},
        })
        o = make_orch(store, gw)
        out = await o.list_models()
        self.assertEqual([i["id"] for i in out["items"]],
                         ["oMlx/Qwen4", "oMlx/Qwen3-tts",
                          "local-executor/opencode"])
        self.assertEqual(out["items"][0]["label"], "Qwen4")
        self.assertEqual(out["default"], "oMlx/Qwen4")
        self.assertFalse(out["router"]["enabled"])

    async def test_list_models_reports_offline_gateway(self):
        store = make_store()
        self.addCleanup(store.close)
        gw = self.CatalogGateway({})
        gw.connected = False
        o = make_orch(store, gw)
        with self.assertRaises(orch_error()):
            await o.list_models()


def orch_error():
    import room_orchestrator
    return room_orchestrator.GatewayError


if __name__ == "__main__":
    unittest.main()

"""A11y Bridge 客户端单测（mock ADB，无需真机）。

覆盖：
  1. A11yConfig 从 AndroidAppConfig 映射
  2. is_available：包在+服务跑过 = True；否则 False
  3. clear：广播命令含配置与 token
  4. read_reply：等 done / 超时流式 / 空结果
  5. 适配器 A11y 优先 + 读不到回退 UI dump
"""
from pathlib import Path
import asyncio
import json
import sys
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from android_app_adapter import AndroidAppAdapter, AndroidAppConfig
from a11y_bridge import A11yBridgeClient, A11yConfig


def _proc(rc=0, out="", err=""):
    import subprocess
    return subprocess.CompletedProcess(args="", returncode=rc, stdout=out, stderr=err)


class TestA11yConfig(unittest.TestCase):
    def test_from_android_config(self):
        cfg = AndroidAppConfig(
            package="com.google.android.apps.bard",
            reply_id_parts=("assistant_robin_text", "response_text"),
            done_markers=("DONE",),
            min_reply_chars=6,
        )
        a = A11yConfig.from_android_config(cfg)
        self.assertEqual(a.target, "com.google.android.apps.bard")
        self.assertEqual(a.reply_ids, "assistant_robin_text,response_text")
        self.assertEqual(a.done_markers, "DONE")
        self.assertEqual(a.min_chars, 6)


class TestA11yBridgeClient(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.adapter = AndroidAppAdapter(AndroidAppConfig(
            package="com.google.android.apps.bard", device_id="emu-1"))
        self.client = A11yBridgeClient(
            self.adapter, A11yConfig(target="com.google.android.apps.bard"))

    @mock.patch.object(AndroidAppAdapter, "_run_adb")
    async def test_is_available_true(self, m):
        m.side_effect = [
            _proc(0, "package:/data/app/com.pilotv.a11ybridge/base.apk"),
            _proc(0, json.dumps({"status": "running", "target": "x"})),
        ]
        self.assertTrue(await self.client.is_available())

    @mock.patch.object(AndroidAppAdapter, "_run_adb")
    async def test_is_available_no_package(self, m):
        m.return_value = _proc(1, "")
        self.assertFalse(await self.client.is_available())

    @mock.patch.object(AndroidAppAdapter, "_run_adb")
    async def test_is_available_service_stopped(self, m):
        m.side_effect = [
            _proc(0, "package:/data/app/x.apk"),
            _proc(0, json.dumps({"status": "stopped"})),
        ]
        self.assertFalse(await self.client.is_available())

    @mock.patch.object(AndroidAppAdapter, "_run_adb")
    async def test_clear_broadcast(self, m):
        m.return_value = _proc(0, "Broadcast completed")
        ok = await self.client.clear()
        self.assertTrue(ok)
        cmd = m.call_args[0][0]
        self.assertIn("pilotv.a11y.CLEAR", cmd)
        self.assertIn("--es token 'pilotv'", cmd)
        self.assertIn("--es target 'com.google.android.apps.bard'", cmd)

    @mock.patch.object(AndroidAppAdapter, "_run_adb")
    async def test_read_reply_done(self, m):
        m.return_value = _proc(0, json.dumps(
            {"reply": "这是 Gemini 的完整回答内容", "status": "done"}))
        with mock.patch("asyncio.sleep", new_callable=mock.AsyncMock):
            r = await self.client.read_reply(timeout=4)
        self.assertEqual(r["reply"], "这是 Gemini 的完整回答内容")
        self.assertEqual(r["status"], "done")
        self.assertEqual(r["quality"], "ok")

    @mock.patch.object(AndroidAppAdapter, "_run_adb")
    async def test_read_reply_empty(self, m):
        m.return_value = _proc(1, "")
        with mock.patch("asyncio.sleep", new_callable=mock.AsyncMock):
            r = await self.client.read_reply(timeout=2)
        self.assertEqual(r["reply"], "")
        self.assertEqual(r["status"], "empty")


class TestA11yFallback(unittest.IsolatedAsyncioTestCase):
    @mock.patch.object(AndroidAppAdapter, "_wait_for_response", new_callable=mock.AsyncMock)
    @mock.patch.object(AndroidAppAdapter, "_press_enter", new_callable=mock.AsyncMock)
    @mock.patch.object(AndroidAppAdapter, "_input_text", new_callable=mock.AsyncMock)
    @mock.patch.object(AndroidAppAdapter, "_focus_input", new_callable=mock.AsyncMock)
    @mock.patch.object(AndroidAppAdapter, "_switch_to_adb_keyboard", new_callable=mock.AsyncMock)
    @mock.patch.object(AndroidAppAdapter, "_launch_app", new_callable=mock.AsyncMock)
    @mock.patch.object(AndroidAppAdapter, "_restore_ime", new_callable=mock.AsyncMock)
    @mock.patch("a11y_bridge.A11yBridgeClient.is_available", new_callable=mock.AsyncMock)
    async def test_falls_back_to_uidump_when_service_unavailable(self, mock_avail, *mocks):
        mock_avail.return_value = False
        a = AndroidAppAdapter(AndroidAppConfig(package="x.y", use_a11y=True))
        a._wait_for_response.return_value = "来自 UI dump 的回复"
        with mock.patch("asyncio.sleep", new_callable=mock.AsyncMock):
            result = await a.send_prompt("你好")
        self.assertEqual(result, "来自 UI dump 的回复")
        self.assertEqual(a.last_reply_source, "uidump")

    @mock.patch.object(AndroidAppAdapter, "_wait_for_response", new_callable=mock.AsyncMock)
    @mock.patch.object(AndroidAppAdapter, "_press_enter", new_callable=mock.AsyncMock)
    @mock.patch.object(AndroidAppAdapter, "_input_text", new_callable=mock.AsyncMock)
    @mock.patch.object(AndroidAppAdapter, "_focus_input", new_callable=mock.AsyncMock)
    @mock.patch.object(AndroidAppAdapter, "_switch_to_adb_keyboard", new_callable=mock.AsyncMock)
    @mock.patch.object(AndroidAppAdapter, "_launch_app", new_callable=mock.AsyncMock)
    @mock.patch.object(AndroidAppAdapter, "_restore_ime", new_callable=mock.AsyncMock)
    @mock.patch("a11y_bridge.A11yBridgeClient.is_available", new_callable=mock.AsyncMock)
    @mock.patch("a11y_bridge.A11yBridgeClient.read_reply", new_callable=mock.AsyncMock)
    async def test_a11y_reply_preferred(self, mock_read, mock_avail, *mocks):
        mock_avail.return_value = True
        mock_read.return_value = {"reply": "来自无障碍服务的回复",
                                  "status": "done", "quality": "ok"}
        a = AndroidAppAdapter(AndroidAppConfig(package="x.y", use_a11y=True))
        with mock.patch("asyncio.sleep", new_callable=mock.AsyncMock):
            result = await a.send_prompt("你好")
        self.assertEqual(result, "来自无障碍服务的回复")
        self.assertEqual(a.last_reply_source, "a11y")
        a._wait_for_response.assert_not_called()


if __name__ == "__main__":
    unittest.main(verbosity=2)

"""安卓 App 适配器（android_app）的单元测试。

测试范围：
  1. AndroidAppConfig 数据类
  2. ANDROID_APP_PRESETS 预定义配置
  3. get_android_app_config() 辅助函数
  4. AndroidAppAdapter 核心方法（mock ADB 命令）
  5. 存储层 add_room_member 对 android_app 字段的处理
  6. 编排器 _deliver_android_app 方法（mock ADB 交互）

跑法：python scripts/test_android_app_adapter.py
"""
from pathlib import Path
import asyncio
import json
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import artifacts_store as store_mod
from android_app_adapter import (
    AndroidAppConfig,
    AndroidAppAdapter,
    ANDROID_APP_PRESETS,
    get_android_app_config,
)


class TestAndroidAppConfig(unittest.TestCase):
    """测试 AndroidAppConfig 数据类。"""

    def test_basic_config(self):
        """基本配置：只有包名。"""
        cfg = AndroidAppConfig(package="com.example.app")
        self.assertEqual(cfg.package, "com.example.app")
        self.assertIsNone(cfg.deep_link)
        self.assertIsNone(cfg.device_id)

    def test_full_config(self):
        """完整配置：包名 + Deep Link + 设备 ID。"""
        cfg = AndroidAppConfig(
            package="com.openai.chatgpt",
            deep_link="chatgpt://new-chat?prompt=",
            device_id="emulator-5554",
        )
        self.assertEqual(cfg.package, "com.openai.chatgpt")
        self.assertEqual(cfg.deep_link, "chatgpt://new-chat?prompt=")
        self.assertEqual(cfg.device_id, "emulator-5554")


class TestAndroidAppPresets(unittest.TestCase):
    """测试预定义的 App 配置。"""

    def test_chatgpt_preset(self):
        """ChatGPT 预定义配置。"""
        cfg = ANDROID_APP_PRESETS["chatgpt"]
        self.assertEqual(cfg.package, "com.openai.chatgpt")
        self.assertEqual(cfg.deep_link, "chatgpt://new-chat?prompt=")

    def test_gemini_preset(self):
        """Gemini 预定义配置。"""
        cfg = ANDROID_APP_PRESETS["gemini"]
        self.assertEqual(cfg.package, "com.google.android.apps.bard")
        self.assertEqual(cfg.deep_link, "https://gemini.google.com/app?q=")

    def test_grok_preset(self):
        """Grok 预定义配置。"""
        cfg = ANDROID_APP_PRESETS["grok"]
        self.assertEqual(cfg.package, "ai.x.grok")
        self.assertEqual(cfg.deep_link, "grokbot://app/v1/prompt?text=")


class TestGetAndroidAppConfig(unittest.TestCase):
    """测试 get_android_app_config() 辅助函数。"""

    def test_preset_by_name(self):
        """通过名称获取预定义配置。"""
        cfg = get_android_app_config("chatgpt")
        self.assertIsNotNone(cfg)
        self.assertEqual(cfg.package, "com.openai.chatgpt")

    def test_preset_case_insensitive(self):
        """名称大小写不敏感：ChatGPT / chatgpt 都拿到同一份预设。"""
        cfg = get_android_app_config("ChatGPT")
        self.assertIsNotNone(cfg)
        self.assertEqual(cfg.package, "com.openai.chatgpt")

    def test_gmini_alias_points_to_gemini(self):
        """用户口误 gmini 必须落 Gemini 预设，不能退回默认 ChatGPT。"""
        cfg = get_android_app_config("gmini")
        self.assertIsNotNone(cfg)
        self.assertEqual(cfg.package, "com.google.android.apps.bard")
        self.assertEqual(cfg.deep_link, "https://gemini.google.com/app?q=")

    def test_package_name_fallback(self):
        """非预定义名称，但包含点号 → 当作包名。"""
        cfg = get_android_app_config("com.example.customapp")
        self.assertIsNotNone(cfg)
        self.assertEqual(cfg.package, "com.example.customapp")
        self.assertIsNone(cfg.deep_link)

    def test_unknown_name_returns_none(self):
        """未知名称且不含点号 → 返回 None。"""
        cfg = get_android_app_config("unknown_app")
        self.assertIsNone(cfg)


class TestAndroidAppAdapter(unittest.IsolatedAsyncioTestCase):
    """测试 AndroidAppAdapter 核心方法（mock ADB）。"""

    def setUp(self):
        self.config = AndroidAppConfig(
            package="com.openai.chatgpt",
            deep_link="chatgpt://new-chat?prompt=",
            device_id="emulator-5554",
        )
        self.adapter = AndroidAppAdapter(self.config)

    @mock.patch.object(AndroidAppAdapter, "_run_adb")
    async def test_launch_app_prefers_package_monkey(self, mock_run):
        """启动 App：优先按包名 monkey 启动 LAUNCHER（绕开被拦截的 Deep Link）。"""
        mock_run.return_value = mock.AsyncMock(
            returncode=0, stdout="", stderr=""
        )
        await self.adapter._launch_app()
        mock_run.assert_called_once()
        call_args = mock_run.call_args[0][0]
        self.assertIn("monkey -p com.openai.chatgpt", call_args)

    @mock.patch.object(AndroidAppAdapter, "_run_adb")
    async def test_launch_app_fallback_chain(self, mock_run):
        """启动 App：monkey 失败 → Deep Link → am start 逐级回退。"""
        mock_run.side_effect = [
            mock.AsyncMock(returncode=1, stdout="", stderr="error"),  # monkey
            mock.AsyncMock(returncode=1, stdout="", stderr="error"),  # deep link
            mock.AsyncMock(returncode=0, stdout="", stderr=""),       # am start
        ]
        await self.adapter._launch_app()
        self.assertEqual(mock_run.call_count, 3)
        calls = [c[0][0] for c in mock_run.call_args_list]
        self.assertIn("monkey -p com.openai.chatgpt", calls[0])
        self.assertIn("chatgpt://new-chat?prompt=", calls[1])
        self.assertIn("am start -n com.openai.chatgpt/.MainActivity", calls[2])

    @mock.patch.object(AndroidAppAdapter, "_run_adb")
    async def test_input_text(self, mock_run):
        """输入文本：空格转 %s，单引号转义。"""
        mock_run.return_value = mock.AsyncMock(
            returncode=0, stdout="", stderr=""
        )
        await self.adapter._input_text("Hello world's test")
        # 最后一次调用才是真正的输入（前面是先清空输入框的 DEL 序列）
        all_args = [c[0][0] for c in mock_run.call_args_list]
        self.assertTrue(any("input text" in a for a in all_args))
        call_args = all_args[-1]
        # 空格应该被替换为 %s，单引号被转义为 \'
        self.assertIn("Hello%sworld\\'s%stest", call_args)
        # 清空步骤：光标移到末尾 + 连发 DEL
        self.assertTrue(any("KEYCODE_MOVE_END" in a for a in all_args))

    @mock.patch.object(AndroidAppAdapter, "_run_adb")
    async def test_input_text_chinese_uses_adbkeyboard(self, mock_run):
        """中文 prompt 必须走 ADBKeyboard 的 B64 广播，不能送进 input text
        （后者遇非 ASCII 直接 NullPointerException，平板上什么都不会出现）。"""
        mock_run.return_value = mock.AsyncMock(
            returncode=0, stdout="", stderr=""
        )
        await self.adapter._input_text("你好，请简短回复")
        all_args = [c[0][0] for c in mock_run.call_args_list]
        self.assertTrue(any("ADB_INPUT_B64" in a for a in all_args))
        self.assertFalse(any("input text" in a for a in all_args))
        # B64 载荷是纯 base64（ASCII），不含原始中文
        import base64
        expected = base64.b64encode("你好，请简短回复".encode("utf-8")).decode("ascii")
        self.assertTrue(any(expected in a for a in all_args))

    def test_extract_reply_text_prefers_assistant_node(self):
        """回复正文从 assistant_robin_text 节点取，TTS 状态 desc 不算回复。"""
        xml = """<?xml version="1.0"?>
<hierarchy>
  <node text="" content-desc="Response complete"
        resource-id="com.google.android.googlequicksearchbox:id/assistant_robin_response_streaming_status_a11y"/>
  <node text="太阳从东方升起。"
        resource-id="com.google.android.googlequicksearchbox:id/assistant_robin_text"/>
  <node text="Gemini 是一款 AI 工具，其回答未必正确无误。"
        resource-id="com.google.android.googlequicksearchbox:id/assistant_robin_mode_boundary_note_body"/>
</hierarchy>"""
        self.assertEqual(self.adapter._extract_reply_text(xml), "太阳从东方升起。")
        # 通用文本提取应跳过 a11y/状态节点，不含 "Response complete"
        self.assertNotIn("Response complete", self.adapter._extract_texts(xml))

    def test_boilerplate_filters_timestamp(self):
        """状态栏时间/日期不能当成 App 回复（实测返回过 '16:45'）。"""
        self.assertTrue(self.adapter._is_boilerplate("16:45"))
        self.assertTrue(self.adapter._is_boilerplate("9:05:30"))
        self.assertTrue(self.adapter._is_boilerplate("12/06"))
        self.assertTrue(self.adapter._is_boilerplate("Gemini 是一款 AI 工具，回答未必正确"))
        # 正常回复不该被误杀
        self.assertFalse(self.adapter._is_boilerplate("2"))
        self.assertFalse(self.adapter._is_boilerplate("你好，答案是 42"))

    @mock.patch.object(AndroidAppAdapter, "_dump_ui")
    @mock.patch.object(AndroidAppAdapter, "_run_adb")
    async def test_press_enter_fallback(self, mock_run, mock_dump):
        """没有发送按钮时回退到 Enter（keycode 66）。"""
        mock_dump.return_value = "<hierarchy></hierarchy>"  # UI 里没有发送按钮
        mock_run.return_value = mock.AsyncMock(
            returncode=0, stdout="", stderr=""
        )
        await self.adapter._press_enter()
        call_args = mock_run.call_args[0][0]
        self.assertIn("input keyevent 66", call_args)

    @mock.patch.object(AndroidAppAdapter, "_dump_ui")
    @mock.patch.object(AndroidAppAdapter, "_run_adb")
    async def test_press_enter_taps_send_button(self, mock_run, mock_dump):
        """有"发送"按钮时点它，而不是按 Enter（ADBKeyboard 下 Enter 是换行）。"""
        mock_dump.return_value = (
            '<hierarchy><node content-desc="发送" '
            'bounds="[1452,2294][1508,2350]"/></hierarchy>')
        mock_run.return_value = mock.AsyncMock(
            returncode=0, stdout="", stderr=""
        )
        await self.adapter._press_enter()
        call_args = mock_run.call_args[0][0]
        self.assertIn("input tap", call_args)
        self.assertIn("1480 2322", call_args)  # 按钮中心
        self.assertNotIn("keyevent 66", call_args)

    @mock.patch.object(AndroidAppAdapter, "_dump_ui")
    async def test_extract_texts(self, mock_dump):
        """从 XML 中提取文本节点。"""
        xml = """<?xml version="1.0" encoding="UTF-8"?>
<hierarchy>
  <node text="Hello" content-desc="greeting"/>
  <node text="World" content-desc=""/>
  <node text="" content-desc="description"/>
</hierarchy>"""
        texts = self.adapter._extract_texts(xml)
        self.assertIn("Hello", texts)
        self.assertIn("greeting", texts)
        self.assertIn("World", texts)
        self.assertIn("description", texts)

    @mock.patch.object(AndroidAppAdapter, "_dump_ui")
    async def test_extract_texts_invalid_xml(self, mock_dump):
        """无效 XML 不崩溃，返回空列表。"""
        texts = self.adapter._extract_texts("<invalid>xml")
        self.assertEqual(texts, [])

    @mock.patch.object(AndroidAppAdapter, "_dump_ui")
    async def test_wait_for_response_finds_new_text(self, mock_dump):
        """等待回复：检测到新增文本。"""
        # 第一次 dump（基线）
        baseline_xml = """<?xml version="1.0"?>
<hierarchy>
  <node text="Initial screen"/>
</hierarchy>"""
        # 第二次 dump（有回复 + Gemini 生成完毕的免责声明）
        response_xml = """<?xml version="1.0"?>
<hierarchy>
  <node text="Initial screen"/>
  <node text="This is the AI response with more than 10 characters"/>
  <node text="Gemini 是一款 AI 工具，其回答未必正确无误"/>
</hierarchy>"""
        mock_dump.side_effect = [baseline_xml, response_xml]

        # 模拟 asyncio.sleep 避免真实等待
        with mock.patch("asyncio.sleep", new_callable=mock.AsyncMock):
            response = await self.adapter._wait_for_response(timeout=10)

        self.assertEqual(
            response,
            "This is the AI response with more than 10 characters",
        )

    @mock.patch.object(AndroidAppAdapter, "_dump_ui")
    async def test_wait_for_response_stability(self, mock_dump):
        """没有完成信号时，候选文本连续两轮一致才返回（防抓流式半句/无关卡片）。"""
        baseline_xml = '<hierarchy><node text="Initial"/></hierarchy>'
        r1 = ('<hierarchy><node text="Initial"/>'
              '<node text="黄历卡片干扰"/></hierarchy>')
        r2 = ('<hierarchy><node text="Initial"/>'
              '<node text="真正的回复内容"/></hierarchy>')
        r3 = ('<hierarchy><node text="Initial"/>'
              '<node text="真正的回复内容"/></hierarchy>')
        mock_dump.side_effect = [baseline_xml, r1, r2, r3, r3, r3]
        with mock.patch("asyncio.sleep", new_callable=mock.AsyncMock):
            response = await self.adapter._wait_for_response(timeout=10)
        self.assertEqual(response, "真正的回复内容")

    @mock.patch.object(AndroidAppAdapter, "_dump_ui")
    async def test_wait_for_response_timeout(self, mock_dump):
        """等待回复：超时返回最长文本。"""
        xml = """<?xml version="1.0"?>
<hierarchy>
  <node text="Short"/>
  <node text="This is a longer response text"/>
</hierarchy>"""
        mock_dump.return_value = xml

        with mock.patch("asyncio.sleep", new_callable=mock.AsyncMock):
            response = await self.adapter._wait_for_response(timeout=2)

        self.assertEqual(response, "This is a longer response text")

    @mock.patch("asyncio.create_subprocess_shell")
    async def test_run_adb(self, mock_create_subprocess):
        """执行 ADB 命令。"""
        # Mock asyncio.create_subprocess_shell
        mock_process = mock.AsyncMock()
        mock_process.communicate.return_value = (b"stdout", b"stderr")
        mock_process.returncode = 0
        mock_create_subprocess.return_value = mock_process

        result = await self.adapter._run_adb("adb shell echo test")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "stdout")
        self.assertEqual(result.stderr, "stderr")

    @mock.patch.object(AndroidAppAdapter, "send_prompt")
    async def test_send_prompt_success(self, mock_send):
        """发送 prompt 成功。"""
        mock_send.return_value = "AI response"
        result = await self.adapter.send_prompt("Hello", timeout=30)
        self.assertEqual(result, "AI response")
        mock_send.assert_called_once_with("Hello", timeout=30)

    @mock.patch.object(AndroidAppAdapter, "_launch_app")
    @mock.patch.object(AndroidAppAdapter, "_switch_to_adb_keyboard")
    @mock.patch.object(AndroidAppAdapter, "_focus_input")
    @mock.patch.object(AndroidAppAdapter, "_input_text")
    @mock.patch.object(AndroidAppAdapter, "_press_enter")
    @mock.patch.object(AndroidAppAdapter, "_wait_for_response")
    @mock.patch.object(AndroidAppAdapter, "_restore_ime")
    async def test_send_prompt_exception_returns_empty(
        self, mock_restore, mock_wait, mock_enter, mock_input, mock_focus,
        mock_switch, mock_launch
    ):
        """发送 prompt 异常时返回空字符串，且始终还原输入法。"""
        mock_wait.side_effect = Exception("ADB error")
        result = await self.adapter.send_prompt("Hello")
        self.assertEqual(result, "")
        mock_restore.assert_called_once()


class TestStoreAndroidAppIntegration(unittest.TestCase):
    """测试存储层对 android_app 字段的处理。"""

    def setUp(self):
        self.store = store_mod.ArtifactStore(
            tempfile.mkdtemp(prefix="android-app-test-")
        )
        self.room = self.store.create_room({"name": "测试房间"})
        self.rid = self.room["id"]

    def tearDown(self):
        self.store.close()

    def test_add_android_app_member(self):
        """添加 android_app 成员：字段存入 profile_json。"""
        member = self.store.add_room_member(
            self.rid,
            {
                "display_name": "ChatGPT Agent",
                "input_mode": "android_app",
                "android_app_package": "com.openai.chatgpt",
                "adb_device_id": "emulator-5554",
            },
        )
        self.assertEqual(member["input_mode"], "android_app")
        # 验证 profile_json 包含安卓字段
        profile = json.loads(member["profile_json"])
        self.assertEqual(profile["android_app_package"], "com.openai.chatgpt")
        self.assertEqual(profile["adb_device_id"], "emulator-5554")

    def test_add_android_app_member_without_device_id(self):
        """添加 android_app 成员：不指定设备 ID。"""
        member = self.store.add_room_member(
            self.rid,
            {
                "display_name": "Gemini Agent",
                "input_mode": "android_app",
                "android_app_package": "com.google.android.apps.bard",
            },
        )
        profile = json.loads(member["profile_json"])
        self.assertEqual(profile["android_app_package"], "com.google.android.apps.bard")
        self.assertNotIn("adb_device_id", profile)

    def test_add_android_app_member_with_existing_profile(self):
        """添加 android_app 成员：合并已有 profile_json。"""
        member = self.store.add_room_member(
            self.rid,
            {
                "display_name": "Grok Agent",
                "input_mode": "android_app",
                "android_app_package": "ai.x.grok",
                "profile_json": json.dumps({"custom_field": "value"}),
            },
        )
        profile = json.loads(member["profile_json"])
        self.assertEqual(profile["android_app_package"], "ai.x.grok")
        self.assertEqual(profile["custom_field"], "value")

    def test_add_android_app_member_invalid_mode(self):
        """添加成员：无效的 input_mode 抛异常。"""
        with self.assertRaises(ValueError) as ctx:
            self.store.add_room_member(
                self.rid,
                {
                    "display_name": "Invalid Agent",
                    "input_mode": "invalid_mode",
                },
            )
        self.assertIn("未知 input_mode", str(ctx.exception))

    def test_update_android_app_package_persists(self):
        """编辑成员时改的包名必须真的写进 profile_json（老实现整包忽略）。"""
        member = self.store.add_room_member(
            self.rid,
            {"display_name": "Gemini Agent", "input_mode": "android_app"},
        )
        updated = self.store.update_room_member(
            self.rid, member["member_id"],
            {"android_app_package": "com.google.android.apps.bard",
             "adb_device_id": "emulator-5554"})
        self.assertEqual(updated["android_app_package"],
                         "com.google.android.apps.bard")
        self.assertEqual(updated["adb_device_id"], "emulator-5554")
        profile = json.loads(self.store.get_room(self.rid)["members"][0]
                             ["profile_json"] or "{}")
        self.assertEqual(profile["android_app_package"],
                         "com.google.android.apps.bard")

    def test_android_app_member_no_session_key_required(self):
        """android_app 成员不需要 session_key。"""
        member = self.store.add_room_member(
            self.rid,
            {
                "display_name": "ChatGPT",
                "input_mode": "android_app",
                "android_app_package": "com.openai.chatgpt",
            },
        )
        # session_key 应该为空字符串或 None（非 model 模式）
        self.assertIn(member["session_key"], [None, ""])


class TestOrchestratorAndroidAppDelivery(unittest.IsolatedAsyncioTestCase):
    """测试编排器 _deliver_android_app 方法。"""

    def setUp(self):
        self.store = store_mod.ArtifactStore(
            tempfile.mkdtemp(prefix="orch-android-test-")
        )
        self.room = self.store.create_room(
            {"name": "语音室", "respond_policy": "rollcall"}
        )
        self.rid = self.room["id"]
        # 添加主持人
        self.host = self.store.add_room_member(
            self.rid,
            {"display_name": "主持人", "role": "host", "session_key": "sk-host"},
        )
        # 添加 android_app 成员
        self.android_member = self.store.add_room_member(
            self.rid,
            {
                "display_name": "ChatGPT Agent",
                "input_mode": "android_app",
                "android_app_package": "com.openai.chatgpt",
                "adb_device_id": "emulator-5554",
            },
        )

    def tearDown(self):
        self.store.close()

    @mock.patch("room_orchestrator.AndroidAppAdapter")
    async def test_deliver_android_app_success(self, mock_adapter_class):
        """投递到 android_app 成员：成功获取回复。"""
        # Mock AndroidAppAdapter
        mock_adapter = mock.AsyncMock()
        mock_adapter.send_prompt.return_value = "This is ChatGPT's response"
        mock_adapter_class.return_value = mock_adapter

        # 模拟编排器投递
        from room_orchestrator import RoomOrchestrator

        orch = RoomOrchestrator(
            self.store, gateway=mock.AsyncMock(), log=lambda m: None
        )

        # 调用 _deliver_android_app（需要 room, member, msg, seq, policy）
        room = self.store.get_room(self.rid)
        await orch._deliver_android_app(
            room,
            self.android_member,
            {"body": "Hello, how are you?"},
            seq=1,
            policy="rollcall",
        )

        # 验证 adapter 被正确调用
        mock_adapter_class.assert_called_once()
        mock_adapter.send_prompt.assert_called_once()

        # 验证回复被发布到房间
        messages = self.store.room_messages(self.rid, limit=10)
        # 应该有主持人的消息 + agent 的回复
        agent_messages = [m for m in messages if m["member_id"] == self.android_member["member_id"]]
        self.assertEqual(len(agent_messages), 1)
        self.assertEqual(agent_messages[0]["text"], "This is ChatGPT's response")

    @mock.patch("room_orchestrator.AndroidAppAdapter")
    async def test_deliver_android_app_empty_response(self, mock_adapter_class):
        """投递到 android_app 成员：回复为空字符串（不发布消息）。"""
        mock_adapter = mock.AsyncMock()
        mock_adapter.send_prompt.return_value = ""
        mock_adapter_class.return_value = mock_adapter

        from room_orchestrator import RoomOrchestrator

        orch = RoomOrchestrator(
            self.store, gateway=mock.AsyncMock(), log=lambda m: None
        )

        room = self.store.get_room(self.rid)
        await orch._deliver_android_app(
            room,
            self.android_member,
            {"body": "Test prompt"},
            seq=1,
            policy="rollcall",
        )

        # 验证没有消息被发布（空回复不发布）
        messages = self.store.room_messages(self.rid, limit=10)
        agent_messages = [m for m in messages if m["member_id"] == self.android_member["member_id"]]
        self.assertEqual(len(agent_messages), 0)

    @mock.patch("room_orchestrator.AndroidAppAdapter")
    async def test_deliver_without_package_fails_loudly(self, mock_adapter_class):
        """没配包名时不能偷偷回退 ChatGPT：用户会以为 Gemini 被调用了。"""
        member = self.store.add_room_member(
            self.rid,
            {"display_name": "没配包名", "input_mode": "android_app"},
        )
        from room_orchestrator import RoomOrchestrator
        orch = RoomOrchestrator(
            self.store, gateway=mock.AsyncMock(), log=lambda m: None)
        room = self.store.get_room(self.rid)
        await orch._deliver_android_app(
            room, member, {"body": "你好"}, seq=2, policy="rollcall")
        mock_adapter_class.assert_not_called()
        agent_messages = [m for m in self.store.room_messages(self.rid, limit=10)
                          if m["member_id"] == member["member_id"]]
        self.assertEqual(agent_messages, [])

    @mock.patch("room_orchestrator.AndroidAppAdapter")
    async def test_deliver_android_app_exception_handled(self, mock_adapter_class):
        """投递到 android_app 成员：异常被捕获，不崩溃。"""
        mock_adapter = mock.AsyncMock()
        mock_adapter.send_prompt.side_effect = Exception("ADB connection failed")
        mock_adapter_class.return_value = mock_adapter

        from room_orchestrator import RoomOrchestrator

        orch = RoomOrchestrator(
            self.store, gateway=mock.AsyncMock(), log=lambda m: None
        )

        room = self.store.get_room(self.rid)
        # 不应该抛异常
        await orch._deliver_android_app(
            room,
            self.android_member,
            {"body": "Test prompt"},
            seq=1,
            policy="rollcall",
        )

        # 验证没有消息被发布（异常被捕获）
        messages = self.store.room_messages(self.rid, limit=10)
        agent_messages = [m for m in messages if m["member_id"] == self.android_member["member_id"]]
        self.assertEqual(len(agent_messages), 0)


class TestP0Hardening(unittest.IsolatedAsyncioTestCase):
    """P0 加固：配置化选择器/超时、完整性校验与重试、按设备串行锁。"""

    def test_config_overrides_selectors(self):
        """config 提供选择器时覆盖类默认，没提供的仍回退默认（向后兼容）。"""
        cfg = AndroidAppConfig(
            package="com.example.newapp",
            done_markers=("DONE",),
            reply_id_parts=("my_reply",),
            send_desc=("Submit",),
            poll_interval=1,
            min_reply_chars=8,
        )
        a = AndroidAppAdapter(cfg)
        self.assertEqual(a._done_markers, ("DONE",))
        self.assertEqual(a._reply_id_parts, ("my_reply",))
        self.assertEqual(a._send_desc, ("Submit",))
        # 未覆盖的项（noise_id_parts）回退默认
        self.assertEqual(a._noise_id_parts,
                         AndroidAppAdapter._DEFAULT_NOISE_ID_PARTS)
        self.assertEqual(a.config.poll_interval, 1)

    def test_default_config_uses_gemini_selectors(self):
        """老配置（不带新字段）行为完全不变。"""
        a = AndroidAppAdapter(AndroidAppConfig(package="com.openai.chatgpt"))
        self.assertEqual(a._done_markers, AndroidAppAdapter._DEFAULT_DONE_MARKERS)
        self.assertIn("assistant_robin_text", a._reply_id_parts)
        self.assertEqual(a.config.launch_wait, 2.0)

    def test_assess_quality(self):
        """完整性判定：空/太短/纯标点 = 可疑，正常文本 = ok。"""
        a = AndroidAppAdapter(AndroidAppConfig(package="x.y"))
        self.assertEqual(a._assess_quality(""), "empty")
        self.assertEqual(a._assess_quality("ok"), "suspicious")
        self.assertEqual(a._assess_quality("——……"), "suspicious")
        self.assertEqual(a._assess_quality("这是一段正常回答内容"), "ok")

    @mock.patch.object(AndroidAppAdapter, "_dump_ui")
    async def test_suspicious_triggers_retry(self, mock_dump):
        """可疑短回复会触发第二次收集，取更长的那次结果。"""
        short = '<hierarchy><node text="嗯"/></hierarchy>'
        good = ('<hierarchy><node text="这是一段完整得多的正常回答内容"/>'
                '<node text="Gemini 是一款 AI 工具，回答未必正确无误"/></hierarchy>')
        mock_dump.side_effect = [short, short, short, good, good]
        with mock.patch("asyncio.sleep", new_callable=mock.AsyncMock):
            result = await AndroidAppAdapter(
                AndroidAppConfig(package="x.y")
            )._wait_for_response(timeout=4)
        self.assertIn("正常回答内容", result)

    def test_device_lock_per_device(self):
        """同一设备拿到同一把锁，不同设备各拿各的。"""
        l1 = AndroidAppAdapter._device_lock("dev-A")
        l1b = AndroidAppAdapter._device_lock("dev-A")
        l2 = AndroidAppAdapter._device_lock("dev-B")
        self.assertIs(l1, l1b)
        self.assertIsNot(l1, l2)

    @mock.patch.object(AndroidAppAdapter, "_collect_response")
    async def test_quality_recorded(self, mock_collect):
        """回复质量写入 last_reply_quality，供编排器标记 metadata。"""
        mock_collect.return_value = "这是一段足够长的正常回答内容"
        a = AndroidAppAdapter(AndroidAppConfig(package="x.y"))
        with mock.patch("asyncio.sleep", new_callable=mock.AsyncMock):
            await a._wait_for_response(timeout=2)
        self.assertEqual(a.last_reply_quality, "ok")


if __name__ == "__main__":
    unittest.main(verbosity=2)
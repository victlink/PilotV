#!/usr/bin/env python3
"""测试安卓 App 成员的 TTS 合成支持。

验证 _is_rollcall_summary 函数是否正确支持 input_mode='android_app' 的成员。
"""
import sys
import os

# 添加项目根目录到路径
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from artifacts_console import _is_rollcall_summary


def test_android_app_member():
    """测试安卓 App 成员是否能触发 TTS 合成。"""
    # 模拟一个 rollcall 房间
    room = {
        "id": "test-room",
        "respond_policy": "rollcall",
        "voice_enabled": 1,
        "members": [
            {
                "member_id": "host-1",
                "display_name": "主持人",
                "is_host": 1,
                "input_mode": "microphone",
            },
            {
                "member_id": "gemini-1",
                "display_name": "Gemini",
                "is_host": 0,
                "input_mode": "android_app",  # 关键：安卓 App 成员
            },
        ],
    }

    # 模拟一条安卓 App 成员的回复消息
    msg = {
        "seq": 1,
        "kind": "text",
        "source": "agent",
        "member_id": "gemini-1",
        "text": "这是 Gemini 的回复",
    }

    # 测试
    result = _is_rollcall_summary(room, msg, {})
    print(f"安卓 App 成员 TTS 触发测试: {'PASS' if result else 'FAIL'}")
    print(f"  - 房间策略: {room['respond_policy']}")
    print(f"  - 语音开关: {room['voice_enabled']}")
    print(f"  - 消息来源: {msg['source']}")
    print(f"  - 成员输入模式: android_app")
    print(f"  - 应该触发 TTS: {result}")

    return result


def test_model_member():
    """测试普通模型成员是否能触发 TTS 合成（回归测试）。"""
    room = {
        "id": "test-room-2",
        "respond_policy": "rollcall",
        "voice_enabled": 1,
        "members": [
            {
                "member_id": "model-1",
                "display_name": "模型成员",
                "is_host": 0,
                "input_mode": "model",
            },
        ],
    }

    msg = {
        "seq": 1,
        "kind": "text",
        "source": "agent",
        "member_id": "model-1",
        "text": "这是模型成员的回复",
    }

    result = _is_rollcall_summary(room, msg, {})
    print(f"\n普通模型成员 TTS 触发测试: {'PASS' if result else 'FAIL'}")
    print(f"  - 成员输入模式: model")
    print(f"  - 应该触发 TTS: {result}")

    return result


def test_microphone_member():
    """测试话筒成员不应该触发 TTS 合成。"""
    room = {
        "id": "test-room-3",
        "respond_policy": "rollcall",
        "voice_enabled": 1,
        "members": [
            {
                "member_id": "mic-1",
                "display_name": "话筒成员",
                "is_host": 0,
                "input_mode": "microphone",
            },
        ],
    }

    msg = {
        "seq": 1,
        "kind": "text",
        "source": "agent",
        "member_id": "mic-1",
        "text": "这是话筒成员的回复",
    }

    result = _is_rollcall_summary(room, msg, {})
    print(f"\n话筒成员 TTS 触发测试: {'PASS' if not result else 'FAIL'}")
    print(f"  - 成员输入模式: microphone")
    print(f"  - 不应该触发 TTS: {not result}")

    return not result


def main():
    """运行所有测试。"""
    print("=" * 60)
    print("安卓 App 成员 TTS 合成支持测试")
    print("=" * 60)

    results = []
    results.append(("安卓 App 成员", test_android_app_member()))
    results.append(("普通模型成员", test_model_member()))
    results.append(("话筒成员", test_microphone_member()))

    print("\n" + "=" * 60)
    print("测试结果汇总")
    print("=" * 60)

    all_pass = True
    for name, passed in results:
        status = "✓ PASS" if passed else "✗ FAIL"
        print(f"{status} - {name}")
        if not passed:
            all_pass = False

    print("=" * 60)
    if all_pass:
        print("所有测试通过！")
        return 0
    else:
        print("部分测试失败，请检查代码。")
        return 1


if __name__ == "__main__":
    sys.exit(main())
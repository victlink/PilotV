#!/usr/bin/env python3
"""诊断安卓 App 回复提取问题。

帮助用户排查"回复是一串代码"的问题。
"""
import asyncio
import sys
import os

# 添加项目根目录到路径
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from android_app_adapter import AndroidAppAdapter, AndroidAppConfig


async def diagnose_reply_extraction():
    """诊断回复提取逻辑。"""
    print("=" * 60)
    print("安卓 App 回复提取诊断")
    print("=" * 60)

    # 创建 Gemini 配置
    config = AndroidAppConfig(
        package="com.google.android.apps.bard",
        deep_link="https://gemini.google.com/app?q=",
    )

    adapter = AndroidAppAdapter(config)

    # 1. 检查 ADB 是否可用
    print("\n1. 检查 ADB 连接...")
    problem = adapter.preflight()
    if problem:
        print(f"   ✗ ADB 预检失败: {problem}")
        return False
    print("   ✓ ADB 连接正常")

    # 2. 测试 UI dump
    print("\n2. 测试 UI dump...")
    try:
        xml = await adapter._dump_ui()
        print(f"   ✓ UI dump 成功，长度: {len(xml)} 字符")

        # 提取文本
        texts = adapter._extract_texts(xml)
        print(f"   ✓ 提取到 {len(texts)} 个文本节点")

        if texts:
            print("\n   前 10 个文本节点:")
            for i, text in enumerate(texts[:10]):
                print(f"     {i+1}. {text[:80]}{'...' if len(text) > 80 else ''}")

        # 提取回复正文
        reply = adapter._extract_reply_text(xml)
        if reply:
            print(f"\n   ✓ 提取到回复正文: {reply[:100]}{'...' if len(reply) > 100 else ''}")
        else:
            print("\n   ⚠ 未提取到回复正文（可能当前界面没有回复）")

    except Exception as exc:
        print(f"   ✗ UI dump 失败: {exc}")
        return False

    # 3. 检查配置
    print("\n3. 检查配置...")
    print(f"   - 包名: {config.package}")
    print(f"   - Deep Link: {config.deep_link}")
    print(f"   - 回复 ID 片段: {adapter._reply_id_parts}")
    print(f"   - 噪声 ID 片段: {adapter._noise_id_parts}")
    print(f"   - 免责声明: {adapter._boilerplate}")

    # 4. 检查完成标记
    print("\n4. 检查完成标记...")
    print(f"   - 完成标记: {adapter._done_markers}")

    print("\n" + "=" * 60)
    print("诊断完成")
    print("=" * 60)

    print("\n如果回复显示为'一串代码'，可能的原因:")
    print("1. Gemini App 的 resource-id 与默认配置不匹配")
    print("2. 回复包含 XML/HTML 标签或特殊字符")
    print("3. ADB 读取时抓到了非正文内容（状态栏、按钮等）")
    print("\n建议:")
    print("1. 在平板上打开 Gemini App，发送一条测试消息")
    print("2. 运行此脚本查看实际的 UI dump 内容")
    print("3. 根据实际的 resource-id 调整配置")

    return True


def main():
    """运行诊断。"""
    try:
        success = asyncio.run(diagnose_reply_extraction())
        return 0 if success else 1
    except KeyboardInterrupt:
        print("\n诊断被用户中断")
        return 1
    except Exception as exc:
        print(f"\n诊断失败: {exc}")
        import traceback
        traceback.print_exc()
        return 1


if __name__ == "__main__":
    sys.exit(main())
# 快速修复：安卓 App 成员 TTS 合成

## 问题

群聊语音聊天中，Gemini（安卓 App 成员）能收到消息并回复，但 PilotV 中听不到语音。

## 修复

已修改 `artifacts_console.py` 中的 `_is_rollcall_summary` 函数，支持安卓 App 成员触发 TTS 合成。

## 应用修复

### 1. 重启服务

```bash
# 如果使用 systemd
sudo systemctl restart pilotv-artifacts

# 或手动重启进程
```

### 2. 验证修复

```bash
.venv/Scripts/python.exe scripts/test_android_app_tts.py
```

应该看到所有测试通过。

### 3. 测试语音播放

1. 打开房间设置
2. 确保房间的语音开关已开启
3. 添加或配置安卓 App 成员：
   - 输入模式: `android_app`
   - 安卓 App 包名: `com.google.android.apps.bard`（Gemini）或 `gemini`
   - TTS 引擎: `windows-sapi` 或 `edge-tts`
   - TTS 音色: 选择合适的音色
4. 主持人发送消息并 @ Gemini
5. 检查是否有语音播放

## 如果回复显示为"一串代码"

运行诊断脚本：

```bash
.venv/Scripts/python.exe scripts/diagnose_android_app_reply.py
```

根据诊断结果调整成员配置中的 `android_app_config_json`。

## 相关文件

- `artifacts_console.py`: 已修改
- `scripts/test_android_app_tts.py`: 测试脚本
- `scripts/diagnose_android_app_reply.py`: 诊断脚本
- `docs/android-app-tts-usage.md`: 详细使用说明

## 注意事项

1. 确保平板已连接并授权 ADB 调试
2. 确保平板已安装 ADBKeyboard 输入法（中文 prompt 需要）
3. 确保房间的 `voice_enabled` 不为 0
4. 确保成员配置了 `tts_engine` 和 `tts_voice`
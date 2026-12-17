# 安卓 App 成员 TTS 支持使用说明

## 问题修复

已修复安卓 App 成员（如 Gemini）在语音房间中无法触发 TTS 合成的问题。

### 修复内容

**文件**: `artifacts_console.py`  
**函数**: `_is_rollcall_summary`  
**修改**: 支持 `input_mode='android_app'` 的成员触发 TTS 合成

## 使用方法

### 1. 重启服务

修改后需要重启 PilotV 成果台服务：

```bash
# 如果使用 systemd
sudo systemctl restart pilotv-artifacts

# 或手动重启
# 停止当前进程后重新启动
```

### 2. 配置安卓 App 成员

在房间设置中添加安卓 App 成员：

1. 打开房间设置
2. 添加成员
3. 配置：
   - **显示名称**: Gemini（或其他名字）
   - **输入模式**: 选择 `android_app`
   - **安卓 App 包名**: `com.google.android.apps.bard`（Gemini）或 `gemini`
   - **TTS 引擎**: 选择 `windows-sapi` 或 `edge-tts`
   - **TTS 音色**: 选择合适的音色（如 `Microsoft Huihui Desktop` 或 `zh-CN-XiaoxiaoNeural`）

### 3. 测试语音播放

1. 创建或选择一个 rollcall 房间
2. 确保房间的语音开关已开启
3. 主持人发送消息并 @ Gemini
4. 检查：
   - Gemini 在平板上收到消息并回复
   - PilotV 中显示回复文本
   - 回复有语音播放（应该能听到声音）

## 诊断工具

### 检查回复提取问题

如果回复显示为"一串代码"或乱码，运行诊断脚本：

```bash
.venv/Scripts/python.exe scripts/diagnose_android_app_reply.py
```

这个脚本会：
- 检查 ADB 连接
- 测试 UI dump
- 显示提取的文本节点
- 显示回复正文提取结果

### 验证 TTS 合成

运行测试脚本验证修复：

```bash
.venv/Scripts/python.exe scripts/test_android_app_tts.py
```

## 常见问题

### Q: 安卓 App 成员没有语音播放

**检查清单**:
1. ✓ 房间策略是 `rollcall`
2. ✓ 房间语音开关已开启（`voice_enabled != 0`）
3. ✓ 成员的 `input_mode` 是 `android_app`
4. ✓ 成员配置了 `tts_engine` 和 `tts_voice`
5. ✓ 服务已重启（让修改生效）

### Q: 回复显示为"一串代码"

**可能原因**:
1. Gemini App 的 resource-id 与默认配置不匹配
2. 回复包含 XML/HTML 标签
3. ADB 读取时抓到了非正文内容

**解决方法**:
1. 运行诊断脚本查看实际的 UI dump
2. 根据实际的 resource-id 调整成员配置中的 `android_app_config_json`
3. 例如：
```json
{
  "reply_id_parts": ["assistant_robin_text", "response_text"],
  "noise_id_parts": ["streaming_status", "a11y"]
}
```

### Q: ADB 连接失败

**检查清单**:
1. ✓ 平板已连接并授权 ADB 调试
2. ✓ 运行 `adb devices` 能看到设备
3. ✓ 平板已安装 ADBKeyboard 输入法（中文 prompt 需要）
4. ✓ 环境变量 `PILOTV_ADB_BIN` 指向正确的 adb 路径（可选）

## 技术支持

如果问题仍然存在：

1. 查看服务日志，确认 TTS 合成没有报错
2. 运行诊断脚本，检查回复提取逻辑
3. 检查房间消息的 `audio_path` 字段，确认有音频文件生成
4. 查看 `docs/handoff-20261215-android-app-tts-fix.md` 了解详细修复说明

## 相关文件

- `artifacts_console.py`: TTS 合成触发逻辑
- `android_app_adapter.py`: 安卓 App 适配器
- `voice_tts.py`: TTS 合成引擎
- `static/rooms.js`: 前端语音播放逻辑
- `scripts/test_android_app_tts.py`: TTS 合成测试
- `scripts/diagnose_android_app_reply.py`: 回复提取诊断
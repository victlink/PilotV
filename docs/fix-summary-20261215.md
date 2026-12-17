# 修复总结：安卓 App 成员 TTS 合成支持

**日期**: 2026-12-15  
**问题**: 群聊语音聊天中，Gemini（安卓 App 成员）能收到消息并回复，但 PilotV 中听不到语音，且回复显示为"一串代码"

## 问题诊断

### 问题 1：安卓 App 成员的回复没有触发 TTS 合成

**根因**: `_is_rollcall_summary` 函数只检查 `input_mode == "model"` 的成员，而安卓 App 成员的 `input_mode` 是 `android_app`，导致它们的回复不会触发 TTS 合成。

**影响**: 
- 安卓 App 成员（如 Gemini）的回复没有音频文件
- 前端语音队列收不到 `audio_path`，不会播放
- 用户在语音房间里听不到安卓 App 成员的发言

### 问题 2：回复显示为"一串代码"

**可能原因**:
1. Gemini 返回的回复包含 XML/HTML 标签或特殊字符
2. ADB 读取回复时抓到了非正文内容（如状态栏、按钮文本、resource-id 等）
3. 回复提取逻辑没有正确过滤掉辅助节点

## 修复内容

### 1. 修改 `_is_rollcall_summary` 函数

**文件**: `artifacts_console.py`  
**函数**: `_is_rollcall_summary`  
**修改**: 将 `input_mode` 检查从只支持 `"model"` 扩展到支持 `"model"` 和 `"android_app"`

```python
# 修改前
for m in room.get("members", []):
    if m.get("member_id") == mid and (m.get("input_mode") or "model") == "model":
        return True

# 修改后
valid_modes = {"model", "android_app"}
for m in room.get("members", []):
    if m.get("member_id") == mid and (m.get("input_mode") or "model") in valid_modes:
        return True
```

### 2. 添加测试脚本

**文件**: `scripts/test_android_app_tts.py`  
**功能**: 验证安卓 App 成员、普通模型成员、话筒成员的 TTS 触发逻辑

**测试结果**: 所有测试通过 ✓

### 3. 添加诊断脚本

**文件**: `scripts/diagnose_android_app_reply.py`  
**功能**: 诊断安卓 App 回复提取问题，检查 ADB 连接、UI dump、文本提取等

### 4. 添加文档

- `docs/handoff-20261215-android-app-tts-fix.md`: 详细修复说明
- `docs/android-app-tts-usage.md`: 使用说明和常见问题

## 验证步骤

1. **重启服务**: 重启 PilotV 成果台服务，让修改生效
2. **运行测试**: `.venv/Scripts/python.exe scripts/test_android_app_tts.py`
3. **创建测试房间**: 创建一个 rollcall 房间，添加一个安卓 App 成员（Gemini）
4. **发送消息**: 主持人发送消息并 @ Gemini
5. **检查回复**: 
   - 确认 Gemini 在平板上收到消息并回复
   - 确认 PilotV 中显示回复文本
   - 确认回复有语音播放（检查消息的 `audio_path` 字段）

## 如果"一串代码"问题仍然存在

1. **运行诊断脚本**: `.venv/Scripts/python.exe scripts/diagnose_android_app_reply.py`
2. **查看 UI dump**: 检查实际的 XML 结构，确认 resource-id
3. **调整配置**: 在成员配置的 `android_app_config_json` 中调整 `reply_id_parts` 和 `noise_id_parts`

例如：
```json
{
  "reply_id_parts": ["assistant_robin_text", "response_text", "markdown_view"],
  "noise_id_parts": ["streaming_status", "a11y", "mode_boundary_note"]
}
```

## 相关文件

- `artifacts_console.py`: TTS 合成触发逻辑（已修改）
- `android_app_adapter.py`: 安卓 App 适配器
- `voice_tts.py`: TTS 合成引擎
- `static/rooms.js`: 前端语音播放逻辑
- `scripts/test_android_app_tts.py`: TTS 合成测试（新增）
- `scripts/diagnose_android_app_reply.py`: 回复提取诊断（新增）
- `docs/handoff-20261215-android-app-tts-fix.md`: 详细修复说明（新增）
- `docs/android-app-tts-usage.md`: 使用说明（新增）

## 注意事项

1. **TTS 引擎配置**: 确保安卓 App 成员配置了 `tts_engine` 和 `tts_voice`，否则会使用默认引擎
2. **房间语音开关**: 确保房间的 `voice_enabled` 不为 0，否则不会触发 TTS
3. **ADB 设备**: 确保平板已连接并授权 ADB 调试
4. **ADBKeyboard**: 确保平板已安装 ADBKeyboard 输入法（中文 prompt 需要）

## 后续优化建议

1. **回复质量监控**: 在 delivery metadata 中记录回复质量（ok/suspicious/empty），便于识别不可信回复
2. **多 App 支持**: 为其他安卓 App（ChatGPT、Grok 等）优化回复提取逻辑
3. **错误处理增强**: 在 TTS 合成失败时给出更明确的错误提示
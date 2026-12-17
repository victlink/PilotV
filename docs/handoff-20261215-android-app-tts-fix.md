# 安卓 App 成员 TTS 合成修复

**日期**: 2026-12-15  
**问题**: 群聊语音聊天中，Gemini（安卓 App 成员）能收到消息并回复，但 PilotV 中听不到语音，且回复显示为"一串代码"

## 问题诊断

### 问题 1：安卓 App 成员的回复没有触发 TTS 合成

**根因**: `_is_rollcall_summary` 函数（artifacts_console.py）只检查 `input_mode == "model"` 的成员，而安卓 App 成员的 `input_mode` 是 `android_app`，导致它们的回复不会触发 TTS 合成。

**影响**: 
- 安卓 App 成员（如 Gemini）的回复没有音频文件
- 前端语音队列收不到 `audio_path`，不会播放
- 用户在语音房间里听不到安卓 App 成员的发言

### 问题 2：回复显示为"一串代码"

**可能原因**:
1. Gemini 返回的回复包含 XML/HTML 标签或特殊字符
2. ADB 读取回复时抓到了非正文内容（如状态栏、按钮文本、resource-id 等）
3. 回复提取逻辑没有正确过滤掉辅助节点

## 修复方案

### 修复 1：支持安卓 App 成员的 TTS 合成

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

### 修复 2：改进回复提取逻辑（可选）

如果"一串代码"问题仍然存在，可能需要：

1. **检查 ADB UI dump 输出**: 运行 `adb shell uiautomator dump` 查看实际的 XML 结构
2. **调整 `_reply_id_parts`**: 根据 Gemini App 的实际 resource-id 调整回复正文节点的选择器
3. **增强 `_is_boilerplate` 过滤**: 添加更多过滤规则，排除状态栏、按钮文本等

## 验证步骤

1. **重启服务**: 重启 PilotV 成果台服务，让修改生效
2. **创建测试房间**: 创建一个 rollcall 房间，添加一个安卓 App 成员（Gemini）
3. **发送消息**: 主持人发送消息并 @ Gemini
4. **检查回复**: 
   - 确认 Gemini 在平板上收到消息并回复
   - 确认 PilotV 中显示回复文本
   - 确认回复有语音播放（检查消息的 `audio_path` 字段）
5. **检查日志**: 查看服务日志，确认 TTS 合成没有报错

## 相关文件

- `artifacts_console.py`: TTS 合成触发逻辑
- `android_app_adapter.py`: 安卓 App 适配器，负责 ADB 控制和回复提取
- `voice_tts.py`: TTS 合成引擎
- `static/rooms.js`: 前端语音播放逻辑

## 注意事项

1. **TTS 引擎配置**: 确保安卓 App 成员配置了 `tts_engine` 和 `tts_voice`，否则会使用默认引擎
2. **房间语音开关**: 确保房间的 `voice_enabled` 不为 0，否则不会触发 TTS
3. **ADB 设备**: 确保平板已连接并授权 ADB 调试
4. **ADBKeyboard**: 确保平板已安装 ADBKeyboard 输入法（中文 prompt 需要）

## 后续优化建议

1. **回复质量监控**: 在 delivery metadata 中记录回复质量（ok/suspicious/empty），便于识别不可信回复
2. **多 App 支持**: 为其他安卓 App（ChatGPT、Grok 等）优化回复提取逻辑
3. **错误处理增强**: 在 TTS 合成失败时给出更明确的错误提示
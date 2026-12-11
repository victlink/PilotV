# PilotV 安卓 App 集成方案实现总结

**实现日期**: 2026-06-12  
**实现范围**: 通过 ADB 接入安卓手机/平板上的 AI App（ChatGPT、Gemini、Grok）作为语音房间成员

---

## 一、实现概览

### 1.1 核心功能

PilotV 现在支持通过 ADB（Android Debug Bridge）控制安卓设备上的 AI 应用，将其作为语音房间的发言来源。新增的 `android_app` 输入模式允许：

- 通过 ADB 启动安卓 AI 应用
- 自动输入 prompt 并发送
- 等待并读取 AI 回复
- 将回复回注到语音房间

### 1.2 支持的 AI 应用

预定义了三个主流 AI 应用的配置：

| 应用 | 包名 | Deep Link |
|------|------|-----------|
| ChatGPT | `com.openai.chatgpt` | `chatgpt://new-chat?prompt=` |
| Gemini | `com.google.android.apps.bard` | `https://gemini.google.com/app?q=` |
| Grok | `ai.x.grok` | `grokbot://app/v1/prompt?text=` |

也支持自定义包名的安卓 AI 应用。

---

## 二、实现的文件

### 2.1 新增文件

#### `android_app_adapter.py`（214 行）

核心 ADB 适配器，包含：

- **`AndroidAppConfig`** 数据类：存储 App 配置（包名、Deep Link、设备 ID）
- **`AndroidAppAdapter`** 类：ADB 控制逻辑
  - `send_prompt()`: 发送 prompt 并等待回复
  - `_launch_app()`: 启动 App（优先 Deep Link，失败回退到 `am start`）
  - `_input_text()`: 输入文本（空格转 `%s`，单引号转义）
  - `_press_enter()`: 按 Enter 键（keycode 66）
  - `_wait_for_response()`: 轮询等待回复（每 2 秒 dump UI，对比文本变化）
  - `_dump_ui()`: 导出无障碍树（XML）
  - `_extract_texts()`: 从 XML 提取文本节点
  - `_run_adb()`: 执行 ADB 命令
- **`ANDROID_APP_PRESETS`** 字典：预定义 App 配置
- **`get_android_app_config()`** 函数：获取 App 配置（支持名称或包名）

#### `scripts/test_android_app_adapter.py`（470 行）

完整的单元测试套件，包含 28 个测试用例：

- **TestAndroidAppConfig**: 测试配置数据类
- **TestAndroidAppPresets**: 测试预定义配置
- **TestGetAndroidAppConfig**: 测试配置获取函数
- **TestAndroidAppAdapter**: 测试适配器核心方法（mock ADB）
- **TestStoreAndroidAppIntegration**: 测试存储层集成
- **TestOrchestratorAndroidAppDelivery**: 测试编排器投递逻辑

### 2.2 修改的文件

#### `artifacts_store.py`

**修改内容**：

1. 扩展 `ROOM_INPUT_MODES` 元组，添加 `"android_app"`：
   ```python
   ROOM_INPUT_MODES = ("microphone", "external_audio", "model", "android_app")
   ```

2. 修改 `add_room_member()` 方法，支持安卓 App 字段：
   - 解析 `profile_json` 字段
   - 存储 `android_app_package` 和 `adb_device_id` 到 `profile_json`
   - 避免修改表结构（向后兼容）

#### `room_orchestrator.py`

**修改内容**：

1. 导入安卓适配器：
   ```python
   from android_app_adapter import AndroidAppAdapter, AndroidAppConfig, get_android_app_config
   ```

2. 新增 `_deliver_android_app()` 方法（~80 行）：
   - 处理 rollcall 点名制下的发言位占用
   - 构建 prompt（复用 `_instruction()` 的人格注入逻辑）
   - 从 `profile_json` 解析安卓 App 配置
   - 创建 `AndroidAppAdapter` 并调用 `send_prompt()`
   - 将回复通过 `post_room_message()` 回注到房间
   - 记录投递状态和更新 `last_input_seq`

3. 修改 `_deliver()` 方法，添加 `android_app` 分支：
   ```python
   if mode == "android_app":
       await self._deliver_android_app(room, member, msg, seq, policy)
       return
   ```

#### `static/rooms.html`

**修改内容**：

1. 在输入模式下拉框添加新选项：
   ```html
   <option value="android_app">安卓 App（ADB 控制）</option>
   ```

2. 添加两个新表单字段：
   - `android-app-field`: App 包名（带 datalist 提示 ChatGPT/Gemini/Grok）
   - `adb-device-field`: ADB 设备 ID（可选）

#### `static/rooms.js`

**修改内容**：

1. 更新 `syncSessionField()` 函数，根据选择的模式显示/隐藏安卓字段
2. 更新表单提交逻辑，包含 `android_app_package` 和 `adb_device_id` 字段

---

## 三、技术细节

### 3.1 ADB 控制流程

```
1. 启动 App
   ├─ 尝试 Deep Link（am start -a android.intent.action.VIEW -d <url>）
   └─ 失败回退到 am start -n <package>/.MainActivity

2. 输入文本
   └─ adb shell input text '<escaped_text>'
      （空格 → %s，单引号 → \'）

3. 发送消息
   └─ adb shell input keyevent 66（Enter 键）

4. 等待回复
   ├─ 每 2 秒 dump 一次 UI（uiautomator dump）
   ├─ 对比基线，找出新增文本节点
   └─ 返回最长的文本（通常是回复内容）

5. 读取回复
   └─ 解析 XML，提取 text 和 content-desc 属性
```

### 3.2 存储设计

**避免数据库迁移**：安卓 App 专用字段存储在现有的 `profile_json` 字段中：

```json
{
  "android_app_package": "com.openai.chatgpt",
  "adb_device_id": "emulator-5554"
}
```

**优势**：
- 向后兼容（旧数据不受影响）
- 无需修改表结构
- 灵活的扩展性（可以存储更多安卓相关配置）

### 3.3 容错机制

1. **Deep Link 失败**：自动回退到 `am start`
2. **ADB 命令失败**：捕获异常，返回空字符串，不崩溃
3. **超时处理**：等待超时后返回当前屏幕上的最长文本
4. **XML 解析失败**：返回空列表，不抛异常

---

## 四、测试结果

### 4.1 新增测试（28 个）

```
Ran 28 tests in 3.490s
OK
```

**测试覆盖**：
- ✅ 配置数据类（2 个测试）
- ✅ 预定义配置（3 个测试）
- ✅ 配置获取函数（4 个测试）
- ✅ 适配器核心方法（11 个测试）
- ✅ 存储层集成（5 个测试）
- ✅ 编排器投递逻辑（3 个测试）

### 4.2 现有测试（51 个）

```
Ran 51 tests in 4.790s
OK
```

**验证内容**：
- ✅ 语音房间发言顺序
- ✅ 增量窗口逻辑
- ✅ 模型覆盖
- ✅ 静默处理
- ✅ 超时处理
- ✅ 主持人插话
- ✅ 点名制投递

**结论**：所有测试通过，无回归问题。

---

## 五、使用示例

### 5.1 前端配置

1. 在房间设置页面，选择输入模式为「安卓 App（ADB 控制）」
2. 填写 App 包名（如 `com.openai.chatgpt` 或选择预定义名称）
3. （可选）填写 ADB 设备 ID（如 `emulator-5554`）
4. 点击「添加成员」

### 5.2 API 调用

```python
# 添加安卓 App 成员
member = store.add_room_member(
    room_id,
    {
        "display_name": "ChatGPT Agent",
        "input_mode": "android_app",
        "android_app_package": "com.openai.chatgpt",
        "adb_device_id": "emulator-5554",
    },
)
```

### 5.3 编排器投递

当主持人点名安卓 App 成员时，编排器会：

1. 构建 prompt（包含人格设定和上下文）
2. 通过 ADB 发送到安卓 App
3. 等待回复（最多 30 秒）
4. 将回复回注到语音房间
5. 记录投递状态

---

## 六、未来扩展

### 6.1 短期优化

1. **支持更多 AI 应用**：添加 Claude、Copilot 等预定义配置
2. **智能输入框定位**：通过 UI 层级自动找到输入框，而不是依赖默认焦点
3. **回复质量检测**：验证回复是否完整（避免截断）

### 6.2 中期功能

1. **多设备支持**：一个房间可以有多个安卓 App 成员，分别控制不同设备
2. **语音输入**：通过 ADB 模拟语音输入（TTS → 麦克风）
3. **屏幕录制**：记录安卓 App 的交互过程，用于调试

### 6.3 长期愿景

1. **跨平台适配**：支持 iOS 设备（通过 Appium 或 XCUITest）
2. **智能路由**：根据 prompt 内容自动选择合适的 AI 应用
3. **对话历史同步**：将安卓 App 的对话历史同步到 PilotV 房间

---

## 七、依赖与要求

### 7.1 系统要求

- **ADB**：Android Debug Bridge（通常包含在 Android SDK 中）
- **安卓设备**：已启用 USB 调试或网络连接 ADB
- **Python 3.8+**：PilotV 运行环境

### 7.2 Python 依赖

无新增依赖（使用标准库）：
- `asyncio`: 异步 I/O
- `subprocess`: 执行 ADB 命令
- `xml.etree.ElementTree`: 解析 UI dump
- `dataclasses`: 配置数据类

---

## 八、总结

本次实现为 PilotV 引入了安卓 App 集成能力，通过 ADB 控制手机/平板上的 AI 应用作为语音房间成员。实现特点：

1. **非侵入性**：不依赖 App 官方 API，纯 ADB 标准通道
2. **向后兼容**：存储设计避免数据库迁移
3. **高容错性**：多层回退机制，异常不崩溃
4. **完整测试**：28 个新增测试 + 51 个现有测试全部通过
5. **易于扩展**：预定义配置 + 自定义包名支持

该功能使 PilotV 能够无缝集成主流 AI 应用，为用户提供更丰富的语音聊天体验。
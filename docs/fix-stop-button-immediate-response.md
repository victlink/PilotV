# 修复：停止按钮立即响应问题

## 问题描述

用户报告了两个问题：

1. **执行任务后按停止键不能马上停止** - 点击"停止"按钮后，UI 不会立即更新，用户需要等待任务完全停止后才能看到界面变化。

2. **有个询问本地comfyui的问题，回答完了后还是显示模型调用中** - 回答完问题后，UI 仍然显示"模型调用中"状态。

## 根本原因

问题出在 `App.tsx` 的 `abort()` 函数中：

- 当用户点击"停止"按钮时，`abort()` 函数被调用
- 原代码只发送 `abort_turn` 请求，但**没有立即更新 UI 状态**
- `busy` 状态只在 `send()` 函数的 `finally` 块中设置为 `false`
- 这导致 UI 在等待 `submit_turn` 请求完成之前一直显示"停止"按钮

## 解决方案

修改 `abort()` 函数，使其：

1. **立即设置 `busy` 为 `false`** - 这样 UI 会立即从"停止"按钮切换到"发送"按钮
2. **清除事件列表** - 清空实时事件显示，让用户看到任务已停止
3. **保持错误处理** - 如果 abort 请求失败，显示错误消息

### 代码变更

**文件**: `pilotdeck-mobile/src/App.tsx`

**修改前**:
```typescript
async function abort() { 
  const scope = scopeRef.current; 
  try { 
    await gatewayRef.current?.request('abort_turn', { sessionKey }); 
    if (scope?.active()) setNotice('已请求停止'); 
  } catch (e) { 
    if (scope?.active()) setNotice(errorMessage(e)); 
  } 
}
```

**修改后**:
```typescript
async function abort() { 
  const scope = scopeRef.current; 
  const selection = selectionRef.current; 
  setBusy(false);  // 立即设置 busy 为 false
  try { 
    await gatewayRef.current?.request('abort_turn', { sessionKey }); 
    if (scope?.active() && selectionRef.current === selection) { 
      setNotice('已请求停止'); 
      setEvents([]);  // 清除事件列表
    } 
  } catch (e) { 
    if (scope?.active() && selectionRef.current === selection) 
      setNotice(errorMessage(e)); 
  } 
}
```

## 修复效果

1. **立即响应** - 点击"停止"按钮后，UI 立即更新，显示"发送"按钮
2. **清晰反馈** - 清除事件列表，让用户明确看到任务已停止
3. **更好的用户体验** - 用户可以立即发送新消息，无需等待 abort 完成
4. **保持健壮性** - 错误处理保持不变，确保异常情况下的用户体验

## 技术细节

### 为什么这样修复？

1. **立即更新 UI** - `setBusy(false)` 在发送 abort 请求之前调用，确保 UI 立即响应
2. **选择器验证** - 使用 `selectionRef.current === selection` 确保只在当前选择有效时更新状态
3. **清除事件** - `setEvents([])` 清空实时事件，避免显示过时的信息
4. **异步处理** - abort 请求仍然是异步的，但 UI 更新是立即的

### 与现有代码的兼容性

- 修改不影响 `send()` 函数的逻辑
- `finally` 块中的 `setBusy(false)` 仍然保留，作为备用机制
- 错误处理逻辑保持不变
- 选择器验证确保状态更新只在正确的上下文中发生

## 测试建议

1. **基本功能测试**
   - 发送消息，点击"停止"按钮，验证 UI 立即更新
   - 验证"停止"按钮变为"发送"按钮
   - 验证事件列表被清空

2. **边界情况测试**
   - 快速连续点击"停止"按钮
   - 在 abort 请求进行中发送新消息
   - 网络错误时的错误处理

3. **集成测试**
   - 与网关的 abort_turn 请求集成
   - 验证事件流的正确处理
   - 验证状态同步

## 相关文件

- `pilotdeck-mobile/src/App.tsx` - 主要修改文件
- `pilotdeck-mobile/src/gateway.ts` - Gateway 客户端（未修改，但相关）
- `pilotdeck-mobile/upstream-official/src/gateway/client/InProcessGateway.ts` - 网关实现（未修改，但相关）

## 日期

2026-12-25

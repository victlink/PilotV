# 服务重启完成

**时间**: 2026-12-15 17:23  
**状态**: ✅ 成功

## 服务状态

所有服务已成功重启并运行：

| 服务 | 端口 | 状态 | 地址 |
|------|------|------|------|
| 成果台 | 8799 | ✅ 运行中 | http://127.0.0.1:8799/healthz |
| Agent 网关 | 18789 | ✅ 运行中 | ws://127.0.0.1:18789/ws |
| Web/API | 3001 | ✅ 运行中 | http://127.0.0.1:3001/api/config |
| 前端网关 | 5186 | ✅ 运行中 | https://marc-pc.tail2b98e5.ts.net:5186/ |
| MCP 侧车 | 8801 | ✅ 运行中 | http://127.0.0.1:8801/api/artifacts-mcp |

## 测试结果

安卓 App TTS 合成测试已通过：

- ✅ 安卓 App 成员：PASS
- ✅ 普通模型成员：PASS  
- ✅ 话筒成员：PASS

## 新功能已生效

### 1. 安卓 App 成员 TTS 合成支持

- Gemini 等安卓 App 成员的回复现在会触发 TTS 合成
- 语音房间中可以听到安卓 App 成员的发言

### 2. 输入即发送 + 清除对话历史按钮

- 输入文字后消息自动发送（延迟 800ms）
- 按 Enter 键立即发送
- 按 Shift+Enter 换行
- 点击 🗑 按钮清除对话历史

## 使用方法

### 访问前端

打开浏览器访问：
```
https://marc-pc.tail2b98e5.ts.net:5186/
```

### 测试新功能

1. **测试输入即发送**:
   - 打开房间
   - 在输入框中输入文字
   - 等待 800ms 后消息自动发送
   - 或按 Enter 键立即发送

2. **测试清除历史**:
   - 点击输入框右侧的 🗑 按钮
   - 在确认对话框中点击"确定"
   - 对话历史被清除

3. **测试安卓 App TTS**:
   - 创建 rollcall 房间
   - 添加安卓 App 成员（Gemini）
   - 主持人发送消息并 @ Gemini
   - 检查是否有语音播放

## 停止服务

如需停止服务，运行：

```powershell
.\start-windows.ps1 -Stop
```

## 查看服务状态

查看服务状态，运行：

```powershell
.\start-windows.ps1 -Status
```

## 相关文件

- `start-windows.ps1`: Windows 启动脚本
- `docs/COMPLETE_SUMMARY_20261215.md`: 完整功能总结
- `docs/test-checklist-auto-send.md`: 测试清单

## 注意事项

1. Agent 网关（18789）由 detached supervisor 守护，停止后会自动重启
2. 要彻底停止需先结束 supervisor 或停用 gateway-keeper 插件
3. 服务重启后，所有修改已生效

---

**服务重启完成，所有新功能已生效！** 🎉
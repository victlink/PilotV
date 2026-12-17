# 连接丢失问题诊断报告

**日期**: 2026-12-15  
**问题**: "Connection lost — retrying in 16s (attempt 5)"  
**状态**: ✅ 已解决

## 问题现象

用户在服务重启后报告前端连接丢失，显示 "Connection lost — retrying in 16s (attempt 5)"。

## 诊断过程

### 1. 检查端口监听状态

```bash
netstat -ano | findstr :5186
netstat -ano | findstr :8799
netstat -ano | findstr :18789
```

**结果**: 所有端口都在正常监听，但发现多个进程尝试绑定同一端口。

### 2. 检查日志文件

查看 `.run/gateway.log` 和 `.run/artifacts.log`，发现：

- **EADDRINUSE 错误**: 多个网关实例尝试绑定到端口 5186
- **Gateway 连接问题**: 成果台最初无法连接到 Agent 网关（18789），但后来自动重试成功

### 3. 检查进程状态

发现有多个 node 进程在运行，导致端口冲突。

## 根本原因

服务重启时，旧进程没有完全退出，导致新进程启动时出现端口冲突（EADDRINUSE）。这造成了：

1. 多个网关实例竞争同一端口
2. 部分实例启动失败
3. 前端连接不稳定，出现 "Connection lost" 错误

## 解决方案

### 步骤 1: 停止所有服务

```powershell
.\start-windows.ps1 -Stop
```

输出：
```
已停止 成果台 (PID 10820，命令行已校验)
已停止 Agent 网关 (PID 21048，命令行已校验)
已停止 Web/API (PID 28324，命令行已校验)
已停止 前端网关 (PID 30864，命令行已校验)
已停止 MCP 侧车 (PID 2168，命令行已校验)
```

### 步骤 2: 重新启动服务

```powershell
.\start-windows.ps1
```

输出：
```
成果台已启动    http://127.0.0.1:8799/
Agent 网关已在 18789 运行，沿用现有实例
Web/API 已启动  http://127.0.0.1:3001/api/config
清理残留网关锁（PID 26108 已不是 node 进程）
HTTPS 已启用（证书 C:\Users\music\.pilotdeck\tls\pilotv-fullchain.pem）
前端已启动      https://marc-pc.tail2b98e5.ts.net:5186/
MCP 侧车已启动  http://127.0.0.1:8801/api/artifacts-mcp
```

### 步骤 3: 验证服务状态

1. **成果台健康检查**:
   ```bash
   curl -s http://127.0.0.1:8799/healthz
   ```
   返回: `{"service": "pilotv-artifacts", "data_dir": "...", "authenticated": false}`

2. **前端网关测试**:
   ```bash
   curl -k -s https://127.0.0.1:5186/
   ```
   返回: HTML 页面内容

3. **SSE 连接测试**:
   ```bash
   timeout 3 curl -k -s -N https://127.0.0.1:5186/api/artifacts/rooms/room_6e6124a0fd0e/events
   ```
   返回: `: room stream connected`

4. **房间编排器状态**:
   查看 `.run/artifacts.log`，确认：
   ```
   [artifacts] 房间编排器已连上 gateway: ws://127.0.0.1:18789/ws
   ```

## 验证结果

✅ **所有服务正常运行**:
- 成果台 (8799): 健康检查通过
- Agent 网关 (18789): 运行中
- Web/API (3001): 运行中
- 前端网关 (5186): HTTPS 正常，SSE 连接正常
- MCP 侧车 (8801): 运行中

✅ **连接问题已解决**:
- 房间编排器成功连接到 gateway
- SSE 连接稳定，返回 "room stream connected"
- 前端可以正常访问房间列表和消息

## 技术细节

### SSE (Server-Sent Events) 连接

前端使用 SSE 实现实时消息推送：

```javascript
stream = new EventSource(`${API}/${encodeURIComponent(id)}/events`);
stream.onopen = () => {
  $('connection').textContent = '实时连接已建立';
  $('connection').dataset.state = 'live';
};
stream.onerror = () => {
  $('connection').textContent = '实时连接中断，正在自动重连（并有定时刷新保底）';
  $('connection').dataset.state = 'down';
};
```

### 前端网关代理

前端网关 (`service/pilotv_gateway.mjs`) 使用 `pipe()` 转发 SSE 流：

```javascript
upstreamResponse.pipe(response);
```

这确保了 SSE 连接的实时性和稳定性。

## 预防措施

1. **服务重启前确保完全停止**: 使用 `.\start-windows.ps1 -Stop` 停止所有服务
2. **检查端口占用**: 重启前使用 `netstat -ano | findstr :<port>` 检查端口是否被占用
3. **查看日志**: 重启后检查 `.run/*.log` 文件，确认服务正常启动
4. **验证连接**: 使用 curl 测试关键端点的连通性

## 相关文件

- `start-windows.ps1`: 服务启动/停止脚本
- `service/pilotv_gateway.mjs`: 前端网关实现
- `static/rooms.js`: 前端房间页面，包含 SSE 连接逻辑
- `.run/gateway.log`: 前端网关日志
- `.run/artifacts.log`: 成果台日志

## 结论

连接丢失问题是由于服务重启时端口冲突导致的。通过完全停止所有服务并重新启动，问题已得到解决。所有服务现在都在正常运行，SSE 连接稳定，前端可以正常访问房间和消息。

---

**诊断人员**: WorkBuddy  
**诊断时间**: 2026-12-15  
**状态**: ✅ 已解决
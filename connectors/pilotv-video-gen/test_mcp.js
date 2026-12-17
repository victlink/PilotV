#!/usr/bin/env node
/**
 * 测试 MCP 服务器的基本功能
 */

import { spawn } from 'child_process';
import { join } from 'path';

const serverPath = join(process.cwd(), 'server', 'mcp-stdio.mjs');

// 启动 MCP 服务器
const server = spawn('node', [serverPath], {
  stdio: ['pipe', 'pipe', 'pipe']
});

let responseBuffer = '';

server.stdout.on('data', (data) => {
  responseBuffer += data.toString();

  // 尝试解析 JSON 响应
  const lines = responseBuffer.split('\n');
  for (const line of lines) {
    if (line.trim()) {
      try {
        const response = JSON.parse(line);
        console.log('收到响应:', JSON.stringify(response, null, 2));
      } catch (e) {
        // 不是完整的 JSON，继续等待
      }
    }
  }
});

server.stderr.on('data', (data) => {
  console.error('服务器日志:', data.toString());
});

// 发送测试请求
setTimeout(() => {
  console.log('\n=== 测试 1: 列出工具 ===');
  server.stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list'
  }) + '\n');
}, 1000);

setTimeout(() => {
  console.log('\n=== 测试 2: 调用 generate_tts ===');
  server.stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'generate_tts',
      arguments: {
        jobs: [
          {
            id: 'test_001',
            text: '这是一个测试语音',
            role: 'XIA'
          }
        ]
      }
    }
  }) + '\n');
}, 2000);

// 5秒后退出
setTimeout(() => {
  console.log('\n=== 测试完成，关闭服务器 ===');
  server.kill();
  process.exit(0);
}, 5000);
#!/usr/bin/env node
/**
 * 完整测试 MCP 服务器功能
 */

import { spawn } from 'child_process';
import { join } from 'path';

const serverPath = join(process.cwd(), 'server', 'mcp-stdio.mjs');

console.log('启动 MCP 服务器...\n');

const server = spawn('node', [serverPath], {
  stdio: ['pipe', 'pipe', 'pipe']
});

let responseBuffer = '';
let testCount = 0;

server.stdout.on('data', (data) => {
  responseBuffer += data.toString();

  // 尝试解析完整的 JSON 响应
  const lines = responseBuffer.split('\n');
  responseBuffer = '';

  for (const line of lines) {
    if (line.trim()) {
      try {
        const response = JSON.parse(line);
        testCount++;

        if (response.id === 1) {
          console.log('✓ 测试 1 通过: tools/list 返回了', response.result.tools.length, '个工具');
          console.log('  工具列表:', response.result.tools.map(t => t.name).join(', '));

          // 发送第二个测试
          console.log('\n发送测试 2: generate_tts...');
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
                    text: '这是一个测试语音，用于验证TTS生成功能',
                    role: 'XIA'
                  }
                ]
              }
            }
          }) + '\n');
        } else if (response.id === 2) {
          if (response.result && response.result.content) {
            console.log('✓ 测试 2 通过: generate_tts 执行成功');
            console.log('  响应内容:', response.result.content[0].text.substring(0, 200) + '...');
          } else if (response.error) {
            console.log('✗ 测试 2 失败:', response.error.message);
          }

          console.log('\n=== 所有测试完成 ===');
          server.kill();
          process.exit(0);
        }
      } catch (e) {
        // 不是完整的 JSON，继续等待
        responseBuffer += line + '\n';
      }
    }
  }
});

server.stderr.on('data', (data) => {
  const msg = data.toString();
  if (!msg.includes('running on stdio')) {
    console.error('服务器日志:', msg);
  }
});

// 发送第一个测试
setTimeout(() => {
  console.log('发送测试 1: tools/list...');
  server.stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list'
  }) + '\n');
}, 500);

// 30秒后超时退出
setTimeout(() => {
  console.log('\n⚠ 测试超时（30秒），关闭服务器');
  server.kill();
  process.exit(1);
}, 30000);
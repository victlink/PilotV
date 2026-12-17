#!/usr/bin/env node
/**
 * 测试 SSH 连接和基本命令执行
 */

import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

const LEO_MAC_HOST = '100.117.103.34';
const LEO_MAC_USER = 'leo';
const LEO_MAC_SSH_KEY = '~/.ssh/id_ed25519_leomac';

async function testSSH() {
  console.log('=== 测试 SSH 连接 ===\n');

  try {
    // 测试1: 基本连接
    console.log('测试 1: SSH 基本连接...');
    const { stdout: stdout1 } = await execAsync(
      `ssh -i ${LEO_MAC_SSH_KEY} ${LEO_MAC_USER}@${LEO_MAC_HOST} "echo SSH_OK"`,
      { timeout: 10000 }
    );
    console.log('✓ SSH 连接成功:', stdout1.trim());

    // 测试2: 检查TTS服务
    console.log('\n测试 2: 检查 TTS 服务...');
    const { stdout: stdout2 } = await execAsync(
      `ssh -i ${LEO_MAC_SSH_KEY} ${LEO_MAC_USER}@${LEO_MAC_HOST} "curl -s http://127.0.0.1:9901/health"`,
      { timeout: 10000 }
    );
    const health = JSON.parse(stdout2);
    console.log('✓ TTS 服务状态:', health.status, '- 模型:', health.model);

    // 测试3: 检查工作目录
    console.log('\n测试 3: 检查工作目录...');
    const { stdout: stdout3 } = await execAsync(
      `ssh -i ${LEO_MAC_SSH_KEY} ${LEO_MAC_USER}@${LEO_MAC_HOST} "ls -1 /Users/leo/WorkBuddy/2026-12-14-07-05-30/hardwater/ | wc -l"`,
      { timeout: 10000 }
    );
    console.log('✓ 工作目录文件数:', stdout3.trim());

    // 测试4: 检查模型文件
    console.log('\n测试 4: 检查 AI 模型...');
    const { stdout: stdout4 } = await execAsync(
      `ssh -i ${LEO_MAC_SSH_KEY} ${LEO_MAC_USER}@${LEO_MAC_HOST} "ls -d /Users/leo/ai-services/models/* 2>/dev/null | head -5"`,
      { timeout: 10000 }
    );
    console.log('✓ 可用模型:');
    stdout4.trim().split('\n').forEach(m => console.log('  -', m.split('/').pop()));

    console.log('\n=== 所有测试通过 ===');
    process.exit(0);

  } catch (error) {
    console.error('\n✗ 测试失败:', error.message);
    process.exit(1);
  }
}

testSSH();
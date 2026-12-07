// secrets 通道的回归 —— 不碰真 Bitwarden：用一个假 bw 脚本走完整条 MCP 链路。
//
// 真 bw 需要账号和主密码，测试里不可能有；但除了 bw 本身，剩下的每一段都是我们的代码：
//   MCP 帧 → 工具分发 → bw-client → 子进程 → 结果脱敏
// 所以把 bw 换成一个读 JSON 文件的小脚本，其余全走真代码。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildItem,
  redact,
  resolveBwCommand,
  resolvePilotHome,
  sessionFilePath,
  summarizeItem,
} from './bw-client.mjs';
import { mergeMcpConfig } from './secrets-command.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_BW = path.join(HERE, 'secrets-test-fake-bw.cjs');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeBw(dir) {
  const file = path.join(dir, 'fake-bw.cjs');
  fs.copyFileSync(FAKE_BW, file);
  return file;
}

/** 起一个 MCP server 子进程，按行发 JSON-RPC，收齐响应。 */
function runMcp({ env, messages, timeoutMs = 20_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(HERE, 'secrets-mcp.mjs')], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`MCP 超时。stderr:\n${stderr}`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', () => {
      clearTimeout(timer);
      const lines = stdout.split('\n').map((line) => line.trim()).filter(Boolean);
      try {
        resolve({ messages: lines.map((line) => JSON.parse(line)), stderr });
      } catch (error) {
        reject(new Error(`响应不是逐行 JSON：${error.message}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }
    });
    for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`);
    child.stdin.end();
  });
}

function fixtureEnv(dir) {
  const vault = path.join(dir, 'vault.json');
  fs.writeFileSync(vault, JSON.stringify({
    items: [{
      id: 'item-1',
      name: 'pilotv/cloudflare/api-token',
      type: 1,
      login: { username: 'ops@example.com', password: 'old-secret', uris: [{ uri: 'https://dash.cloudflare.com' }] },
      notes: '',
      fields: [{ name: 'zone', value: 'example.com', type: 0 }],
    }],
  }), 'utf8');
  return {
    BW_CLI_JS: writeFakeBw(dir),
    PILOTDECK_HOME: path.join(dir, 'home'),
    FAKE_VAULT: vault,
    BW_SESSION: 'test-session',
  };
}

const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } } };

/* ---------------------------------------------------------------- 单元 */

test('resolveBwCommand: 显式 BW_CLI_JS 优先，不存在则回退探测', () => {
  const dir = tmpDir('bwcmd-');
  const fake = writeFakeBw(dir);
  const chosen = resolveBwCommand({ env: { BW_CLI_JS: fake }, home: dir, execPath: '/node' });
  assert.equal(chosen.source, 'BW_CLI_JS');
  assert.deepEqual(chosen.prefix, [fake]);

  const missing = resolveBwCommand({ env: { BW_CLI_JS: path.join(dir, 'nope.js') }, home: dir, execPath: '/node' });
  assert.notEqual(missing.source, 'BW_CLI_JS');
});

test('会话与配置路径落在 pilotdeck home 下，而不是仓库里', () => {
  const home = resolvePilotHome({ PILOTDECK_HOME: '/tmp/pd' }, '/home/x');
  assert.equal(home, path.resolve('/tmp/pd'));
  assert.equal(sessionFilePath({ env: { PILOTDECK_HOME: '/tmp/pd' }, home: '/home/x' }), path.resolve('/tmp/pd/secrets/bw-session'));
});

test('summarizeItem 不带 password / notes / totp', () => {
  const summary = summarizeItem({
    id: 'i', name: 'n', notes: '秘密备注',
    login: { username: 'u', password: 'p', totp: 'seed', uris: [{ uri: 'https://a' }] },
    fields: [{ name: 'k', value: 'v' }],
  });
  const text = JSON.stringify(summary);
  assert.doesNotMatch(text, /秘密备注|"p"|seed/);
  assert.deepEqual(summary.fields, ['k']);
  assert.equal(summary.hasPassword, true);
});

test('buildItem: 更新既有条目不会丢别的字段', () => {
  const existing = {
    id: 'i', name: 'n', type: 1,
    login: { username: 'u', password: 'old', uris: [{ uri: 'https://a' }] },
    fields: [{ name: 'zone', value: 'z', type: 0 }],
  };
  const item = buildItem({ name: 'n', value: 'new', field: 'password' }, existing);
  assert.equal(item.login.password, 'new');
  assert.equal(item.login.username, 'u');
  assert.deepEqual(item.fields, [{ name: 'zone', value: 'z', type: 0 }]);
  assert.equal(existing.login.password, 'old', '不能原地改传进来的对象');
});

test('buildItem: custom 字段存在时更新，不存在时新增', () => {
  const item = buildItem({ name: 'n', value: 'v', field: 'custom:region' });
  assert.deepEqual(item.fields, [{ name: 'region', value: 'v', type: 0 }]);
  const updated = buildItem({ name: 'n', value: 'v2', field: 'custom:region' }, item);
  assert.equal(updated.fields.length, 1);
  assert.equal(updated.fields[0].value, 'v2');
});

test('redact 替换全部出现位置', () => {
  assert.equal(redact('a s3cr3t and s3cr3t', 's3cr3t'), 'a *** and ***');
  assert.equal(redact('nothing', ''), 'nothing');
});

test('mergeMcpConfig 保留别的 server，只覆盖 secrets', () => {
  const merged = mergeMcpConfig({ mcpServers: { artifacts: { url: 'http://127.0.0.1:8801/x' } } }, { command: 'node', args: ['s.mjs'] });
  assert.deepEqual(merged.mcpServers.artifacts, { url: 'http://127.0.0.1:8801/x' });
  assert.deepEqual(merged.mcpServers.secrets, { command: 'node', args: ['s.mjs'] });
});

/* ---------------------------------------------------------------- MCP 链路 */

test('MCP: initialize / tools/list 的响应是可解析的逐行 JSON', async () => {
  const dir = tmpDir('bwmcp-list-');
  const env = fixtureEnv(dir);
  const { messages } = await runMcp({
    env,
    messages: [
      initialize,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ],
  });
  const init = messages.find((m) => m.id === 1);
  assert.equal(init.result.serverInfo.name, 'pilotv-secrets');
  assert.equal(init.result.protocolVersion, '2024-11-05');
  const list = messages.find((m) => m.id === 2);
  const names = list.result.tools.map((t) => t.name);
  for (const name of ['secret_status', 'secret_list', 'secret_get', 'secret_set', 'secret_sync', 'secret_run']) {
    assert.ok(names.includes(name), `缺工具 ${name}`);
  }
  // 工具参数里不允许出现会话密钥 / 主密码这类字段。
  for (const tool of list.result.tools) {
    for (const key of Object.keys(tool.inputSchema.properties || {})) {
      assert.doesNotMatch(key, /session|password|master/i, `${tool.name}.${key} 会把凭据带进模型上下文`);
    }
  }
});

test('MCP: secret_list 不泄密，secret_get 能读回，secret_set 走 stdin 更新', async () => {
  const dir = tmpDir('bwmcp-crud-');
  const env = fixtureEnv(dir);
  const { messages } = await runMcp({
    env,
    messages: [
      initialize,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'secret_list', arguments: { query: 'cloudflare' } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'secret_get', arguments: { name: 'pilotv/cloudflare/api-token' } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'secret_set', arguments: { name: 'pilotv/cloudflare/api-token', value: 'new-secret' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'secret_get', arguments: { name: 'pilotv/cloudflare/api-token' } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'secret_set', arguments: { name: 'pilotv/feishu/bot', value: 'hook-secret', field: 'custom:webhook' } } },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'secret_get', arguments: { name: 'pilotv/feishu/bot', field: 'custom:webhook' } } },
    ],
  });
  const byId = (id) => messages.find((m) => m.id === id)?.result;

  const listText = byId(2).content[0].text;
  assert.doesNotMatch(listText, /old-secret/);
  assert.match(listText, /pilotv\/cloudflare\/api-token/);

  assert.equal(JSON.parse(byId(3).content[0].text).value, 'old-secret');
  assert.equal(JSON.parse(byId(4).content[0].text).action, 'updated');
  assert.match(byId(4).content[0].text, /"field": "password"/);
  assert.doesNotMatch(byId(4).content[0].text, /new-secret/, '写回执不能回显密文');
  assert.equal(JSON.parse(byId(5).content[0].text).value, 'new-secret');
  assert.equal(JSON.parse(byId(6).content[0].text).action, 'created');
  assert.equal(JSON.parse(byId(7).content[0].text).value, 'hook-secret');

  // 假的 bw 也收到的是 stdin，而不是 argv 里的 base64。
  const vault = JSON.parse(fs.readFileSync(env.FAKE_VAULT, 'utf8'));
  assert.equal(vault.items.find((i) => i.name === 'pilotv/cloudflare/api-token').login.password, 'new-secret');
  assert.equal(vault.items.find((i) => i.name === 'pilotv/feishu/bot').fields[0].name, 'webhook');
});

test('MCP: secret_run 注入环境变量且把密文从输出里抹掉', async () => {
  const dir = tmpDir('bwmcp-run-');
  const env = fixtureEnv(dir);
  const script = 'process.stdout.write(process.env.TOKEN); process.stderr.write("echo:" + process.env.TOKEN)';
  const { messages } = await runMcp({
    env,
    messages: [
      initialize,
      {
        jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
          name: 'secret_run',
          arguments: { name: 'pilotv/cloudflare/api-token', env: 'TOKEN', command: process.execPath, args: ['-e', script] },
        },
      },
    ],
  });
  const result = messages.find((m) => m.id === 2)?.result;
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.stdout, '***');
  assert.match(payload.stderr, /echo:\*\*\*/);
  assert.doesNotMatch(result.content[0].text, /old-secret/);
});

test('MCP: 锁定状态给的是「人该跑什么」，而不是原始 stderr', async () => {
  const dir = tmpDir('bwmcp-locked-');
  const env = { ...fixtureEnv(dir), FAKE_BW_STATUS: 'locked' };
  const { messages } = await runMcp({
    env,
    messages: [
      initialize,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'secret_list', arguments: {} } },
    ],
  });
  const result = messages.find((m) => m.id === 2)?.result;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /pilotv\.mjs secrets unlock/);
});

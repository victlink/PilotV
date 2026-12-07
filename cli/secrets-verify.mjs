#!/usr/bin/env node
// 验证「PilotV 真的会加载 secrets MCP」——不是验证 bw 有没有登录。
//
// 走的是真实代码路径：
//   ~/.pilotdeck/mcp.json → loadMcpServerConfig → parsePluginMcpServers
//   → patchProjectScopedMcpSpec → McpClient（stdio 真起子进程）→ listTools → callTool
//
// 登录/解锁是人的事：没登录时 secret_status 会返回 unauthenticated，
// 这仍然算通过——它证明链路通了，且失败信息是可读的。
//
// 跑法：node cli/secrets-verify.mjs [mcp.json 路径]

import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const UPSTREAM = process.env.PILOTDECK_SRC || path.join(REPO, 'pilotdeck-mobile', 'upstream-official');
const DIST = path.join(UPSTREAM, 'dist');

const MCP_PATH = process.argv[2] || path.join(os.homedir(), '.pilotdeck', 'mcp.json');

let pass = 0;
let fail = 0;
const check = (ok, label, detail) => {
  if (ok) { pass += 1; console.log(`  [PASS] ${label}${detail ? ` — ${detail}` : ''}`); }
  else { fail += 1; console.log(`  [FAIL] ${label}${detail ? ` — ${detail}` : ''}`); }
};

async function load(rel) {
  return import(pathToFileURL(path.join(DIST, 'src', rel)).href);
}

if (!fs.existsSync(path.join(DIST, 'src', 'mcp', 'client', 'McpClient.js'))) {
  console.error(`找不到已构建的 PilotV：${DIST}\n先在 pilotdeck-mobile/upstream-official 里跑一次构建（npm run build）。`);
  process.exit(1);
}

console.log(`\n[1] 配置`);
console.log(`      ${MCP_PATH}`);
if (!fs.existsSync(MCP_PATH)) {
  console.error('  [FAIL] mcp.json 不存在。先跑：node cli/pilotv.mjs secrets setup');
  process.exit(1);
}
const { loadMcpServerConfig } = await load('mcp/config/loadMcpServerConfig.js');
const { parsePluginMcpServers } = await load('mcp/runtime/parsePluginMcpServers.js');
const { patchProjectScopedMcpSpec } = await load('mcp/runtime/projectMcpSpec.js');
const loaded = loadMcpServerConfig(process.cwd(), path.dirname(MCP_PATH));
check(loaded.diagnostics.length === 0, '配置解析无诊断', JSON.stringify(loaded.diagnostics));
check(Boolean(loaded.servers.secrets), 'mcpServers.secrets 已注册', Object.keys(loaded.servers).join(', '));
if (!loaded.servers.secrets) process.exit(1);

console.log(`\n[2] 解析成 stdio spec`);
const parsed = parsePluginMcpServers({ secrets: loaded.servers.secrets });
check(parsed.servers.length === 1, '解析出 1 个 server');
check(parsed.servers[0]?.transport === 'stdio', '走 stdio', parsed.servers[0]?.transport);
const spec = patchProjectScopedMcpSpec(parsed.servers[0], process.cwd(), path.dirname(MCP_PATH));
check(fs.existsSync(spec.command) || spec.command === 'node', 'command 可执行', spec.command);
check(Array.isArray(spec.args) && fs.existsSync(spec.args[0]), 'args[0] 是真实文件', spec.args?.[0]);

console.log(`\n[3] 真握手 + 真调用`);
const { McpClient } = await load('mcp/client/McpClient.js');
const client = new McpClient(spec, { handshakeTimeoutMs: 15_000 });
try {
  await client.start();
  check(client.getStatus() === 'ready', '客户端 ready', client.getStatus());
  const tools = await client.listTools();
  const wires = tools.map((tool) => tool.wireName);
  check(wires.includes('mcp__secrets__secret_status'), '模型侧能看到 secret_status', wires.slice(0, 8).join(', '));
  check(wires.includes('mcp__secrets__secret_run'), '模型侧能看到 secret_run');

  const status = await client.callTool('secret_status', {});
  const payload = JSON.parse(status.content?.[0]?.text || '{}');
  check(status.isError !== true, 'secret_status 可调用');
  console.log(`      状态: ${payload.status}  server: ${payload.serverUrl || '(未配置)'}  会话: ${payload.sessionSource}`);
} finally {
  await client.close?.();
}

console.log(`\n${'='.repeat(56)}`);
console.log(fail === 0
  ? `结果：全部通过 ✓（${pass} 项）—— PilotV 启动会话时会加载这些工具`
  : `结果：${fail} 项失败（共 ${pass + fail} 项）`);
console.log('='.repeat(56));
process.exit(fail === 0 ? 0 : 1);

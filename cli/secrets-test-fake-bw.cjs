#!/usr/bin/env node
// 测试用的假 bw：只实现 pilotv secrets 用到的子命令，状态存一个 JSON 文件。
// 真 bw 需要账号/主密码，CI 里不可能有；这个替身让 MCP 链路（帧、工具、脱敏、stdin）
// 仍然跑真代码。
const fs = require('node:fs');

const args = process.argv.slice(2);
const vaultPath = process.env.FAKE_VAULT;
const status = process.env.FAKE_BW_STATUS || 'unlocked';

function load() {
  return JSON.parse(fs.readFileSync(vaultPath, 'utf8'));
}
function save(vault) {
  fs.writeFileSync(vaultPath, JSON.stringify(vault, null, 2));
}
function print(value) {
  process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));
}
function readStdin() {
  return fs.readFileSync(0, 'utf8');
}

const command = args[0];

if (command === 'status') {
  print({
    serverUrl: process.env.FAKE_BW_SERVER || 'https://vaultwarden.test',
    lastSync: new Date().toISOString(),
    userEmail: 'ops@example.com',
    status,
  });
  process.exit(0);
}

if (status !== 'unlocked') {
  process.stderr.write('Vault is locked.\n');
  process.exit(1);
}

if (command === 'list' && args[1] === 'items') {
  const searchIndex = args.indexOf('--search');
  const query = searchIndex >= 0 ? args[searchIndex + 1] : '';
  const items = load().items || [];
  const matched = query
    ? items.filter((item) => `${item.name} ${item.login?.username || ''} ${item.login?.uris?.map((u) => u.uri).join(' ') || ''}`
      .toLowerCase().includes(String(query).toLowerCase()))
    : items;
  print(matched);
  process.exit(0);
}

if (command === 'get' && args[1] === 'item') {
  const item = (load().items || []).find((entry) => entry.id === args[2]);
  if (!item) { process.stderr.write('Not found.\n'); process.exit(1); }
  print(item);
  process.exit(0);
}

if (command === 'get' && args[1] === 'totp') {
  const item = (load().items || []).find((entry) => entry.id === args[2]);
  if (!item) { process.stderr.write('Not found.\n'); process.exit(1); }
  print('123456');
  process.exit(0);
}

function decodeItem() {
  const encoded = readStdin().trim();
  if (!encoded) { process.stderr.write('Missing encoded json\n'); process.exit(1); }
  return JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
}

if (command === 'create' && args[1] === 'item') {
  const vault = load();
  const item = decodeItem();
  item.id = item.id || `item-${(vault.items || []).length + 1}-${Date.now()}`;
  vault.items = vault.items || [];
  vault.items.push(item);
  save(vault);
  print(item);
  process.exit(0);
}

if (command === 'edit' && args[1] === 'item') {
  const vault = load();
  const item = decodeItem();
  const index = (vault.items || []).findIndex((entry) => entry.id === args[2]);
  if (index < 0) { process.stderr.write('Not found.\n'); process.exit(1); }
  item.id = args[2];
  vault.items[index] = item;
  save(vault);
  print(item);
  process.exit(0);
}

if (command === 'delete' && args[1] === 'item') {
  const vault = load();
  vault.items = (vault.items || []).filter((entry) => entry.id !== args[2]);
  save(vault);
  process.exit(0);
}

if (command === 'sync') {
  print({ ok: true });
  process.exit(0);
}

if (command === 'config' && args[1] === 'server') {
  print('Saved setting `config`.');
  process.exit(0);
}

process.stderr.write(`fake bw: unsupported command ${args.join(' ')}\n`);
process.exit(1);

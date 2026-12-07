// pilotv secrets —— 人在终端里管 Bitwarden（bw）的那一侧。
//
// 分工：
//   * 人：login / unlock / lock（主密码只在 bw 自己的交互提示里出现）
//   * agent：secret_* MCP 工具（见 cli/secrets-mcp.mjs）
//   * 两边共用 cli/bw-client.mjs，不存在两套「什么是已解锁」的判断。
//
// `setup` 只写两个东西：~/.pilotdeck/mcp.json 里一条 stdio server 配置，
// 以及 ~/.pilotdeck/skills/secrets/SKILL.md（agent 的使用规范）。
// 它不碰主密码、不写会话密钥——那要人跑 unlock。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import {
  clearSession,
  explainBwFailure,
  getSecret,
  getStatus,
  listItems,
  putSecret,
  resolvePilotHome,
  runBw,
  sessionFilePath,
  syncIfStale,
  writeSession,
  findItem,
  readSession,
} from './bw-client.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const SKILL_SOURCE = path.join(HERE, 'secrets-skill', 'SKILL.md');

const USAGE = `pilotv secrets —— 用 Bitwarden CLI 存取敏感信息

  人在终端做的：
    pilotv secrets login [--server URL] [--email EMAIL]   登录（会提示主密码）
    pilotv secrets unlock                                  解锁并把会话存到 ~/.pilotdeck/secrets/bw-session
    pilotv secrets lock                                    锁定并删掉本地会话文件
    pilotv secrets status [--json]                         看装没装 / 登没登 / 锁没锁 / 连哪台服务器

  读写：
    pilotv secrets list [查询词] [--json]                  只列名字/用户名/URI/字段名，不列密文
    pilotv secrets get <名字> [--field password] [--json]  打印一个值
    pilotv secrets set <名字> --stdin [--field ...]        从 stdin 读值（避免进 shell 历史）
    pilotv secrets set <名字> --value 值 [--field ...]     直接给值（会留在历史里，脚本用）
    pilotv secrets delete <名字>
    pilotv secrets sync

  接入 PilotV：
    pilotv secrets setup [--server URL]                    写 ~/.pilotdeck/mcp.json + 全局技能，并打印下一步

字段：password（默认）/ username / notes / totp / uri / custom:<字段名>
`;

function boolish(value) {
  return value === true || value === 'true' || value === '1';
}

/** 没解锁就不要把 bw 的原始报错丢给用户：告诉他下一步该跑哪条。 */
function unlockedHint(info) {
  if (!info.ok) return info.error;
  if (info.status === 'unlocked') return null;
  if (info.status === 'locked') return '保险库已锁定：先跑 `pilotv secrets unlock`。';
  if (info.status === 'unauthenticated') return '还没登录：先跑 `pilotv secrets login --server <Vaultwarden 地址>`。';
  return `bw 状态是 ${info.status}，先跑 pilotv secrets status 看详情。`;
}

async function readAllStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

/* ------------------------------------------------------------------ 子命令 */

async function cmdStatus(options) {
  const info = await getStatus({ env: process.env });
  const session = readSession({ env: process.env });
  const payload = {
    ...info,
    bwSessionFile: sessionFilePath(),
    bwSessionPresent: Boolean(session.value),
    bwSessionSource: session.source,
    hint: info.status === 'unlocked' ? null
      : info.status === 'locked' ? '跑 `pilotv secrets unlock`（会提示主密码）'
        : info.status === 'unauthenticated' ? '跑 `pilotv secrets login --server <Vaultwarden 地址>`'
          : null,
  };
  if (options.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return payload.ok ? 0 : 1;
  }
  const lines = [
    `bw:        ${info.ok ? info.status : `不可用（${info.error}）`}`,
    `server:    ${info.serverUrl || '(未配置)'}`,
    `账号:      ${info.userEmail || '(未登录)'}`,
    `上次同步:  ${info.lastSync || '(从未)'}`,
    `会话来源:  ${session.source === 'env' ? 'BW_SESSION 环境变量' : session.source === 'file' ? sessionFilePath() : '(无)'}`,
  ];
  if (payload.hint) lines.push(`下一步:    ${payload.hint}`);
  process.stdout.write(`${lines.join('\n')}\n`);
  return payload.ok ? 0 : 1;
}

async function cmdLogin(options) {
  const server = options.server;
  if (server && server !== true) {
    const configured = await runBw(['config', 'server', String(server)]);
    if (configured.code !== 0) {
      process.stderr.write(`${explainBwFailure(configured)}\n`);
      return 1;
    }
    process.stdout.write(`server 已设为 ${server}\n`);
  }
  const args = ['login'];
  if (options.email && options.email !== true) args.push(String(options.email));
  const result = await runBw(args, { inherit: true });
  if (result.code !== 0) return 1;
  process.stdout.write('\n登录成功。现在跑 `pilotv secrets unlock` 解锁并保存会话。\n');
  return 0;
}

async function cmdUnlock(options) {
  const result = await runBw(['unlock', '--raw'], { captureStdoutWithTty: true });
  const session = result.stdout.trim();
  if (result.code !== 0 || !session) {
    process.stderr.write(`${result.stderr || '解锁失败：bw unlock 没有返回会话密钥'}\n`);
    if (result.stderr) process.stderr.write(`${explainBwFailure({ ...result, stderr: result.stderr })}\n`);
    return 1;
  }
  const file = writeSession(session);
  process.stdout.write(`已解锁，会话写入 ${file}（仅当前用户可读）。\n`);
  process.stdout.write('注意：会话会过期。过期后重新跑 `pilotv secrets unlock`。\n');
  return 0;
}

async function cmdLock() {
  const result = await runBw(['lock'], { inherit: true });
  clearSession();
  process.stdout.write('已锁定，并删除本地会话文件。\n');
  return result.code === 0 ? 0 : 1;
}

async function cmdSync() {
  const info = await getStatus();
  const blocked = unlockedHint(info);
  if (blocked) { process.stderr.write(`${blocked}\n`); return 1; }
  const result = await runBw(['sync']);
  if (result.code !== 0) { process.stderr.write(`${explainBwFailure(result)}\n`); return 1; }
  process.stdout.write('已同步。\n');
  return 0;
}

async function cmdList(options) {
  const query = options._[1] && options._[1] !== true ? String(options._[1]) : options.query;
  const info = await getStatus();
  const blocked = unlockedHint(info);
  if (blocked) { process.stderr.write(`${blocked}\n`); return 1; }
  await syncIfStale(info);
  const listed = await listItems(typeof query === 'string' ? query : undefined);
  if (!listed.ok) { process.stderr.write(`${listed.error}\n`); return 1; }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(listed.items, null, 2)}\n`);
    return 0;
  }
  if (listed.items.length === 0) {
    process.stdout.write('没有匹配的条目。\n');
    return 0;
  }
  for (const item of listed.items) {
    const extra = [item.username, item.uris[0], item.fields.length ? `fields:${item.fields.join(',')}` : '']
      .filter(Boolean).join('  ');
    process.stdout.write(`${item.name}${extra ? `  —  ${extra}` : ''}\n`);
  }
  return 0;
}

async function cmdGet(options) {
  const name = options._[1];
  if (!name || name === true) { process.stderr.write('用法：pilotv secrets get <名字> [--field password]\n'); return 2; }
  const info = await getStatus();
  const blocked = unlockedHint(info);
  if (blocked) { process.stderr.write(`${blocked}\n`); return 1; }
  await syncIfStale(info);
  const got = await getSecret(String(name), typeof options.field === 'string' ? options.field : 'password');
  if (!got.ok) { process.stderr.write(`${got.error}\n`); return 1; }
  if (options.json) process.stdout.write(`${JSON.stringify({ name: got.name, field: got.field, value: got.value }, null, 2)}\n`);
  else process.stdout.write(`${got.value}\n`);
  return 0;
}

async function cmdSet(options) {
  const name = options._[1];
  if (!name || name === true) { process.stderr.write('用法：pilotv secrets set <名字> --stdin|--value 值 [--field ...]\n'); return 2; }
  let value = options.value;
  if (boolish(options.stdin) || value === undefined) {
    if (process.stdin.isTTY) {
      process.stderr.write('从 stdin 读值：请粘贴后按 Ctrl+Z 回车（Windows）或 Ctrl+D（其它）。\n');
    }
    value = await readAllStdin();
  }
  if (value === undefined || value === null || value === '') {
    process.stderr.write('没有拿到值。用 --stdin 管道输入，或 --value 直接给。\n');
    return 2;
  }
  const info = await getStatus();
  const blocked = unlockedHint(info);
  if (blocked) { process.stderr.write(`${blocked}\n`); return 1; }
  const result = await putSecret({
    name: String(name),
    value: String(value),
    field: typeof options.field === 'string' ? options.field : 'password',
    username: typeof options.username === 'string' ? options.username : undefined,
    url: typeof options.url === 'string' ? options.url : undefined,
    notes: typeof options.notes === 'string' ? options.notes : undefined,
  });
  if (!result.ok) { process.stderr.write(`${result.error}\n`); return 1; }
  process.stdout.write(`${result.action === 'updated' ? '已更新' : '已新建'} “${result.name}” 的 ${result.field}。\n`);
  return 0;
}

async function cmdDelete(options) {
  const name = options._[1];
  if (!name || name === true) { process.stderr.write('用法：pilotv secrets delete <名字>\n'); return 2; }
  const info = await getStatus();
  const blocked = unlockedHint(info);
  if (blocked) { process.stderr.write(`${blocked}\n`); return 1; }
  const found = await findItem(String(name));
  if (!found.ok) { process.stderr.write(`${found.error}\n`); return 1; }
  const result = await runBw(['delete', 'item', found.item.id]);
  if (result.code !== 0) { process.stderr.write(`${explainBwFailure(result)}\n`); return 1; }
  process.stdout.write(`已删除 “${found.item.name}”（${found.item.id}）。\n`);
  return 0;
}

/* ------------------------------------------------------------------ 接入 */

function mcpServerEntry() {
  return {
    command: process.execPath,
    args: [path.join(HERE, 'secrets-mcp.mjs')],
    env: { PILOTDECK_HOME: resolvePilotHome() },
  };
}

export function mergeMcpConfig(existing, entry = mcpServerEntry()) {
  const config = existing && typeof existing === 'object' ? structuredClone(existing) : {};
  config.mcpServers = config.mcpServers && typeof config.mcpServers === 'object' ? config.mcpServers : {};
  config.mcpServers.secrets = entry;
  return config;
}

async function cmdSetup(options) {
  const pilotHome = resolvePilotHome();
  const server = typeof options.server === 'string' ? options.server : null;

  if (server) {
    const configured = await runBw(['config', 'server', server]);
    if (configured.code !== 0) { process.stderr.write(`${explainBwFailure(configured)}\n`); return 1; }
    process.stdout.write(`server 已设为 ${server}\n`);
  }

  // 1. 全局 MCP 配置（默认对所有项目生效）。
  const mcpPath = path.join(pilotHome, 'mcp.json');
  let existing = null;
  try { existing = JSON.parse(fs.readFileSync(mcpPath, 'utf8')); } catch { existing = null; }
  const merged = mergeMcpConfig(existing);
  fs.mkdirSync(path.dirname(mcpPath), { recursive: true });
  fs.writeFileSync(mcpPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  process.stdout.write(`MCP:   ${mcpPath} → mcpServers.secrets\n`);

  // 2. 全局技能：agent 的「默认用什么工具记录/读取敏感信息」就写在这里。
  const skillDir = path.join(pilotHome, 'skills', 'secrets');
  fs.mkdirSync(skillDir, { recursive: true });
  if (fs.existsSync(SKILL_SOURCE)) {
    fs.copyFileSync(SKILL_SOURCE, path.join(skillDir, 'SKILL.md'));
    process.stdout.write(`技能:  ${path.join(skillDir, 'SKILL.md')}\n`);
  } else {
    process.stderr.write(`警告：找不到技能源 ${SKILL_SOURCE}，只写了 MCP 配置。\n`);
  }

  // 3. 现在到底缺什么，一次说清。
  const info = await getStatus();
  process.stdout.write('\n当前状态：\n');
  process.stdout.write(`  bw:     ${info.ok ? info.status : `不可用（${info.error}）`}\n`);
  process.stdout.write(`  server: ${info.serverUrl || '(未配置)'}\n`);
  process.stdout.write(`  账号:   ${info.userEmail || '(未登录)'}\n`);
  if (!info.ok || info.status === 'unauthenticated') {
    process.stdout.write('\n下一步（人在终端跑）：\n');
    process.stdout.write(`  node ${path.join(REPO_ROOT, 'cli', 'pilotv.mjs')} secrets login${server ? '' : ' --server <你的 Vaultwarden 地址>'}\n`);
    process.stdout.write(`  node ${path.join(REPO_ROOT, 'cli', 'pilotv.mjs')} secrets unlock\n`);
  } else if (info.status === 'locked') {
    process.stdout.write('\n下一步：pilotv secrets unlock\n');
  } else {
    process.stdout.write('\n已解锁，PilotV 里新开的会话即可用 secret_* 工具。\n');
  }
  process.stdout.write('\n进程说明：MCP 配置在会话启动时读取；已经开着的会话要新开一个才会加载。\n');
  return 0;
}

/* ------------------------------------------------------------------ 入口 */

export async function runSecrets(options = {}) {
  const sub = options._[0];
  if (!sub || sub === true) { process.stdout.write(USAGE); return 2; }
  switch (sub) {
    case 'status': return cmdStatus(options);
    case 'login': return cmdLogin(options);
    case 'unlock': return cmdUnlock(options);
    case 'lock': return cmdLock();
    case 'sync': return cmdSync();
    case 'list': return cmdList(options);
    case 'get': return cmdGet(options);
    case 'set': return cmdSet(options);
    case 'delete':
    case 'remove': return cmdDelete(options);
    case 'setup': return cmdSetup(options);
    default:
      process.stderr.write(`pilotv secrets: 不认识的操作 "${sub}"\n\n${USAGE}`);
      return 2;
  }
}

export { USAGE as SECRETS_USAGE, mcpServerEntry, SKILL_SOURCE };

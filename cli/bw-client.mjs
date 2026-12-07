// Bitwarden CLI（bw）的薄封装 —— PilotV 的「敏感信息记录 / 读取」默认通道。
//
// 为什么不让 agent 直接 `bw ...`：
//   1. 会话密钥（BW_SESSION）一旦作为命令行参数出现，`ps` / 任务管理器就能看到；
//      这里统一走环境变量传给子进程。
//   2. 写条目要把 base64 JSON 塞进 `bw create/edit item`。官方支持从 stdin 读，
//      这里只用 stdin，不把含明文的 base64 放进 argv。
//   3. bw 的错误分很多种（没登录 / 已锁定 / 会话过期 / 连不上服务器），
//      原样抛给模型只会得到一句 "Vault is locked."，所以统一翻译成「人下一步该做什么」。
//
// 会话存哪：默认 `<pilotdeck home>/secrets/bw-session`（Windows 下顺带收紧 ACL）。
// 也可以用环境变量 BW_SESSION 覆盖（适合临时、一次性的自动化）。
//
// 这个模块零依赖：bw 自己就是 Node 程序，直接拿 `process.execPath` 跑它的 build/bw.js，
// 不依赖 PATH 里有没有 `bw` / `node`——PilotV 的服务进程环境变量经常被裁剪过。

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* ------------------------------------------------------------------ 路径 */

export function resolvePilotHome(env = process.env, home = os.homedir()) {
  const explicit = (env.PILOTDECK_HOME || '').trim();
  return explicit ? path.resolve(explicit) : path.join(home, '.pilotdeck');
}

export function sessionFilePath({ env = process.env, home = os.homedir() } = {}) {
  return path.join(resolvePilotHome(env, home), 'secrets', 'bw-session');
}

/**
 * bw 的启动方式：优先「当前 node + 已安装的 build/bw.js」，其次才是 PATH 里的 bw。
 * 返回 { command, prefix }，调用方拼成 command [...prefix, ...args]。
 */
export function resolveBwCommand({ env = process.env, home = os.homedir(), execPath = process.execPath } = {}) {
  const explicitJs = (env.BW_CLI_JS || '').trim();
  if (explicitJs && fs.existsSync(explicitJs)) return { command: execPath, prefix: [explicitJs], source: 'BW_CLI_JS' };

  const explicitBin = (env.BW_BIN || '').trim();
  if (explicitBin) return { command: explicitBin, prefix: [], source: 'BW_BIN' };

  const candidates = [
    path.join(home, '.pilotv-tools', 'node_modules', '@bitwarden', 'cli', 'build', 'bw.js'),
    path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'npm', 'node_modules', '@bitwarden', 'cli', 'build', 'bw.js'),
    '/usr/local/lib/node_modules/@bitwarden/cli/build/bw.js',
    '/usr/lib/node_modules/@bitwarden/cli/build/bw.js',
    path.join(home, '.npm-global', 'lib', 'node_modules', '@bitwarden', 'cli', 'build', 'bw.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return { command: execPath, prefix: [candidate], source: candidate };
  }
  // 最后退回 PATH。找不到时 execFile 会给出 ENOENT，runBw 会翻译成人话。
  return { command: 'bw', prefix: [], source: 'PATH' };
}

/* ------------------------------------------------------------------ 会话 */

export function readSession(options = {}) {
  if ((options.env || process.env).BW_SESSION) {
    return { value: options.env?.BW_SESSION ?? process.env.BW_SESSION, source: 'env' };
  }
  const file = sessionFilePath(options);
  try {
    const value = fs.readFileSync(file, 'utf8').trim();
    if (!value) return { value: null, source: 'none', file };
    return { value, source: 'file', file };
  } catch {
    return { value: null, source: 'none', file };
  }
}

/** 写会话文件。Windows 用 icacls 去掉继承、只留当前用户；其它平台 chmod 600。 */
export function writeSession(value, options = {}) {
  const file = sessionFilePath(options);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${String(value).trim()}\n`, { encoding: 'utf8', mode: 0o600 });
  if (process.platform === 'win32') {
    try {
      execFile('icacls', [file, '/inheritance:r', '/grant:r', `${os.userInfo().username}:F`], { windowsHide: true }, () => {});
    } catch {
      // ACL 收紧失败不该让解锁失败：文件仍在用户目录下，且 bw 会话本身会过期。
    }
  }
  return file;
}

export function clearSession(options = {}) {
  const file = sessionFilePath(options);
  try { fs.unlinkSync(file); return true; } catch { return false; }
}

/* ------------------------------------------------------------------ 调用 */

/**
 * 跑一次 bw。
 *   args      bw 参数（不含程序本身）
 *   input     从 stdin 喂给 bw 的内容（create/edit item 用）
 *   session   BW_SESSION；不传则从环境 / 会话文件解析
 *   inherit   true 时把 stdio 交给当前终端（login/unlock 这类要交互的命令）
 * 返回 { code, stdout, stderr }。非零退出不抛，让调用方决定怎么翻译。
 */
export function runBw(args, options = {}) {
  const { env = process.env, home = os.homedir(), execPath = process.execPath } = options;
  const { command, prefix } = options.command ? { command: options.command, prefix: options.prefix || [] } : resolveBwCommand({ env, home, execPath });
  const session = options.session !== undefined ? options.session : readSession({ env, home }).value;
  const childEnv = {
    ...env,
    NO_COLOR: '1',
  };
  // 不再覆盖 BITWARDENCLI_APPDATA_DIR：bw 自己在终端里跑和通过 PilotV 跑必须看到
  // 同一份配置（server / 账号 / 缓存），否则会出现「我明明登录了，它说没登录」。
  if (session) childEnv.BW_SESSION = session;
  else delete childEnv.BW_SESSION;

  if (options.inherit) {
    return new Promise((resolve) => {
      const child = spawn(command, [...prefix, ...args], { env: childEnv, stdio: 'inherit', windowsHide: true });
      child.on('error', (error) => resolve({ code: -1, stdout: '', stderr: String(error.message || error), spawnError: error }));
      child.on('exit', (code) => resolve({ code: code ?? -1, stdout: '', stderr: '' }));
    });
  }

  // unlock 这类命令：stdin/stderr 必须留给终端（主密码提示），但 stdout 要抓回来
  // 当会话密钥。bw 把提示写 stderr，所以这样不会把提示混进密钥。
  if (options.captureStdoutWithTty) {
    return new Promise((resolve) => {
      const child = spawn(command, [...prefix, ...args], {
        env: childEnv,
        stdio: ['inherit', 'pipe', 'inherit'],
        windowsHide: true,
      });
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.on('error', (error) => resolve({ code: -1, stdout, stderr: String(error.message || error), spawnError: error }));
      child.on('exit', (code) => resolve({ code: code ?? -1, stdout, stderr: '' }));
    });
  }

  return new Promise((resolve) => {
    const child = execFile(command, [...prefix, ...args], {
      env: childEnv,
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
      timeout: options.timeoutMs || 60_000,
      cwd: options.cwd,
    }, (error, stdout, stderr) => {
      const code = error && typeof error.code === 'number' ? error.code : error ? -1 : 0;
      resolve({
        code,
        stdout: String(stdout || ''),
        stderr: String(stderr || '') || (error ? String(error.message || error) : ''),
        spawnError: error && typeof error.code === 'string' ? error : undefined,
      });
    });
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });
}

/** 把 bw 的失败翻译成「人接下来该做什么」，而不是把 stderr 原样丢给模型。 */
export function explainBwFailure(result, context = {}) {
  const text = `${result.stderr}\n${result.stdout}`.toLowerCase();
  if (result.spawnError?.code === 'ENOENT') {
    return '找不到 Bitwarden CLI（bw）。装一次：npm install -g @bitwarden/cli --prefix ~/.pilotv-tools，'
      + '或设置 BW_CLI_JS 指向 @bitwarden/cli/build/bw.js。';
  }
  if (text.includes('vault is locked') || text.includes('invalid session') || text.includes('session key')) {
    return '保险库已锁定或会话过期。请人在终端跑 `node cli/pilotv.mjs secrets unlock`'
      + '（主密码只进 bw 的交互提示，不经过模型）。';
  }
  if (text.includes('not logged in') || text.includes('you are not logged in')) {
    return 'bw 还没登录。请人在终端跑 `node cli/pilotv.mjs secrets login --server <你的 Vaultwarden 地址>`。';
  }
  if (text.includes('not found')) {
    return `保险库里没有匹配${context.name ? ` “${context.name}” ` : ' '}的条目。先用 secret_list 看名字，或先 secret_set。`;
  }
  if (text.includes('fetch') || text.includes('econnrefused') || text.includes('etimedout') || text.includes('enotfound')) {
    return '连不上 Vaultwarden。先确认 `bw config server` 指向的地址在本机可达'
      + '（`node cli/pilotv.mjs secrets status` 会显示当前 serverUrl）。';
  }
  const detail = (result.stderr || result.stdout || '').trim().split('\n').slice(-3).join(' ').slice(0, 400);
  return `bw 返回 ${result.code}${detail ? `：${detail}` : ''}`;
}

/* ------------------------------------------------------------------ 读 */

function parseJson(text, fallback) {
  try { return JSON.parse(text); } catch { return fallback; }
}

export async function getStatus(options = {}) {
  const result = await runBw(['status'], options);
  const parsed = parseJson(result.stdout, null);
  const session = readSession({ env: options.env, home: options.home });
  if (!parsed) {
    return {
      ok: false,
      status: 'unknown',
      error: explainBwFailure(result),
      sessionSource: session.source,
      raw: result.stdout.trim().slice(0, 500),
    };
  }
  return {
    ok: true,
    status: parsed.status,
    serverUrl: parsed.serverUrl || null,
    lastSync: parsed.lastSync || null,
    userEmail: parsed.userEmail || null,
    sessionSource: session.source,
  };
}

/** `bw list items` 的条目只保留「能用来认人」的字段，绝不带 password / notes / totp。 */
export function summarizeItem(item) {
  return {
    id: item.id,
    name: item.name,
    username: item.login?.username || '',
    uris: Array.isArray(item.login?.uris) ? item.login.uris.map((u) => u?.uri).filter(Boolean) : [],
    folderId: item.folderId || null,
    hasPassword: Boolean(item.login?.password),
    hasTotp: Boolean(item.login?.totp),
    hasNotes: Boolean(item.notes),
    fields: Array.isArray(item.fields) ? item.fields.filter((f) => f?.name).map((f) => f.name) : [],
    revisionDate: item.revisionDate || null,
  };
}

export async function listItems(query, options = {}) {
  const args = ['list', 'items'];
  if (query) args.push('--search', String(query));
  const result = await runBw(args, options);
  if (result.code !== 0) return { ok: false, error: explainBwFailure(result), items: [] };
  const parsed = parseJson(result.stdout, null);
  if (!Array.isArray(parsed)) return { ok: false, error: 'bw list 返回的不是 JSON 数组', items: [] };
  return { ok: true, items: parsed.map(summarizeItem) };
}

export async function findItem(name, options = {}) {
  const listed = await listItems(name, options);
  if (!listed.ok) return listed;
  const exact = listed.items.find((item) => item.name === name);
  const chosen = exact || (listed.items.length === 1 ? listed.items[0] : null);
  if (!chosen) {
    return {
      ok: false,
      error: listed.items.length === 0
        ? `保险库里没有 “${name}”。先用 secret_list 看有哪些，或 secret_set 新建。`
        : `“${name}” 匹配到 ${listed.items.length} 个条目，名字不够精确：${listed.items.map((i) => i.name).join(' / ')}`,
      items: listed.items,
    };
  }
  return { ok: true, item: chosen };
}

/** 取完整条目（含密文解密后的明文）。只在确实要用值的时候调。 */
export async function getItem(name, options = {}) {
  const found = await findItem(name, options);
  if (!found.ok) return found;
  const result = await runBw(['get', 'item', found.item.id], options);
  if (result.code !== 0) return { ok: false, error: explainBwFailure(result, { name }) };
  const item = parseJson(result.stdout, null);
  if (!item) return { ok: false, error: `bw get item ${name} 返回的不是 JSON` };
  return { ok: true, item };
}

const FIELD_RE = /^(password|username|notes|totp|uri|id|name)$/;

export async function resolveField(item, field = 'password', options = {}) {
  const key = String(field || 'password').trim();
  if (key.startsWith('custom:')) {
    const name = key.slice('custom:'.length);
    const found = (item.fields || []).find((f) => f?.name === name);
    if (!found) return { ok: false, error: `条目 “${item.name}” 没有自定义字段 “${name}”。现有字段：${(item.fields || []).map((f) => f.name).join(', ') || '(无)'}` };
    return { ok: true, value: found.value ?? '' };
  }
  if (!FIELD_RE.test(key)) {
    return { ok: false, error: `不认识的字段 “${key}”。可用：password / username / notes / totp / uri / id / name / custom:<字段名>` };
  }
  if (key === 'totp') {
    const result = await runBw(['get', 'totp', item.id], options);
    if (result.code !== 0) return { ok: false, error: explainBwFailure(result, { name: item.name }) };
    return { ok: true, value: result.stdout.trim() };
  }
  const value = key === 'uri'
    ? (item.login?.uris?.[0]?.uri || '')
    : key === 'password' ? (item.login?.password || '')
      : key === 'username' ? (item.login?.username || '')
        : item[key] ?? '';
  return { ok: true, value: String(value) };
}

export async function getSecret(name, field = 'password', options = {}) {
  const got = await getItem(name, options);
  if (!got.ok) return got;
  const resolved = await resolveField(got.item, field, options);
  if (!resolved.ok) return resolved;
  return { ok: true, name: got.item.name, field, value: resolved.value, item: got.item };
}

/* ------------------------------------------------------------------ 写 */

export function buildItem({ name, value, field = 'password', username, url, notes, folderId }, existing = null) {
  const item = existing ? structuredClone(existing) : { type: 1, name, login: { uris: [] }, fields: [] };
  item.name = item.name || name;
  item.type = item.type || 1;
  item.login = item.login || { uris: [] };
  item.login.uris = Array.isArray(item.login.uris) ? item.login.uris : [];
  item.fields = Array.isArray(item.fields) ? item.fields : [];
  if (folderId) item.folderId = folderId;

  if (field === 'password') item.login.password = value;
  else if (field === 'username') item.login.username = value;
  else if (field === 'notes') item.notes = value;
  else if (field.startsWith('custom:')) {
    const fieldName = field.slice('custom:'.length);
    const target = item.fields.find((f) => f?.name === fieldName);
    if (target) target.value = value;
    else item.fields.push({ name: fieldName, value, type: 0 });
  } else if (field === 'totp') item.login.totp = value;
  else throw new Error(`不认识的字段 “${field}”。可用：password / username / notes / totp / custom:<字段名>`);

  if (username !== undefined) item.login.username = username;
  if (notes !== undefined && field !== 'notes') item.notes = notes;
  if (url) {
    // 已有同 URI 就不重复加：bw 的 URI 列表是数组，重复项会让匹配顺序变得不可预测。
    if (!item.login.uris.some((u) => u?.uri === url)) item.login.uris.push({ match: null, uri: url });
  }
  return item;
}

/** base64 JSON 只走 stdin：argv 会被 `ps` / 任务管理器看见，而这里含明文。 */
export async function putSecret(input, options = {}) {
  const { name } = input;
  const found = await findItem(name, options);
  if (!found.ok && found.items && found.items.length > 1) return found; // 同名歧义，别猜
  const existing = found.ok ? (await getItem(found.item.name, options)) : null;
  if (found.ok && !existing.ok) return existing;

  const item = buildItem(input, existing?.item || null);
  const encoded = Buffer.from(JSON.stringify(item), 'utf8').toString('base64');
  const result = found.ok
    ? await runBw(['edit', 'item', found.item.id], { ...options, input: encoded })
    : await runBw(['create', 'item'], { ...options, input: encoded });
  if (result.code !== 0) return { ok: false, error: explainBwFailure(result, { name }) };
  const saved = parseJson(result.stdout, null);
  return {
    ok: true,
    action: found.ok ? 'updated' : 'created',
    id: saved?.id || found.item?.id || null,
    name: saved?.name || name,
    // 回执里只说「哪个字段变了」，不回显值。
    field: input.field || 'password',
  };
}

/* ------------------------------------------------------------------ 同步 */

const SYNC_TTL_MS = 10 * 60 * 1000;
let lastSyncAttempt = 0;

/**
 * 读之前顺手同步一次：别的设备刚记下的条目，本地缓存里没有，
 * 表现为「明明有却 Not found」。TTL 内不重复 sync，避免每次读都慢一秒。
 */
export async function syncIfStale(status, options = {}) {
  const lastSync = status?.lastSync ? Date.parse(status.lastSync) : 0;
  const now = Date.now();
  if (now - lastSync < SYNC_TTL_MS) return { synced: false, reason: 'fresh' };
  if (now - lastSyncAttempt < 60_000) return { synced: false, reason: 'throttled' };
  lastSyncAttempt = now;
  const result = await runBw(['sync'], { ...options, timeoutMs: 90_000 });
  if (result.code !== 0) return { synced: false, reason: 'failed', error: explainBwFailure(result) };
  return { synced: true };
}

/* ------------------------------------------------------------------ 脱敏 */

/** 把输出里出现的密文替换掉：secret_run 的 stdout 是模型能看到的，不能让它原样回流。 */
export function redact(value, secret) {
  if (!secret) return value;
  return String(value).split(String(secret)).join('***');
}

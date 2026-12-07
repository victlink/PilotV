#!/usr/bin/env node
// PilotV 的敏感信息 MCP —— stdio 传输，工具调用 → bw（Bitwarden CLI）。
//
// 为什么是 stdio 而不是像 artifacts / pilotv-ops 那样开 HTTP 端口：
//   * 这里没有共享状态：每个会话各起一个进程，读的是同一份 bw 本地缓存；
//   * 不占端口、不需要 start.sh 额外拉一个常驻服务；
//   * 失败模式简单：进程死了只会影响当前会话，不会拖垮成果台或网关。
//
// 协议壳手写（约 60 行），不 import SDK：这样脚本在任何一台装了 node 的机器上都能跑，
// 不需要先找到 PilotV 的 node_modules。stdio 的帧格式就是「一行一个 JSON-RPC」。
//
// 安全约束（和 cli/mcp-tools.mjs 的那三条一脉相承）：
//   1. 不接受会话密钥/主密码作为工具参数：会话从 BW_SESSION 或
//      <pilotdeck home>/secrets/bw-session 读，主密码只进 bw 自己的交互提示。
//   2. 写条目走 stdin，不把含明文的 base64 放进 argv。
//   3. secret_run 的回流里把密文替换成 ***，避免命令自己 echo 出密码后又进会话记录。
//
// 环境变量：
//   BW_SESSION            会话密钥（优先于会话文件）
//   BW_CLI_JS / BW_BIN    指定 bw 的位置（默认自动探测 ~/.pilotv-tools 等）
//   PILOTV_SECRETS_TOOL_DISABLE_RUN=1  关掉 secret_run（只要只读/写入时）
//   PILOTDECK_HOME        覆盖 ~/.pilotdeck

import { spawn } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  explainBwFailure,
  getSecret,
  getStatus,
  listItems,
  putSecret,
  redact,
  resolveBwCommand,
  runBw,
  syncIfStale,
} from './bw-client.mjs';

const SERVER_INFO = { name: 'pilotv-secrets', version: '1.0.0' };
const PROTOCOL_FALLBACK = '2024-11-05';

/* ------------------------------------------------------------------ 工具面 */

export function toolManifest({ allowRun = true } = {}) {
  const tools = [
    {
      name: 'secret_status',
      description:
        'Check whether Bitwarden CLI is installed, logged in, unlocked, and which Vaultwarden server it points at. '
        + 'Call this first when any secret_* tool reports a lock/session problem. Returns metadata only, never secret values.',
      inputSchema: { type: 'object', properties: {}, required: [] },
    },
    {
      name: 'secret_list',
      description:
        'List vault entries matching a query. Returns names, usernames, URIs and field NAMES only — never passwords, TOTP seeds or notes. '
        + 'Use it to discover the exact entry name before secret_get / secret_run.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search text (entry name / username / URI). Omit to list the whole vault.' },
          limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max entries to return (default 50).' },
        },
        required: [],
      },
    },
    {
      name: 'secret_get',
      description:
        'Read one secret value from the vault. This returns the plaintext into the conversation, so prefer secret_run when the '
        + 'value is only needed by a command. Never echo the result into chat or write it into the repository.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Exact vault entry name (or a unique prefix).' },
          field: {
            type: 'string',
            description: 'password (default) | username | notes | totp | uri | custom:<field name>',
          },
        },
        required: ['name'],
      },
    },
    {
      name: 'secret_set',
      description:
        'Create or update a vault entry. Use this whenever the user hands you a password, token, API key or any other secret: '
        + 'store it here instead of writing it into a file, .env, chat message or code comment. Returns only the entry id and '
        + 'which field changed, never the value.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Entry name. Reuse the same name to update instead of creating a duplicate.' },
          value: { type: 'string', description: 'The secret value. It goes straight to bw over stdin.' },
          field: { type: 'string', description: 'password (default) | username | notes | totp | custom:<field name>' },
          username: { type: 'string', description: 'Optional login username to store alongside the password.' },
          url: { type: 'string', description: 'Optional URI the entry belongs to.' },
          notes: { type: 'string', description: 'Optional notes. Do not duplicate the secret value here.' },
          folderId: { type: 'string', description: 'Optional folder id (see secret_list output).' },
        },
        required: ['name', 'value'],
      },
    },
    {
      name: 'secret_sync',
      description:
        'Pull the latest vault state from Vaultwarden. Needed when an entry created on another device is missing locally. '
        + 'Reads already sync automatically when the cache is older than 10 minutes.',
      inputSchema: { type: 'object', properties: {}, required: [] },
    },
  ];

  if (allowRun) {
    tools.push({
      name: 'secret_run',
      description:
        'Run a command with a vault secret injected as an environment variable, WITHOUT returning the secret to the conversation. '
        + 'This is the preferred way to use a credential for a CLI/API call. The secret is also redacted from stdout/stderr. '
        + 'No shell is involved: pass the program and an args array.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Vault entry name.' },
          field: { type: 'string', description: 'Which field to inject (default password).' },
          env: { type: 'string', description: 'Environment variable name to inject the secret into, e.g. API_TOKEN.' },
          command: { type: 'string', description: 'Executable to run (resolved via PATH).' },
          args: { type: 'array', items: { type: 'string' }, description: 'Arguments for the executable.' },
          cwd: { type: 'string', description: 'Working directory (defaults to the MCP server cwd).' },
          timeoutMs: { type: 'integer', minimum: 1000, maximum: 300000, description: 'Timeout (default 60000).' },
        },
        required: ['name', 'env', 'command'],
      },
    });
  }
  return tools;
}

/* ------------------------------------------------------------------ 工具实现 */

const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });
const fail = (message) => ({ content: [{ type: 'text', text: String(message) }], isError: true });

function allowRun() {
  return process.env.PILOTV_SECRETS_TOOL_DISABLE_RUN !== '1';
}

export function createHandlers({ runBwImpl = runBw, env = process.env } = {}) {
  const options = { env };

  async function status() {
    const info = await getStatus(options);
    if (!info.ok) return info;
    return {
      ...info,
      // 把「下一步」直接写进结果：模型看到 locked 时不该自己猜要跑什么。
      hint: info.status === 'unlocked' ? null
        : info.status === 'locked' ? 'Vault is locked. A human must run `node cli/pilotv.mjs secrets unlock` in a terminal.'
          : info.status === 'unauthenticated' ? 'Not logged in. A human must run `node cli/pilotv.mjs secrets login --server <Vaultwarden URL>`.'
            : null,
    };
  }

  /** 没解锁就不要继续走读/写：bw 的原始报错对模型没有指导意义。 */
  function requireUnlocked(info) {
    if (!info.ok) return info.error;
    if (info.status === 'unlocked') return null;
    return info.hint || `Bitwarden 状态是 ${info.status}，先让人处理登录/解锁。`;
  }

  const handlers = {
    async secret_status() {
      const info = await status();
      if (!info.ok) return fail(info.error);
      return text(info);
    },

    async secret_list(args = {}) {
      const info = await status();
      const blocked = requireUnlocked(info);
      if (blocked) return fail(blocked);
      await syncIfStale(info, options);
      const listed = await listItems(args.query, options);
      if (!listed.ok) return fail(listed.error);
      const limit = Math.min(Number(args.limit) || 50, 200);
      return text({ total: listed.items.length, returned: Math.min(listed.items.length, limit), items: listed.items.slice(0, limit) });
    },

    async secret_get(args = {}) {
      if (!args.name) return fail('secret_get 需要 name');
      const info = await status();
      const blocked = requireUnlocked(info);
      if (blocked) return fail(blocked);
      await syncIfStale(info, options);
      const got = await getSecret(args.name, args.field || 'password', options);
      if (!got.ok) return fail(got.error);
      if (got.value === '' || got.value === null || got.value === undefined) {
        return fail(`条目 “${got.name}” 的 ${args.field || 'password'} 是空的。先用 secret_set 写入，或换一个 field。`);
      }
      // 只回值本身 + 条目名：少给一点上下文，就少一次被顺手抄进聊天的机会。
      return text({ name: got.name, field: got.field, value: got.value });
    },

    async secret_set(args = {}) {
      if (!args.name || args.value === undefined) return fail('secret_set 需要 name 和 value');
      const info = await status();
      const blocked = requireUnlocked(info);
      if (blocked) return fail(blocked);
      const result = await putSecret({
        name: args.name,
        value: String(args.value),
        field: args.field || 'password',
        username: args.username,
        url: args.url,
        notes: args.notes,
        folderId: args.folderId,
      }, options);
      if (!result.ok) return fail(result.error);
      return text(result);
    },

    async secret_sync() {
      const info = await status();
      const blocked = requireUnlocked(info);
      if (blocked) return fail(blocked);
      const result = await runBwImpl(['sync'], options);
      if (result.code !== 0) return fail(explainBwFailure(result));
      return text({ ok: true, syncedAt: new Date().toISOString() });
    },

    async secret_run(args = {}) {
      if (!allowRun()) return fail('secret_run 已通过 PILOTV_SECRETS_TOOL_DISABLE_RUN=1 关闭。');
      if (!args.name || !args.env || !args.command) return fail('secret_run 需要 name / env / command');
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(args.env)) return fail(`env 必须是合法的环境变量名，收到 “${args.env}”`);
      const info = await status();
      const blocked = requireUnlocked(info);
      if (blocked) return fail(blocked);
      await syncIfStale(info, options);
      const got = await getSecret(args.name, args.field || 'password', options);
      if (!got.ok) return fail(got.error);

      const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 60_000, 1_000), 300_000);
      const child = spawn(String(args.command), Array.isArray(args.args) ? args.args.map(String) : [], {
        env: { ...env, [args.env]: got.value },
        cwd: typeof args.cwd === 'string' && args.cwd ? args.cwd : undefined,
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
      child.stdout.on('data', (chunk) => { if (stdout.length < 1_000_000) stdout += chunk.toString('utf8'); });
      child.stderr.on('data', (chunk) => { if (stderr.length < 1_000_000) stderr += chunk.toString('utf8'); });
      const code = await new Promise((resolve) => {
        child.on('error', (error) => { stderr += `\n${error.message}`; resolve(-1); });
        child.on('close', (exitCode) => resolve(exitCode ?? -1));
      });
      clearTimeout(timer);

      // 密文可能出现在 stdout、stderr，也可能出现在命令回显的参数里；统一替换。
      const clip = (value) => redact(value, got.value).slice(0, 8000);
      const payload = {
        ok: code === 0 && !timedOut,
        exitCode: code,
        timedOut,
        command: args.command,
        args: Array.isArray(args.args) ? args.args : [],
        env: args.env,
        stdout: clip(stdout),
        stderr: clip(stderr),
      };
      // 命令失败也把输出交回去（模型需要读错误），但 isError 让失败不被当成成功。
      return payload.ok ? text(payload) : { ...text(payload), isError: true };
    },
  };

  return handlers;
}

/* ------------------------------------------------------------------ 协议 */

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

export function createServer({ env = process.env } = {}) {
  const handlers = createHandlers({ env });
  const tools = toolManifest({ allowRun: allowRun() });

  return async function handleMessage(message) {
    if (!message || typeof message !== 'object') return;
    const { id, method, params } = message;
    // 通知没有 id，不回复。
    if (id === undefined || id === null) {
      if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
      return;
    }

    if (method === 'initialize') {
      reply(id, {
        protocolVersion: params?.protocolVersion || PROTOCOL_FALLBACK,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          'Bitwarden-backed secret store for PilotV. Use secret_set to record any password/token/API key instead of writing it to disk, '
          + 'secret_list to discover entry names, secret_run to use a secret without exposing it, and secret_get only when the plaintext '
          + 'must be shown. A human handles login/unlock in a terminal; never ask for or accept the master password here.',
      });
      return;
    }
    if (method === 'ping') { reply(id, {}); return; }
    if (method === 'tools/list') { reply(id, { tools }); return; }
    if (method === 'tools/call') {
      const name = params?.name;
      const fn = handlers[name];
      if (!fn) { replyError(id, -32602, `unknown tool: ${name}`); return; }
      try {
        reply(id, await fn(params?.arguments || {}));
      } catch (error) {
        // 工具内部异常也要变成可读的工具错误，不能把进程打挂。
        reply(id, fail(`secret tool crashed: ${error?.message || error}`));
      }
      return;
    }
    if (method === 'resources/list') { reply(id, { resources: [] }); return; }
    if (method === 'prompts/list') { reply(id, { prompts: [] }); return; }
    replyError(id, -32601, `method not found: ${method}`);
  };
}

export function serve({ input = process.stdin, env = process.env } = {}) {
  const handleMessage = createServer({ env });
  let buffer = '';
  // 串行处理：保证响应顺序，也避免同一会话里两个 secret_set 同时改同一条目。
  let chain = Promise.resolve();
  input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
        continue;
      }
      chain = chain.then(() => handleMessage(message)).catch((error) => {
        process.stderr.write(`[pilotv-secrets] handler error: ${error?.stack || error}\n`);
      });
    }
  });
  input.on('end', () => { chain.then(() => process.exit(0), () => process.exit(0)); });
}

/* ------------------------------------------------------------------ 入口 */

const isMain = process.argv[1]
  && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const { command, prefix, source } = resolveBwCommand();
  process.stderr.write(`[pilotv-secrets] bw: ${command} ${[...prefix].join(' ')} (${source})\n`);
  serve();
}

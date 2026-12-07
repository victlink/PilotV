#!/usr/bin/env node
// ACP 探针：验证「外部前端能否驱动 WorkBuddy 内核」。
//
// 用途：阶段 0 的可行性验证 / 桥接层的最小参考实现。
// 依赖：Node 18+（用内置 fetch），不需要任何 npm 包。
//
// 前置：起一个 daemon（仅回环、带密码）
//   node "<WorkBuddy>/resources/app.asar.unpacked/cli/bin/codebuddy" \
//     --serve --port 18499 --auth password --host 127.0.0.1
//
// 用法：
//   node scripts/acp_probe.mjs --password <pwd> \
//     --cwd C:/Users/music/projects/pilotv --prompt "只回复 POC-OK"
//
// 说明：本脚本只做「连接 → 初始化 → 建会话 → 发一句 → 打印事件」，
// 不落任何业务数据，也不改仓库文件。

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};

const BASE = arg('base', 'http://127.0.0.1:18499').replace(/\/+$/, '');
const PASSWORD = arg('password', process.env.CBC_PASSWORD || '');
const CWD = arg('cwd', process.cwd()).replace(/\\/g, '/');
const PROMPT = arg('prompt', '只回复四个字母：POC-OK，不要调用任何工具');
const TIMEOUT_MS = Number(arg('timeout', '90000'));

if (!PASSWORD) {
  console.error('缺少 --password（或环境变量 CBC_PASSWORD）');
  process.exit(2);
}

const authHeaders = {
  Authorization: `Bearer ${PASSWORD}`,
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
};

function log(...a) {
  console.log(...a);
}

// 鉴权失败在 initialize / session/new / session/prompt 三处都可能出现，
// 且 errorMessage 有时在 data.details 里、有时在 _meta 里，统一按文本判定。
function isAuthError(payload) {
  const text = JSON.stringify(payload || {});
  return text.includes('Authentication required') || text.includes('"category":"auth"');
}

function authHint() {
  log('\n→ CLI 侧未登录（与 WorkBuddy 桌面端登录态不共享，凭证在 ~/.gem/credentials）。');
  log('  在这台机器执行一次 `cbc /login` 后重跑；或在桥接层调 ACP 的 authenticate 方法走网页登录。');
  process.exitCode = 3;
}

async function connect() {
  const res = await fetch(`${BASE}/api/v1/acp/connect`, {
    method: 'POST',
    headers: { ...authHeaders },
    body: '{}',
  });
  if (!res.ok) throw new Error(`connect 失败: HTTP ${res.status} ${await res.text()}`);
  const body = await res.json();
  if (!body.connectionId) throw new Error(`connect 返回异常: ${JSON.stringify(body)}`);
  return body;
}

// 发一条 JSON-RPC 请求，边读 SSE 边回调；返回最终的 result/error。
async function rpc(connectionId, payload, onEvent) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE}/api/v1/acp`, {
      method: 'POST',
      headers: { ...authHeaders, 'acp-connection-id': connectionId },
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    if (!res.ok) throw new Error(`acp 失败: HTTP ${res.status} ${await res.text()}`);
    if (!res.body) throw new Error('acp 无响应体（需要 Accept: text/event-stream）');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let final = null;

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });

      // SSE: 以空行分隔事件块
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of chunk.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const raw = line.slice(5).trim();
          if (!raw) continue;
          let msg;
          try {
            msg = JSON.parse(raw);
          } catch {
            continue;
          }
          if (msg.id === payload.id && (msg.result !== undefined || msg.error !== undefined)) {
            final = msg;
          } else if (msg.method && onEvent) {
            onEvent(msg);
          }
        }
      }
      if (final) break;
    }
    return final;
  } finally {
    clearTimeout(timer);
    try {
      ac.abort();
    } catch {}
  }
}

function summarize(update) {
  if (!update) return '(empty)';
  const kind = update.sessionUpdate || '?';
  if (kind === 'agent_message_chunk' && update.content?.text) {
    return `agent_message_chunk  "${String(update.content.text).trim().slice(0, 120)}"`;
  }
  if (kind === 'agent_thought_chunk' && update.content?.text) {
    return `agent_thought_chunk  "${String(update.content.text).trim().slice(0, 80)}"`;
  }
  if (kind === 'tool_call' || kind === 'tool_call_update') {
    return `${kind}  ${update.title || update.toolCallId || ''}`;
  }
  if (kind === 'config_option_update') {
    const modes = (update.configOptions || []).find((o) => o.id === 'mode');
    return `config_option_update  mode=${modes?.currentValue ?? '-'} 可选=${(modes?.options || []).length}`;
  }
  if (kind === 'session_info_update') {
    const phase = update._meta?.['codebuddy.ai/agentPhase']?.phase;
    return phase ? `session_info_update  phase=${phase}` : null; // 无意义的空帧不打印
  }
  return kind;
}

(async () => {
  log(`[1/4] connect  ${BASE}`);
  const { connectionId } = await connect();
  log(`      connectionId=${connectionId}`);

  log('[2/4] initialize');
  const init = await rpc(
    connectionId,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      },
    },
    () => {},
  );
  if (init?.error) {
    if (isAuthError(init.error)) {
      log('      initialize 被鉴权拦截');
      authHint();
      return;
    }
    throw new Error(`initialize 失败: ${JSON.stringify(init.error)}`);
  }
  const caps = init?.result?.agentCapabilities || {};
  log(`      protocolVersion=${init?.result?.protocolVersion}`);
  log(`      能力: ${Object.entries(caps).filter(([, v]) => v !== false).map(([k]) => k).join(', ')}`);
  const methods = (init?.result?.authMethods || []).map((m) => m.id).join(' / ');
  if (methods) log(`      登录方式: ${methods}`);

  log(`[3/4] session/new  cwd=${CWD}`);
  const sess = await rpc(
    connectionId,
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd: CWD, mcpServers: [] },
    },
    (msg) => {
      const s = summarize(msg.params?.update);
      if (s) log(`      · ${s}`);
    },
  );
  if (sess?.error) {
    if (isAuthError(sess.error)) {
      log('      session/new 被鉴权拦截');
      authHint();
      return;
    }
    throw new Error(`session/new 失败: ${JSON.stringify(sess.error)}`);
  }
  const sessionId = sess?.result?.sessionId;
  if (!sessionId) throw new Error(`session/new 未返回 sessionId: ${JSON.stringify(sess)}`);
  log(`      sessionId=${sessionId}`);

  log(`[4/4] session/prompt  "${PROMPT}"`);
  const started = Date.now();
  const out = await rpc(
    connectionId,
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: PROMPT }] },
    },
    (msg) => {
      const s = summarize(msg.params?.update);
      if (s) log(`      · ${s}`);
    },
  );

  const ms = Date.now() - started;
  if (out?.error) {
    if (isAuthError(out.error)) {
      authHint();
      return;
    }
    log(`\n结果: 协议层错误 ${JSON.stringify(out.error)}`);
    process.exitCode = 1;
    return;
  }
  const stop = out?.result?.stopReason;
  const errMsg = out?.result?._meta?.['codebuddy.ai/errorMessage'];
  log(`\n结果: stopReason=${stop}  耗时=${ms}ms`);
  if (errMsg) {
    log(`错误: ${errMsg}`);
    if (isAuthError(errMsg)) authHint();
  }
})().catch((e) => {
  console.error('\n探针失败:', e.message);
  process.exitCode = 1;
});

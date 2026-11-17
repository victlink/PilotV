// workbuddy-acp 的协议自测：零依赖、不连真实桌面版。
// 用假的 fetch + 注入的 runtime 覆盖 ACP 握手 -> session/new -> session/set_model
// -> session/prompt 的完整链路，以及错误分类分支。
// 运行：node --test cli/workbuddy-acp.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { runWorkBuddyPrompt, discoverWorkBuddyRuntimes } from './workbuddy-acp.mjs';

/** 把 ACP 的 SSE 回复拼成 `data:` 帧。 */
function sse(frames) {
  return frames.map((f) => `event: message\ndata: ${JSON.stringify(f)}\n\n`).join('');
}

const RUNTIME = {
  endpoint: 'http://127.0.0.1:51357',
  password: 'pw',
  sessionId: 'cli-session',
  pid: 4242,
  busy: false,
  writerOccupied: false,
};

/**
 * 假桌面版 CLI 网关。
 * @param opts.reply  session/prompt 的 result
 * @param opts.frames session/prompt 额外推送的通知帧
 */
function fakeDesktop(opts = {}) {
  const state = { connects: 0, acpCalls: [] };

  async function fakeFetch(url, init = {}) {
    const u = String(url);

    if (u.endsWith('/api/v1/acp/connect')) {
      state.connects += 1;
      return { ok: true, status: 200, json: async () => ({ connectionId: 'conn-1', sessionToken: 'tok-1' }) };
    }
    if (u.endsWith('/api/v1/acp')) {
      const body = JSON.parse(init.body || '{}');
      state.acpCalls.push({ method: body.method, params: body.params });
      const id = body.id;
      if (body.method === 'initialize') {
        return { ok: true, status: 200, text: async () => sse([{ jsonrpc: '2.0', id, result: { protocolVersion: 1 } }]) };
      }
      if (body.method === 'session/new') {
        return {
          ok: true,
          status: 200,
          text: async () => sse([
            { jsonrpc: '2.0', id, result: { sessionId: 'new-session', models: { currentModelId: 'hy4flash-free' } } },
          ]),
        };
      }
      if (body.method === 'session/set_model') {
        return { ok: true, status: 200, text: async () => sse([{ jsonrpc: '2.0', id, result: { modelId: body.params.modelId } }]) };
      }
      if (body.method === 'session/prompt') {
        const frames = [{ jsonrpc: '2.0', id, result: opts.reply ?? { stopReason: 'end_turn' } }];
        for (const f of opts.frames || []) frames.push(f);
        return { ok: true, status: 200, text: async () => sse(frames) };
      }
      return { ok: true, status: 200, text: async () => sse([{ jsonrpc: '2.0', id, result: {} }]) };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  }

  return { state, fakeFetch };
}

async function withFakeFetch(fakeFetch, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = fakeFetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

test('runWorkBuddyPrompt: 完整 ACP 链路，默认模型不 pin', async () => {
  const desktop = fakeDesktop({
    frames: [
      { jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' } } } },
    ],
  });
  const res = await withFakeFetch(desktop.fakeFetch, () =>
    runWorkBuddyPrompt('hi', { runtimes: [RUNTIME], timeoutMs: 20000 }));

  assert.equal(res.error, undefined);
  assert.equal(res.text, '你好');
  assert.equal(res.sessionId, 'new-session');
  assert.equal(res.model, 'hy4flash-free');
  assert.equal(res.endpoint, 'http://127.0.0.1:51357');

  const methods = desktop.state.acpCalls.map((c) => c.method);
  assert.deepEqual(methods, ['initialize', 'session/new', 'session/prompt']);
  assert.equal(desktop.state.connects, 1, '只应握手一次');
});

test('runWorkBuddyPrompt: 指定模型时调用 session/set_model', async () => {
  const desktop = fakeDesktop({
    frames: [
      { jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } } },
    ],
  });
  const res = await withFakeFetch(desktop.fakeFetch, () =>
    runWorkBuddyPrompt('hi', { runtimes: [RUNTIME], modelId: 'custom-local:Qwen3.8-27B', timeoutMs: 20000 }));

  assert.equal(res.text, 'OK');
  assert.equal(res.model, 'custom-local:Qwen3.8-27B');
  const methods = desktop.state.acpCalls.map((c) => c.method);
  assert.deepEqual(methods, ['initialize', 'session/new', 'session/set_model', 'session/prompt']);
  const setModel = desktop.state.acpCalls.find((c) => c.method === 'session/set_model');
  assert.equal(setModel.params.modelId, 'custom-local:Qwen3.8-27B');
  assert.equal(setModel.params.sessionId, 'new-session');
});

test('runWorkBuddyPrompt: 多个 chunk 会被拼接', async () => {
  const desktop = fakeDesktop({
    frames: [
      { jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A' } } } },
      { jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'B' } } } },
      { jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '不该被计入' } } } },
    ],
  });
  const res = await withFakeFetch(desktop.fakeFetch, () =>
    runWorkBuddyPrompt('hi', { runtimes: [RUNTIME], timeoutMs: 20000 }));
  assert.equal(res.text, 'AB');
});

test('runWorkBuddyPrompt: refusal + errorMessage 归类为失败并给出可读原因', async () => {
  const desktop = fakeDesktop({
    reply: {
      stopReason: 'refusal',
      _meta: { 'codebuddy.ai/errorMessage': '{"message":"Quota exceeded: 429 频率限制"}' },
    },
  });
  const res = await withFakeFetch(desktop.fakeFetch, () =>
    runWorkBuddyPrompt('hi', { runtimes: [RUNTIME], timeoutMs: 20000 }));
  assert.equal(res.text, '');
  assert.ok(res.error, '应返回错误');
  assert.ok(res.error.includes('Quota exceeded'), `实际: ${res.error}`);
});

test('runWorkBuddyPrompt: 所有运行时都失败时汇总错误', async () => {
  const dead = { ...RUNTIME, endpoint: 'http://127.0.0.1:1' };
  const res = await withFakeFetch(async () => { throw new Error('ECONNREFUSED'); }, () =>
    runWorkBuddyPrompt('hi', { runtimes: [dead], timeoutMs: 5000 }));
  assert.equal(res.text, '');
  assert.ok(res.error.includes('ECONNREFUSED'), `实际: ${res.error}`);
});

test('runWorkBuddyPrompt: 无桌面运行时时返回可读错误', async () => {
  const res = await runWorkBuddyPrompt('hi', { runtimes: [] });
  assert.equal(res.text, '');
  assert.ok(res.error.includes('WorkBuddy desktop session not found'));
});

test('discoverWorkBuddyRuntimes: sidecar 不可达时返回空数组', async () => {
  const res = await discoverWorkBuddyRuntimes({ WORKBUDDY_CONFIG_DIR: '/tmp/does-not-exist-xyz' });
  assert.deepEqual(res, []);
});

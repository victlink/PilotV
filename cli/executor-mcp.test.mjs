// executor-mcp 的自测：零依赖、不连真实 CLI、不需要登录。
// 用假的 runCliImpl 注入，覆盖协议握手 + 失败检测 + 回退分支。
// 运行：node --test cli/executor-mcp.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

import {
  createServer,
  createHandlers,
  evaluateResult,
  toolManifest,
  serve,
  readExecutorRoutes,
  pickRoute,
} from './executor-mcp.mjs';

/* ---------------------------------------------------------- 失败检测单测 */

test('evaluateResult: 正常输出可用', () => {
  const r = evaluateResult('opencode', { code: 0, stdout: '{"ok":true}', stderr: '', timedOut: false, spawnError: false });
  assert.equal(r.usable, true);
  assert.deepEqual(r.reasons, []);
});

test('evaluateResult: 鉴权错误判为不可用', () => {
  const r = evaluateResult('workbuddy', {
    code: 1, stdout: '', stderr: 'Authentication required. Please use /login', timedOut: false, spawnError: false,
  });
  assert.equal(r.usable, false);
  assert.ok(r.reasons.includes('auth_error'));
  assert.ok(r.reasons.includes('exit_1'));
});

test('evaluateResult: 模型不可用判为不可用', () => {
  const r = evaluateResult('opencode', {
    code: 1, stdout: '', stderr: 'model not found: foo/bar', timedOut: false, spawnError: false,
  });
  assert.ok(r.reasons.includes('model_unavailable'));
});

test('evaluateResult: opencode JSONL 多行输出算可用（不误判为格式错误）', () => {
  const jsonl = [
    '{"type":"step_start","sessionID":"s1"}',
    '{"type":"text","part":{"text":"done"}}',
    '{"type":"step_finish","cost":0}',
  ].join('\n');
  const r = evaluateResult('opencode', { code: 0, stdout: jsonl, stderr: '', timedOut: false, spawnError: false });
  assert.equal(r.usable, true);
  assert.ok(!r.reasons.includes('invalid_json_output'));
});

test('evaluateResult: 空输出判为不可用', () => {
  const r = evaluateResult('opencode', { code: 0, stdout: '  \n ', stderr: '', timedOut: false, spawnError: false });
  assert.ok(r.reasons.includes('empty_output'));
});

test('evaluateResult: 超时判为不可用', () => {
  const r = evaluateResult('workbuddy', { code: -1, stdout: 'partial', stderr: '', timedOut: true, spawnError: false });
  assert.ok(r.reasons.includes('timeout'));
});

/* ---------------------------------------------------------- 工具 manifest */

test('toolManifest: 四个工具齐全，execute/delegate 都有 prompt 必填', () => {
  const tools = toolManifest();
  const names = tools.map((t) => t.name);
  assert.deepEqual(names.sort(), ['delegate_task', 'executor_status', 'opencode_execute', 'workbuddy_execute']);
  for (const t of tools.filter((x) => x.name.endsWith('_execute') || x.name === 'delegate_task')) {
    assert.deepEqual(t.inputSchema.required, ['prompt']);
  }
  assert.ok('fallbackModel' in tools.find((t) => t.name === 'opencode_execute').inputSchema.properties);
});

/* ---------------------------------------------------------- 工作类型路由单测 */

const SAMPLE_YAML = `
router:
  scenarios:
    default: MiniMax/MiniMax-M3.1-Flash
executorRoutes:
  enabled: true
  default: opencode
  routes:
    - id: coding
      label: 编码
      match: [编码, 写代码, 重构, bug, refactor]
      tool: opencode
      model: ""
    - id: research
      label: 调研
      match:
        - 调研
        - 研究
        - report
      tool: workbuddy
      model: oMlx/Qwen3.8-27B
tools:
  webSearch:
    enabled: true
`;

test('readExecutorRoutes: 正确解析配置段，不串到相邻段', () => {
  const cfg = readExecutorRoutes(SAMPLE_YAML);
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.default, 'opencode');
  assert.equal(cfg.routes.length, 2);
  assert.deepEqual(cfg.routes[0], { id: 'coding', label: '编码', tool: 'opencode', model: '', match: ['编码', '写代码', '重构', 'bug', 'refactor'] });
  assert.deepEqual(cfg.routes[1].match, ['调研', '研究', 'report']);
  assert.equal(cfg.routes[1].tool, 'workbuddy');
});

test('pickRoute: 按关键词命中工作类型', () => {
  const cfg = readExecutorRoutes(SAMPLE_YAML);
  const coding = pickRoute(cfg, '帮我重构这个函数，有个 bug');
  assert.equal(coding.route.id, 'coding');
  assert.equal(coding.route.tool, 'opencode');
  assert.ok(coding.matched && coding.score >= 2);

  const research = pickRoute(cfg, '请调研一下竞品的报告');
  assert.equal(research.route.id, 'research');
  assert.equal(research.route.tool, 'workbuddy');
});

test('pickRoute: 无命中走 default', () => {
  const cfg = readExecutorRoutes(SAMPLE_YAML);
  const r = pickRoute(cfg, '你好');
  assert.equal(r.route.tool, 'opencode');
  assert.equal(r.matched, false);
});

test('delegate_task: 配置驱动选工具并注入 routing 信息', async () => {
  const { impl, calls } = fakeRunCli([
    { code: 0, stdout: 'DONE', stderr: '', timedOut: false, spawnError: false },
  ]);
  const cfg = readExecutorRoutes(SAMPLE_YAML);
  const handlers = createHandlers({ env: {}, runCliImpl: impl, routesConfig: cfg });
  const res = await handlers.delegate_task({ prompt: '帮我写代码实现排序' });
  const payload = JSON.parse(res.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.routing.workType, 'coding');
  assert.equal(payload.routing.tool, 'opencode');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].argv.includes('run'), 'opencode 走 run 子命令');
});

test('delegate_task: research 走 workbuddy 且带配置的模型作回退', async () => {
  const { impl, calls } = fakeRunCli([
    { code: 1, stdout: '', stderr: 'model not found', timedOut: false, spawnError: false },
    { code: 0, stdout: 'REPORT', stderr: '', timedOut: false, spawnError: false },
  ]);
  const cfg = readExecutorRoutes(SAMPLE_YAML);
  const handlers = createHandlers({ env: {}, runCliImpl: impl, routesConfig: cfg, ...noDesktop });
  const res = await handlers.delegate_task({ prompt: '请研究一下行业报告' });
  const payload = JSON.parse(res.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.routing.workType, 'research');
  assert.equal(payload.routing.tool, 'workbuddy');
  assert.equal(payload.fallbackUsed, true);
  assert.ok(calls[1].argv.includes('custom-local:Qwen3.8-27B'), '回退用配置里为该工作类型指定的模型(经 CLI 映射)');
  assert.equal(payload.routing.model, 'oMlx/Qwen3.8-27B', 'routing 里回显配置原值');
});

/* ---------------------------------------------------------- 回退逻辑 */

function fakeRunCli(script) {
  // script: 数组，按调用次数返回不同的结果；同时记录每次 argv。
  const calls = [];
  let i = 0;
  return {
    calls,
    impl: async (bin, argv, opts) => {
      calls.push({ bin, argv, opts });
      const item = script[Math.min(i, script.length - 1)];
      i += 1;
      return item;
    },
  };
}

// 桌面版（sidecar/ACP）不可达时，workbuddy 才退到独立 CLI 路径。
// 自测不连真实桌面版，统一注入空 runtime，保证测的是 CLI 分支。
const noDesktop = { desktopRuntimesImpl: async () => [] };

test('execute: 第一次成功 -> 不回退，用 executor 默认模型', async () => {
  const { impl, calls } = fakeRunCli([
    { code: 0, stdout: 'DONE-OK', stderr: '', timedOut: false, spawnError: false },
  ]);
  const handlers = createHandlers({ env: {}, runCliImpl: impl });
  const res = await handlers.opencode_execute({ prompt: '写个函数' });
  const payload = JSON.parse(res.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.fallbackUsed, false);
  assert.equal(payload.model, '(executor default)');
  assert.ok(!calls[0].argv.includes('--model'), '第一次不该带 --model');
  assert.ok(calls[0].argv.includes('run'));
  assert.equal(calls.length, 1);
});

test('execute: 第一次鉴权失败 -> 带映射模型回退一次并成功', async () => {
  const { impl, calls } = fakeRunCli([
    { code: 1, stdout: '', stderr: 'Authentication required', timedOut: false, spawnError: false },
    { code: 0, stdout: 'DONE-VIA-FALLBACK', stderr: '', timedOut: false, spawnError: false },
  ]);
  const handlers = createHandlers({
    env: {},
    runCliImpl: impl,
    ...noDesktop,
  });
  // 显式给一个能映射的 PilotV 模型，避免依赖本机配置文件。
  const res = await handlers.workbuddy_execute({ prompt: '调研 X', fallbackModel: 'MiniMax/MiniMax-M3.1-Flash' });
  const payload = JSON.parse(res.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.fallbackUsed, true);
  assert.equal(payload.attempts, 2);
  assert.equal(payload.model, 'minimax-m3.1-flash');
  assert.ok(!calls[0].argv.includes('--model'), '第一次默认模型');
  assert.ok(calls[1].argv.includes('--model'), '第二次带回退模型');
  assert.ok(calls[1].argv.includes('minimax-m3.1-flash'));
});

test('execute: opencode 默认 PilotV 模型(MiniMax)能映射并真实回退', async () => {
  // 关键回归：pilotdeck.yaml 的 scenarios.default = MiniMax/MiniMax-M3.1-Flash。
  // 若 opencode 映射表缺这条，回退会 mapModel()->undefined 而放弃重试。
  const { impl, calls } = fakeRunCli([
    { code: 1, stdout: '', stderr: 'model not found', timedOut: false, spawnError: false },
    { code: 0, stdout: '{"ok":true,"text":"done"}', stderr: '', timedOut: false, spawnError: false },
  ]);
  const handlers = createHandlers({ env: {}, runCliImpl: impl });
  const res = await handlers.opencode_execute({ prompt: '写函数', fallbackModel: 'MiniMax/MiniMax-M3.1-Flash' });
  const payload = JSON.parse(res.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.fallbackUsed, true);
  assert.equal(payload.model, 'minimax-cn/MiniMax-M3.1-Flash');
  assert.ok(!calls[0].argv.includes('--model'), '第一次用工具默认模型');
  assert.ok(calls[1].argv.includes('minimax-cn/MiniMax-M3.1-Flash'), '第二次带映射后的 PilotV 模型');
});

test('execute: 两次都失败 -> isError 且保留两次诊断', async () => {
  const { impl } = fakeRunCli([
    { code: 1, stdout: '', stderr: 'model not found', timedOut: false, spawnError: false },
    { code: 1, stdout: '', stderr: 'model not found again', timedOut: false, spawnError: false },
  ]);
  const handlers = createHandlers({ env: {}, runCliImpl: impl });
  const res = await handlers.opencode_execute({ prompt: '写函数', fallbackModel: 'oMlx/Qwen3.8-27B' });
  const payload = JSON.parse(res.content[0].text);
  assert.equal(payload.ok, false);
  assert.equal(res.isError, true);
  assert.equal(payload.attempts, 2);
  assert.equal(payload.attempts_detail.length, 2);
  assert.deepEqual(payload.diagnostics.firstReasons.includes('model_unavailable'), true);
});

test('execute: NO_FALLBACK=1 时只跑一次', async () => {
  const { impl, calls } = fakeRunCli([
    { code: 1, stdout: '', stderr: 'Authentication required', timedOut: false, spawnError: false },
  ]);
  const handlers = createHandlers({ env: { PILOTV_EXECUTOR_NO_FALLBACK: '1' }, runCliImpl: impl, ...noDesktop });
  const res = await handlers.workbuddy_execute({ prompt: 'x' });
  const payload = JSON.parse(res.content[0].text);
  assert.equal(payload.fallbackUsed, false);
  assert.equal(payload.attempts, 1);
  assert.equal(calls.length, 1);
});

test('execute: 无映射模型时不盲目回退', async () => {
  const { impl, calls } = fakeRunCli([
    { code: 1, stdout: '', stderr: 'some random failure', timedOut: false, spawnError: false },
  ]);
  const handlers = createHandlers({ env: {}, runCliImpl: impl });
  const res = await handlers.opencode_execute({ prompt: 'x', fallbackModel: 'Totally/Unknown-Model' });
  const payload = JSON.parse(res.content[0].text);
  assert.equal(payload.fallbackUsed, false);
  assert.ok(payload.diagnostics.note.includes('no model mapping'));
  assert.equal(calls.length, 1, '没有映射就不该发第二次');
});

/* ---------------------------------------------------------- 协议握手 */

async function rpc(server, message) {
  const lines = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
  try {
    await server(message);
  } finally {
    process.stdout.write = originalWrite;
  }
  return lines.filter((l) => l.trim()).map((l) => JSON.parse(l));
}

test('MCP 协议: initialize / ping / tools/list / tools/call / 未知方法', async () => {
  const server = createServer({
    env: {},
    runCliImpl: async () => ({ code: 0, stdout: 'OK', stderr: '', timedOut: false, spawnError: false }),
  });

  const init = (await rpc(server, { id: 1, method: 'initialize', params: { protocolVersion: '2025-01-01' } }))[0];
  assert.equal(init.result.protocolVersion, '2025-01-01');
  assert.equal(init.result.serverInfo.name, 'pilotv-executor');
  assert.ok(init.result.instructions.includes('delegate_task'));

  const ping = (await rpc(server, { id: 2, method: 'ping' }))[0];
  assert.deepEqual(ping.result, {});

  const list = (await rpc(server, { id: 3, method: 'tools/list' }))[0];
  assert.equal(list.result.tools.length, 4);

  const called = (await rpc(server, { id: 4, method: 'tools/call', params: { name: 'opencode_execute', arguments: { prompt: 'hi' } } }))[0];
  assert.equal(JSON.parse(called.result.content[0].text).ok, true);

  const unknown = (await rpc(server, { id: 5, method: 'no/such/method' }))[0];
  assert.equal(unknown.error.code, -32601);
});

test('MCP 协议: 无 id 的通知不回复', async () => {
  const server = createServer({ env: {} });
  const out = await rpc(server, { method: 'notifications/initialized' });
  assert.equal(out.length, 0);
});

/* ---------------------------------------------------------- 桌面版（ACP）路径 */

// WorkBuddy 优先走桌面版已登录的 CLI：独立 CLI 无法解密登录态，只会报
// "Authentication required"。这里用假的桌面实现验证三条关键行为：
//   1. 有桌面运行时就不 spawn 独立 CLI；
//   2. 第一次用工具自己的默认模型（不 pin 模型）；
//   3. 默认模型失败后才用 PilotV 映射的模型重试一次。

function fakeDesktop(script) {
  const calls = [];
  let i = 0;
  return {
    calls,
    impl: async (prompt, options) => {
      calls.push({ prompt, options });
      const item = script[Math.min(i, script.length - 1)];
      i += 1;
      return item;
    },
  };
}

const desktopRuntime = [{ endpoint: 'http://127.0.0.1:51357', password: 'x', sessionId: 's1', pid: 1, busy: false, writerOccupied: false }];

test('workbuddy: 有桌面运行时时不 spawn 独立 CLI，且不 pin 模型', async () => {
  const desk = fakeDesktop([{ text: 'DESKTOP-OUT', model: 'hy4flash-free', endpoint: 'http://127.0.0.1:51357', sessionId: 's1' }]);
  const cliCalls = [];
  const handlers = createHandlers({
    env: {},
    runCliImpl: async (...a) => { cliCalls.push(a); return { code: 0, stdout: 'CLI', stderr: '', timedOut: false, spawnError: false }; },
    desktopRunImpl: desk.impl,
    desktopRuntimesImpl: async () => desktopRuntime,
    desktopModelImpl: async () => ({ modelId: 'hy4flash-free', source: 'settings-user' }),
  });
  const res = await handlers.workbuddy_execute({ prompt: 'hi' });
  const payload = JSON.parse(res.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.output, 'DESKTOP-OUT');
  assert.equal(payload.model, 'hy4flash-free');
  assert.equal(payload.fallbackUsed, false);
  assert.equal(payload.diagnostics.transport, 'workbuddy-desktop-acp');
  assert.equal(cliCalls.length, 0, '不应 spawn 独立 CLI');
  assert.equal(desk.calls.length, 1);
  assert.equal(desk.calls[0].options.modelId, undefined, '第一次不应 pin 模型');
});

test('workbuddy: 默认模型失败后用 PilotV 映射模型重试一次', async () => {
  const desk = fakeDesktop([
    { text: '', error: 'Quota exceeded: 429 频率限制' },
    { text: 'FALLBACK-OUT', model: 'minimax-m3.1-flash', endpoint: 'http://127.0.0.1:51357', sessionId: 's2' },
  ]);
  const handlers = createHandlers({
    env: {},
    runCliImpl: async () => ({ code: 0, stdout: 'CLI', stderr: '', timedOut: false, spawnError: false }),
    desktopRunImpl: desk.impl,
    desktopRuntimesImpl: async () => desktopRuntime,
    desktopModelImpl: async () => ({ modelId: 'hy4flash-free', source: 'settings-user' }),
  });
  const res = await handlers.workbuddy_execute({ prompt: 'hi', fallbackModel: 'MiniMax/MiniMax-M3.1-Flash' });
  const payload = JSON.parse(res.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.output, 'FALLBACK-OUT');
  assert.equal(payload.fallbackUsed, true);
  assert.equal(payload.attempts, 2);
  assert.equal(payload.model, 'minimax-m3.1-flash');
  assert.equal(desk.calls[0].options.modelId, undefined, '第一次用工具默认模型');
  assert.equal(desk.calls[1].options.modelId, 'minimax-m3.1-flash', '第二次 pin 映射后的模型');
});

test('workbuddy: 两次都失败时返回 isError 并保留诊断', async () => {
  const desk = fakeDesktop([
    { text: '', error: 'boom 1' },
    { text: '', error: 'boom 2' },
  ]);
  const handlers = createHandlers({
    env: {},
    runCliImpl: async () => ({ code: 0, stdout: 'CLI', stderr: '', timedOut: false, spawnError: false }),
    desktopRunImpl: desk.impl,
    desktopRuntimesImpl: async () => desktopRuntime,
    desktopModelImpl: async () => ({ modelId: 'hy4flash-free', source: 'settings-user' }),
  });
  const res = await handlers.workbuddy_execute({ prompt: 'hi', fallbackModel: 'MiniMax/MiniMax-M3.1-Flash' });
  const payload = JSON.parse(res.content[0].text);
  assert.equal(payload.ok, false);
  assert.equal(res.isError, true);
  assert.equal(payload.attempts, 2);
  assert.equal(payload.attempts_detail.length, 2);
  assert.equal(payload.attempts_detail[1].error, 'boom 2');
});

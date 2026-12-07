#!/usr/bin/env node
/**
 * PilotV 成果台 MCP 侧车 —— stdio 传输，零外部依赖。
 *
 * 协议壳是手写的（约 80 行），不 import @modelcontextprotocol/sdk：
 *   官方市场里 567 个连接器都走 npm/pypi 单包分发，谁都不想再拖一棵依赖树。
 *   手写 JSON-RPC 的 stdio 帧格式就是「一行一个 JSON」，没有坑。
 *
 * 后端选择（关键设计）：
 *   优先连已经跑着的成果台（ARTIFACTS_API / PILOTV_ARTIFACTS_API 指定，
 *   或本机默认 8799）。连不上就在本进程内起一个内置后端（server/http.mjs），
 *   数据落在 PLUGIN_DATA。所以这个连接器装完就能用，不需要用户先装别的东西。
 *
 * 环境变量：
 *   ARTIFACTS_API / PILOTV_ARTIFACTS_API  已运行的成果台 REST 根（探测顺序在前）
 *   PILOTV_ARTIFACTS_PORT                 内置后端端口（默认 8799，占用则顺延）
 *   PILOTV_ARTIFACTS_DATA                 内置后端数据目录（默认 PLUGIN_DATA/data）
 *   PLUGIN_ROOT / PLUGIN_DATA             由 WorkBuddy 注入
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const SERVER_INFO = { name: 'pilotv-artifacts', version: '1.0.0' };
const PROTOCOL_FALLBACK = '2024-11-05';

/**
 * MCP Apps：工具声明 _meta.ui.resourceUri 后，宿主会把它当成「带界面的工具」，
 * 调用完在沙箱 webview 里渲染 resources/read 返回的 HTML。
 *
 * 这是第三方插件能在 WorkBuddy 界面里嵌自己页面的唯一入口：
 * 侧边栏常驻按钮不对外开放（扩展体系要腾讯 Ed25519 签名，
 * 首页卡片区只给应用内置的 marketplace）。
 */
const CONSOLE_URI = 'ui://pilotv/console';
const CONSOLE_MIME = 'text/html;profile=mcp-app';
const CONSOLE_UI_META = { ui: { resourceUri: CONSOLE_URI, visibility: ['model', 'app'] } };

/* ------------------------------------------------------------------ 工具面 */

export function toolManifest() {
  return [
    {
      name: 'publish_artifact',
      description:
        '把刚做完的交付物登记到成果台，让人能审阅并回批注。产出一件东西就立刻调用（页面/图片/视频/图纸/三维模型/文档）。'
        + '返回成果 id 和评审地址。',
      _meta: CONSOLE_UI_META,
      inputSchema: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['page', 'image', 'video', 'drawing', 'model3d', 'doc'],
            description: '交付物类型。',
          },
          title: { type: 'string', description: '给人看的简短标题。' },
          path: { type: 'string', description: '产出文件的绝对路径或项目相对路径。' },
          url: { type: 'string', description: '页面类成果的在线预览地址（如 dev server）。' },
          run_id: { type: 'string', description: '归属的运行/会话 id，便于追溯。' },
          parent_id: { type: 'string', description: '上一版的成果 id；标注会自动继承。' },
          project: { type: 'string', description: '项目标识，用来把多个任务的成果归到一处。' },
          notes: { type: 'string', description: '自由备注，存进 source.notes。' },
          agent: { type: 'string', description: '产出方名字（默认 workbuddy）。' },
        },
        required: ['kind', 'title', 'path'],
      },
    },
    {
      name: 'list_artifacts',
      description:
        '列出成果台里的成果，可按类型、状态、项目、关键词过滤。想知道「台里有什么/刚交付了哪些」时用它。',
      _meta: CONSOLE_UI_META,
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', description: '类型过滤：page/image/video/drawing/model3d/doc' },
          status: { type: 'string', description: '状态过滤：pending/ready/reviewing/approved/rework/rejected' },
          project: { type: 'string', description: '项目标识过滤。' },
          q: { type: 'string', description: '标题或文件名的关键词过滤。' },
          limit: { type: 'integer', minimum: 1, maximum: 200, description: '返回条数，默认 50。' },
        },
        required: [],
      },
    },
    {
      name: 'get_artifact',
      description:
        '取一件成果的完整信息，含状态、文件路径、是否有可显示的内容、标注列表。'
        + '「成果台里看不到它」时先用这个判断是显示问题还是文件真没了。',
      inputSchema: {
        type: 'object',
        properties: {
          artifact_id: { type: 'string', description: '成果 id。' },
        },
        required: ['artifact_id'],
      },
    },
    {
      name: 'get_artifact_text',
      description:
        '读取文本类成果（markdown/json/csv/html 等）的正文内容。'
        + '要让模型真正「读懂」一份文档而不是只看缩略图，就用这个。',
      inputSchema: {
        type: 'object',
        properties: {
          artifact_id: { type: 'string', description: '成果 id。' },
          max_chars: { type: 'integer', minimum: 100, maximum: 500000, description: '最多返回字符数，默认 200000。' },
        },
        required: ['artifact_id'],
      },
    },
    {
      name: 'get_artifact_feedback',
      description:
        '取人在某件成果上留的评审批注（坐标 + 文字）。改之前先调用它，然后带 parent_id 发布新版本，标注会自动继承。',
      inputSchema: {
        type: 'object',
        properties: {
          artifact_id: { type: 'string', description: 'publish_artifact 返回的成果 id。' },
          status: {
            type: 'string',
            enum: ['open', 'resolved', 'all'],
            description: '取哪类批注（默认 open = 还没处理的）。',
          },
        },
        required: ['artifact_id'],
      },
    },
    {
      name: 'wait_artifact_rework',
      description:
        '阻塞等待人把成果打回返工，然后返回待处理批注和评审地址。'
        + '交付一件很可能被审的东西之后立刻调用它 —— 这样不用等人来提醒你有反馈。',
      inputSchema: {
        type: 'object',
        properties: {
          artifact_id: { type: 'string', description: '盯哪一件成果。留空则等任意处于返工状态的成果。' },
          timeout: { type: 'number', description: '等待秒数，1-120（默认 25）。超时返回空，不报错。' },
        },
        required: [],
      },
    },
    {
      name: 'compare_artifact_versions',
      description:
        '比较版本链里的两个版本：哪些批注已解决、哪些还开着、哪些被丢掉，'
        + '以及正文文本的增删行数。用它确认返工真的落地了，再宣布完成。',
      inputSchema: {
        type: 'object',
        properties: {
          artifact_id: { type: 'string', description: '新版本的成果 id。' },
          from_id: { type: 'string', description: '旧版本的成果 id。默认取链上的上一个版本。' },
        },
        required: ['artifact_id'],
      },
    },
    {
      name: 'annotate_artifact',
      description:
        '在成果上留一条评审批注。人在网页上标注后，agent 可以用这个补充说明。',
      inputSchema: {
        type: 'object',
        properties: {
          artifact_id: { type: 'string', description: '成果 id。' },
          body: { type: 'string', description: '批注正文。' },
          severity: { type: 'string', enum: ['blocker', 'major', 'minor'], description: '严重程度，默认 minor。' },
          surface: { type: 'string', enum: ['image', 'page', 'model'], description: '标注落在哪种表面上，默认 image。' },
          author: { type: 'string', description: '批注人显示名，默认 human。' },
          anchor: { type: 'object', description: '锚点，例如 {"x":0.5,"y":0.3}。' },
        },
        required: ['artifact_id', 'body'],
      },
    },
  ];
}

/* ------------------------------------------------------------------ 后端 */

let apiBase = null;
let embedded = null;
let resolvedPort = null;

/** 实际端口：内置后端可能因为端口占用而顺延，review_url 必须用真实端口。 */
async function backendPort() {
  if (resolvedPort) return resolvedPort;
  try {
    const base = await ensureBackend();
    const m = /:(\d+)$/.exec(base || '');
    resolvedPort = m ? Number(m[1]) : Number(process.env.PILOTV_ARTIFACTS_PORT || 8799);
  } catch {
    resolvedPort = Number(process.env.PILOTV_ARTIFACTS_PORT || 8799);
  }
  return resolvedPort;
}

async function probe(base) {
  try {
    const ctl = AbortSignal.timeout(1200);
    const r = await fetch(`${base}/api/artifacts/health`, { signal: ctl });
    if (!r.ok) return false;
    const j = await r.json();
    return j && (j.ok === true || j.service);
  } catch {
    return false;
  }
}

/**
 * 后端选择策略（重要）：
 *
 * 默认**起内置后端**，不复用本机可能存在的 Python 版成果台。理由：
 *   1. 连接器装完必须自己能用 —— 不能假设用户机器上跑着别的服务；
 *   2. 复用别人的实例会让成果落到一个用户看不见的目录里，
 *      review_url 还会指向别人的端口，评审体验直接断掉；
 *   3. 内置后端的数据落在 PLUGIN_DATA，插件升级不丢。
 *
 * 只有显式设置 ARTIFACTS_API / PILOTV_ARTIFACTS_API 时才复用外部实例。
 */
async function ensureBackend() {
  if (apiBase) return apiBase;

  const explicit = process.env.ARTIFACTS_API || process.env.PILOTV_ARTIFACTS_API;
  if (explicit) {
    if (await probe(explicit)) {
      apiBase = explicit;
      process.stderr.write(`[pilotv-artifacts] 使用外部成果台 ${explicit}\n`);
      return apiBase;
    }
    throw new Error(`配置的成果台 ${explicit} 连不上：先启动它，或把 ARTIFACTS_API 指向正确地址`);
  }

  process.stderr.write('[pilotv-artifacts] 启动内置成果台\n');
  // Windows 上必须用 file:// URL：import('C:\\...') 会被 ESM loader 拒绝
  // （"Received protocol 'c:'"）。
  const mod = await import(pathToFileURL(path.join(HERE, 'http.mjs')).href);
  embedded = mod;

  // http.mjs 会在端口被占用时自动顺延，等它上报真实端口。
  // 不能盲目扫端口：同端口上可能跑着别的服务（比如本机的 Python 版成果台），
  // 认错了就会把成果写进一个用户看不见的目录。
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const port = typeof embedded.currentPort === 'function' ? embedded.currentPort() : null;
    if (port) {
      const cand = `http://127.0.0.1:${port}`;
      if (await probe(cand)) {
        const j = await fetch(`${cand}/api/artifacts/health`).then((r) => r.json()).catch(() => null);
        // 必须是**我们的**后端，不能误连到同端口的别的服务。
        if (j && j.service === 'pilotv-artifacts') { apiBase = cand; return apiBase; }
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (embedded?.currentPort) {
    apiBase = `http://127.0.0.1:${embedded.currentPort()}`;
    return apiBase;
  }
  throw new Error('内置成果台启动失败');
}

async function call(method, endpoint, body, { retryAux = false } = {}) {
  const base = await ensureBackend();
  const opt = { method, headers: {} };
  if (body !== undefined) {
    opt.headers['Content-Type'] = 'application/json';
    opt.body = JSON.stringify(body);
  }
  const r = await fetch(`${base}${endpoint}`, opt);
  const text = await r.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text.slice(0, 300) }; }
  if (!r.ok) {
    // Python 版成果台有「只收独立最终成果」过滤：网页的从属资源（.css/.woff）
    // 、缩略图、元素截图会被判成 aux 并 409 拒掉。用户明确调用 publish_artifact
    // 就是想发布这件东西 —— 所以自动补一个 deliverable="final" 重试一次，
    // 而不是把 409 原样甩给模型（模型只会看到「失败了」，不知道该怎么办）。
    if (r.status === 409 && retryAux && data && data.verdict === 'aux') {
      process.stderr.write(`[pilotv-artifacts] 后端判为 aux（${data.reason || ''}），按用户显式发布重试\n`);
      return call(method, endpoint, { ...body, deliverable: 'final' });
    }
    throw new Error(data.error || `成果台 API ${r.status}: ${endpoint}`);
  }
  return data;
}

/** 两套后端的列表键不一样：内置后端用 items，Python 版用 artifacts。 */
function listItems(out) {
  return out.items || out.artifacts || [];
}

/* ------------------------------------------------------------------ 工具实现 */

const text = (value) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
});
const fail = (message) => ({ content: [{ type: 'text', text: String(message) }], isError: true });

export function createHandlers() {
  return {
    async publish_artifact(args = {}) {
      if (!args.kind || !args.title || !args.path) return fail('publish_artifact 需要 kind / title / path');
      const out = await call('POST', '/api/artifacts', {
        kind: args.kind,
        title: args.title,
        path: args.path,
        url: args.url,
        run_id: args.run_id,
        parent_id: args.parent_id,
        project: args.project,
        notes: args.notes,
        agent: args.agent,
        deliverable: args.deliverable,
      }, { retryAux: true });
      const art = out.artifact || out.art || {};
      // Python 版把成果包在 artifact / art 里，内置后端直接返回成果对象。
      const id = out.id || art.id;
      return text({
        artifact_id: id,
        version: out.version || art.version,
        kind: art.kind || args.kind,
        status: out.status || art.status,
        displayable: art.displayable !== false,
        displayable_reason: art.displayable_reason || '',
        review_url: out.review_url || (id ? `http://127.0.0.1:${await backendPort()}/?id=${id}` : ''),
        hint: '把它给用户看，并说明可以在成果台上框选标注。',
      });
    },

    async list_artifacts(args = {}) {
      const qs = new URLSearchParams();
      if (args.kind) qs.set('kind', args.kind);
      if (args.status) qs.set('status', args.status);
      if (args.project) qs.set('project', args.project);
      if (args.q) qs.set('q', args.q);
      qs.set('limit', String(Math.min(Number(args.limit) || 50, 200)));
      const out = await call('GET', `/api/artifacts?${qs}`);
      const items = listItems(out).map((a) => ({
        id: a.id,
        title: a.title,
        kind: a.kind,
        status: a.status,
        version: a.version,
        file_name: a.file_name,
        mime: a.mime,
        size: a.size,
        project: a.project,
        ts: a.ts,
        displayable: a.displayable !== false,
        displayable_reason: a.displayable_reason || '',
      }));
      const hidden = items.filter((a) => !a.displayable).length;
      return text({
        total: out.total ?? items.length,
        returned: items.length,
        not_displayable: hidden,
        hint: hidden ? '有些成果在库里但没有可显示的文件内容，原因见 displayable_reason。' : '',
        items,
      });
    },

    async get_artifact(args = {}) {
      if (!args.artifact_id) return fail('get_artifact 需要 artifact_id');
      const out = await call('GET', `/api/artifacts/${encodeURIComponent(args.artifact_id)}`);
      const art = out.artifact || out.art || out;
      return text({
        ...art,
        hint: art.displayable === false
          ? `这份成果显示不出来：${art.displayable_reason || '文件内容缺失'}`
          : '内容可显示。文本类成果用 get_artifact_text 读正文。',
      });
    },

    async get_artifact_text(args = {}) {
      if (!args.artifact_id) return fail('get_artifact_text 需要 artifact_id');
      const max = Math.min(Number(args.max_chars) || 200000, 500000);
      const out = await call('GET', `/api/artifacts/${encodeURIComponent(args.artifact_id)}/text?max=${max}`);
      if (!out.available) return fail(out.reason || '这份成果的正文读不出来');
      return text({
        artifact_id: out.artifact_id,
        mime: out.mime,
        length: out.length,
        truncated: out.truncated,
        text: out.text,
      });
    },

    async get_artifact_feedback(args = {}) {
      if (!args.artifact_id) return fail('get_artifact_feedback 需要 artifact_id');
      const q = args.status && args.status !== 'all' ? `?status=${encodeURIComponent(args.status)}` : '';
      const fb = await call('GET', `/api/artifacts/${encodeURIComponent(args.artifact_id)}/feedback${q}`);
      return text({
        artifact_id: fb.artifact_id,
        version: fb.version,
        status: fb.status,
        count: fb.count,
        annotations: fb.annotations,
        hint: fb.count
          ? '改完后用 publish_artifact 传 parent_id 发布新版本，标注会自动继承并保持未解决。'
          : '没有待处理意见。',
      });
    },

    async wait_artifact_rework(args = {}) {
      const qs = new URLSearchParams();
      if (args.artifact_id) qs.set('aid', args.artifact_id);
      qs.set('timeout', String(Math.max(1, Math.min(Number(args.timeout) || 25, 120))));
      const out = await call('GET', `/api/artifacts/wait-rework?${qs}`);
      return text({
        woke: out.woke,
        rework: out.rework || [],
        hint: out.woke
          ? '有人提交了返工：按 feedback 里的意见改，然后 publish_artifact 传 parent_id 发新版本。'
          : '这段时间没人返工，继续干别的或交付下一件。',
      });
    },

    async compare_artifact_versions(args = {}) {
      if (!args.artifact_id) return fail('compare_artifact_versions 需要 artifact_id');
      const q = args.from_id ? `?from=${encodeURIComponent(args.from_id)}` : '';
      const out = await call('GET', `/api/artifacts/${encodeURIComponent(args.artifact_id)}/diff${q}`);
      const d = out.diff || {};
      return text({
        from: d.from,
        to: d.to,
        status_changed: d.status_changed,
        resolved: d.resolved || [],
        kept_open: d.kept_open || [],
        new_notes: d.new_notes || [],
        dropped_open: d.dropped_open || [],
        source_changed: !!(d.source && d.source.available),
        source_stats: d.source ? { added: d.source.added, removed: d.source.removed } : null,
        hint: (d.kept_open || []).length || (d.dropped_open || []).length
          ? '还有意见没解决，别急着交付。'
          : '这一版的意见都处理完了。',
      });
    },

    async annotate_artifact(args = {}) {
      if (!args.artifact_id || !args.body) return fail('annotate_artifact 需要 artifact_id 和 body');
      const out = await call('POST', `/api/artifacts/${encodeURIComponent(args.artifact_id)}/annotations`, {
        body: args.body,
        severity: args.severity || 'minor',
        surface: args.surface || 'image',
        author: args.author || 'human',
        anchor: args.anchor || {},
      });
      return text(out);
    },
  };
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

/** 取成果台界面 HTML，并把相对取数改指到 base（内嵌面板必需）。 */
async function readConsoleHtml(base) {
  if (typeof embedded?.renderConsole === 'function') {
    return embedded.renderConsole({ baseHref: base });
  }
  // 连的是外部成果台时拿不到它的模板，只能把它自己的页面抓回来再补一条 <base>。
  const html = await fetch(`${base}/`).then((r) => (r.ok ? r.text() : '')).catch(() => '');
  if (!html) throw new Error(`取不到成果台页面：${base}`);
  if (/<base\s/i.test(html)) return html;
  return html.replace(/<head([^>]*)>/i, `<head$1><base href="${base}/">`);
}

export function createServer() {
  const handlers = createHandlers();
  const tools = toolManifest();

  return async function handleMessage(message) {
    if (!message || typeof message !== 'object') return;
    const { id, method, params } = message;
    if (id === undefined || id === null) {
      if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
      return;
    }

    if (method === 'initialize') {
      reply(id, {
        protocolVersion: params?.protocolVersion || PROTOCOL_FALLBACK,
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false, subscribe: false },
        },
        serverInfo: SERVER_INFO,
        instructions:
          'PilotV 成果台：登记交付物、读取正文、收取评审批注并闭环返工。'
          + '做完一件东西立刻 publish_artifact；人审完之后用 get_artifact_feedback 取意见、'
          + 'wait_artifact_rework 等返工派发；改完带 parent_id 发新版本，标注自动继承。'
          + 'publish_artifact 与 list_artifacts 带界面：调用后成果台面板会直接嵌进对话。'
          + '用户说「打开成果台/看看台里有什么」时，调不带参数的 list_artifacts，不要让他自己去开浏览器。',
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
        // 工具异常也要变成可读的工具错误，不能把进程打挂。
        reply(id, fail(`${name} 失败：${error?.message || error}`));
      }
      return;
    }
    if (method === 'resources/list') {
      reply(id, {
        resources: [{
          uri: CONSOLE_URI,
          name: 'pilotv-console',
          title: 'PilotV 成果台',
          description: '成果台网页界面：列表、预览、标注。',
          mimeType: CONSOLE_MIME,
        }],
      });
      return;
    }
    if (method === 'resources/read') {
      const uri = params?.uri;
      if (uri !== CONSOLE_URI) { replyError(id, -32602, `unknown resource: ${uri}`); return; }
      try {
        const base = await ensureBackend();
        const html = await readConsoleHtml(base);
        reply(id, {
          contents: [{
            uri,
            mimeType: CONSOLE_MIME,
            text: html,
            // CSP 必须放行成果台的源：面板的文档源是宿主网关，
            // 取数/缩略图都指向 127.0.0.1:<port>，属跨源。
            _meta: { ui: { csp: { connectDomains: [base], resourceDomains: [base] } } },
          }],
        });
      } catch (error) {
        replyError(id, -32000, `读取成果台界面失败：${error?.message || error}`);
      }
      return;
    }
    if (method === 'prompts/list') { reply(id, { prompts: [] }); return; }
    replyError(id, -32601, `method not found: ${method}`);
  };
}

export function serve({ input = process.stdin } = {}) {
  const handleMessage = createServer();
  let buffer = '';
  // 串行处理：保证响应顺序，也避免同一会话里两个 publish 并发改库。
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
        process.stderr.write(`[pilotv-artifacts] handler error: ${error?.stack || error}\n`);
      });
    }
  });
  input.on('end', () => { chain.then(() => process.exit(0), () => process.exit(0)); });
}

/* ------------------------------------------------------------------ 入口 */

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  serve();
}

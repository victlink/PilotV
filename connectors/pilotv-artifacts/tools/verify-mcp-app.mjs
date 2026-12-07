#!/usr/bin/env node
/**
 * 验证 MCP Apps 链路（不依赖 WorkBuddy UI）。
 *
 * 宿主侧对 MCP App 的处理顺序（从 app.asar 读出）：
 *   1. initialize 时客户端声明扩展 io.modelcontextprotocol/ui
 *   2. tools/list 里带 _meta.ui.resourceUri 的工具被 classifyMcpTool 标成 isApp
 *   3. resources/read(uri) → pickHtmlContent 取第一条 text 非空的 content
 *   4. extractResourceUiMetadata 读 content._meta.ui → buildCsp 生成 CSP
 *   5. 页面挂在 <host>/mcp-apps/<id>/app.html 的沙箱 webview 里
 *
 * 所以这里逐条对照验：
 *   - 工具确实带 _meta.ui.resourceUri
 *   - resources/list / resources/read 给得出 HTML
 *   - HTML 里有 <base href="http://127.0.0.1:PORT/">（否则相对取数会打到宿主网关）
 *   - _meta.ui.csp 放行了成果台源
 *   - 成果台确实带 CORS 头（跨源取数不白屏）
 *   - 页面里的取数端点真能返回数据
 *
 * 用法：node tools/verify-mcp-app.mjs
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const ROOT = path.resolve(import.meta.dirname, '..');
const ENTRY = path.join(ROOT, 'server', 'mcp-stdio.mjs');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  —— ${detail}` : ''}`);
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilotv-app-'));

const child = spawn(process.execPath, [ENTRY], {
  cwd: ROOT,
  env: { ...process.env, PILOTV_ARTIFACTS_DATA: dataDir, NODE_NO_WARNINGS: '1' },
  stdio: ['pipe', 'pipe', 'pipe'],
});

let buf = '';
const pending = new Map();
const stderrLog = [];
child.stderr.on('data', (d) => stderrLog.push(String(d).trim()));
child.stdout.on('data', (chunk) => {
  buf += String(chunk);
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    const w = pending.get(msg.id);
    if (w) { pending.delete(msg.id); w(msg); }
  }
});

let seq = 0;
function rpc(method, params, timeoutMs = 20000) {
  return new Promise((res, rej) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); rej(new Error(`${method} 超时`)); }, timeoutMs);
    pending.set(id, (m) => { clearTimeout(timer); res(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

async function main() {
  /* 1. 握手：客户端按宿主实现声明 ui 扩展 */
  const init = await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
    clientInfo: { name: 'verify-mcp-app', version: '0.0.0' },
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const caps = init.result?.capabilities || {};
  check('initialize 声明了 resources 能力', !!caps.resources, JSON.stringify(caps.resources || null));

  /* 2. 工具面：必须有工具带 _meta.ui.resourceUri */
  const tl = await rpc('tools/list', {});
  const tools = tl.result?.tools || [];
  const appTools = tools.filter((t) => t?._meta?.ui?.resourceUri || t?._meta?.['ui/resourceUri']);
  check('存在带 _meta.ui.resourceUri 的工具', appTools.length > 0,
    appTools.map((t) => `${t.name} → ${t._meta.ui?.resourceUri || t._meta['ui/resourceUri']}`).join('; ') || '无');

  const uri = appTools[0]?._meta?.ui?.resourceUri || appTools[0]?._meta?.['ui/resourceUri'];
  if (!uri) return done();

  /* 3. resources/list 要能列出同一个 uri */
  const rl = await rpc('resources/list', {});
  const res0 = (rl.result?.resources || []).find((r) => r.uri === uri);
  check('resources/list 列出了该 uri', !!res0, res0 ? `mimeType=${res0.mimeType}` : '未找到');
  check('资源 mimeType 是 mcp-app', res0?.mimeType === 'text/html;profile=mcp-app', String(res0?.mimeType));

  /* 4. resources/read 给出 HTML + ui 元数据 */
  const rr = await rpc('resources/read', { uri });
  const contents = rr.result?.contents || [];
  const htmlContent = contents.find((c) => typeof c.text === 'string' && c.text.length > 0);
  check('resources/read 返回非空 text', !!htmlContent, htmlContent ? `${htmlContent.text.length} 字符` : '空');

  const uiMeta = contents.map((c) => c._meta?.ui).find((x) => x && typeof x === 'object');
  check('content 带 _meta.ui', !!uiMeta, JSON.stringify(uiMeta || null));

  const html = htmlContent?.text || '';
  const baseMatch = html.match(/<base href="(http:\/\/127\.0\.0\.1:\d+)\/">/);
  check('HTML 注入了 <base href>', !!baseMatch, baseMatch ? baseMatch[1] : '没有 <base>');

  const base = baseMatch?.[1];
  if (!base) return done();

  const domains = [...(uiMeta?.csp?.connectDomains || []), ...(uiMeta?.csp?.resourceDomains || [])];
  check('CSP 放行了成果台源', domains.includes(base), domains.join(',') || '空');

  /* 5. 成果台真的可跨源取数 */
  const health = await fetch(`${base}/api/artifacts/health`).catch(() => null);
  const acao = health?.headers.get('access-control-allow-origin');
  check('健康接口可达', !!health?.ok, health ? `HTTP ${health.status}` : '不可达');
  check('接口带 CORS 放行头', acao === '*', String(acao));

  const list = await fetch(`${base}/api/artifacts?limit=1`).then((r) => r.json()).catch(() => null);
  check('列表接口在跨源下能返回数据', Array.isArray(list?.items), list ? `items=${list.items.length}, total=${list.total}` : '失败');

  const opt = await fetch(`${base}/api/artifacts`, { method: 'OPTIONS' }).catch(() => null);
  check('OPTIONS 预检通过', opt?.status === 204, opt ? `HTTP ${opt.status}` : '失败');

  /* 6. 页面本身：不能残留绝对/相对混用的取数 */
  check('HTML 里取数是相对路径（由 <base> 改指）', html.includes("api('/api/artifacts?'"), 'api(/api/artifacts?) 存在');

  done();
}

function done() {
  try { child.kill(); } catch {}
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  const bad = results.filter((r) => !r.ok);
  if (bad.length) {
    console.log('\n宿主 stderr：');
    for (const l of stderrLog.slice(-15)) console.log('  ' + l);
  }
  console.log(`\n=== ${results.length - bad.length}/${results.length} 通过 ===`);
  if (bad.length) {
    console.log('失败项：');
    for (const b of bad) console.log(` - ${b.name}${b.detail ? `：${b.detail}` : ''}`);
  }
  process.exitCode = bad.length ? 1 : 0;
}

main().catch((e) => {
  console.error('验证异常：', e);
  try { child.kill(); } catch {}
  process.exitCode = 1;
});

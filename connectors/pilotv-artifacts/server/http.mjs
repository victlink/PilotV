/**
 * 成果台 HTTP 后端 —— 零外部依赖，只用 node 内置模块。
 *
 * 为什么要自带后端，而不是让用户先装 Python 版成果台：
 *   官方市场的连接器都是「装完即用」。如果 mcp.json 指向 127.0.0.1:8799，
 *   别人的机器上根本没有这个服务，连接器就是死的。
 *   所以这里内嵌一个最小成果台：REST API + 一个能看图/看模型/看文本的页面。
 *
 * 端口策略：
 *   默认 8799，和现有 Python 成果台同端口 —— 如果那个已经在跑，本进程自动让位
 *   （检测到端口占用就换 8798/8797…）。这样本机的老成果台不会被破坏，
 *   而新装的人拿到的是 8799。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ArtifactStore, guessMime, isTextual } from './store.mjs';
import { makeThumb, placeholderSvg } from './thumb.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PILOTV_ARTIFACTS_PORT || 8799);
const HOST = process.env.PILOTV_ARTIFACTS_HOST || '127.0.0.1';
const DATA_DIR = process.env.PILOTV_ARTIFACTS_DATA
  || path.join(process.env.PLUGIN_DATA || path.join(process.env.HOME || process.cwd(), '.pilotv-artifacts'), 'data');
const THUMBS_DIR = path.join(DATA_DIR, 'thumbs');

const store = new ArtifactStore(DATA_DIR);

/* ------------------------------------------------------------------ 工具 */

const CORS_HEADERS = {
  // 内嵌到 WorkBuddy 的 MCP App 面板时，页面来自宿主网关（另一个端口），
  // 取数就成了跨源请求。这里统一放行，否则面板会白屏。
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization',
};

function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body, null, 2);
  res.writeHead(status, {
    ...CORS_HEADERS,
    'Content-Type': typeof body === 'object' && !Buffer.isBuffer(body) ? 'application/json; charset=utf-8' : 'application/octet-stream',
    'Content-Length': Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function readBody(req, limitBytes = 512 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw new Error('请求体不是合法 JSON'); }
}

/* ------------------------------------------------------------- 静态页面 */

/**
 * 成果台页面。
 *
 * baseHref 非空时注入 <base href="http://127.0.0.1:PORT/">：
 * 页面里所有取数都是相对地址（/api/... 、thumb_url、raw_url），
 * 嵌进 WorkBuddy 的 MCP App 面板后文档来源变成宿主网关，
 * 相对地址会打到宿主上而不是成果台。一条 <base> 就能把这些
 * 全部改指本地端口，不用逐个拼绝对地址。
 */
function renderConsole({ baseHref = '' } = {}) {
  const baseTag = baseHref ? `<base href="${String(baseHref).replace(/"/g, '&quot;')}/">\n` : '';
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
${baseTag}<meta name="viewport" content="width=device-width,initial-scale=1">
<title>PilotV 成果台</title>
<style>
:root{--bg:#f7f8fa;--card:#fff;--line:#e4e6eb;--fg:#1f2329;--muted:#8a9099;--acc:#2f6bff;--warn:#d9453d}
*{box-sizing:border-box}
body{margin:0;font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--fg)}
header{padding:14px 20px;background:var(--card);border-bottom:1px solid var(--line);display:flex;align-items:center;gap:14px;position:sticky;top:0;z-index:10}
h1{font-size:16px;margin:0;font-weight:600}
.stat{color:var(--muted);font-size:12px}
main{display:grid;grid-template-columns:minmax(320px,420px) 1fr;height:calc(100vh - 57px)}
#list{overflow:auto;border-right:1px solid var(--line);background:var(--card)}
#stage{overflow:auto;padding:20px}
.item{padding:10px 16px;border-bottom:1px solid var(--line);cursor:pointer;display:flex;gap:10px;align-items:center}
.item:hover{background:#f0f4ff}
.item.on{background:#e8efff}
.thumb{width:40px;height:40px;border-radius:6px;background:#eceef1;display:flex;align-items:center;justify-content:center;font-size:16px;flex:none;overflow:hidden}
.thumb img{width:100%;height:100%;object-fit:cover}
.it{min-width:0}
.t{font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.s{font-size:11px;color:var(--muted)}
.tag{display:inline-block;font-size:10px;padding:1px 6px;border-radius:4px;background:#eef1f6;color:#5a6270;margin-right:6px}
.tag.pending{background:#fff3e0;color:#b36b00}.tag.rework{background:#ffeceb;color:var(--warn)}.tag.approved{background:#e8f7ee;color:#1a7f4b}
.box{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin-bottom:14px}
.box h2{font-size:13px;margin:0 0 10px;color:var(--muted);font-weight:600;text-transform:uppercase;letter-spacing:.4px}
.pre{white-space:pre-wrap;word-break:break-word;font:12px/1.7 ui-monospace,Consolas,monospace;background:#fafbfc;border:1px solid var(--line);border-radius:8px;padding:12px;max-height:56vh;overflow:auto}
img.full{max-width:100%;border-radius:8px;border:1px solid var(--line)}
.empty{color:var(--muted);text-align:center;padding:60px 20px}
.bar{display:flex;gap:8px;align-items:center;margin-bottom:12px;flex-wrap:wrap}
select,input{font:inherit;padding:5px 9px;border:1px solid var(--line);border-radius:7px;background:var(--card);color:var(--fg)}
a.btn{display:inline-block;padding:5px 11px;border:1px solid var(--line);border-radius:7px;text-decoration:none;color:var(--fg);background:var(--card);font-size:12px}
a.btn:hover{border-color:var(--acc);color:var(--acc)}
</style>
</head>
<body>
<header>
  <h1>PilotV 成果台</h1>
  <span class="stat" id="stat">加载中…</span>
  <span style="flex:1"></span>
  <select id="kind"><option value="">全部类型</option></select>
  <select id="status"><option value="">全部状态</option></select>
  <input id="q" placeholder="搜索标题…">
</header>
<main>
  <div id="list"></div>
  <div id="stage"><div class="empty">从左边选一件成果</div></div>
</main>
<script>
const KIND_ICON={page:'🌐',image:'🖼',video:'🎬',drawing:'📐',model3d:'🧊',doc:'📄'};
const KINDS=['page','image','video','drawing','model3d','doc'];
const STATUSES=['pending','ready','reviewing','approved','rework','rejected'];
let cur=null, listData=[];
const $=s=>document.querySelector(s);
for(const k of KINDS){const o=document.createElement('option');o.value=k;o.textContent=k;$('#kind').append(o)}
for(const s of STATUSES){const o=document.createElement('option');o.value=s;o.textContent=s;$('#status').append(o)}

async function api(u){const r=await fetch(u);if(!r.ok)throw new Error(u+' → '+r.status);return r.json()}

async function load(){
  const p=new URLSearchParams();
  if($('#kind').value)p.set('kind',$('#kind').value);
  if($('#status').value)p.set('status',$('#status').value);
  if($('#q').value)p.set('q',$('#q').value);
  p.set('limit','200');
  const d=await api('/api/artifacts?'+p);
  listData=d.items||[];
  $('#stat').textContent=(d.total||0)+' 件成果';
  renderList();
  if(cur){const still=listData.find(a=>a.id===cur);if(still)show(still);else cur=null}
}
function renderList(){
  const el=$('#list');
  if(!listData.length){el.innerHTML='<div class="empty">还没有成果</div>';return}
  el.innerHTML=listData.map(a=>{
    // 缩略图端点自己决定给真图还是占位图，所以这里一律用 <img>：
    // 用 a.thumb_path 判断会让「还没物化缩略图」的成果永远显示成 emoji，
    // 列表看上去就是一列一模一样的灰块，分不清哪件是哪件。
    const th='<img src="'+a.urls.thumb+'" alt="" loading="lazy">';
    return '<div class="item'+(cur===a.id?' on':'')+'" data-id="'+a.id+'">'
      +'<div class="thumb">'+th+'</div>'
      +'<div class="it"><div class="t">'+esc(a.title)+'</div>'
      +'<div class="s"><span class="tag '+a.status+'">'+a.status+'</span>'+esc(a.file_name||a.kind)+'</div></div></div>';
  }).join('');
  el.querySelectorAll('.item').forEach(n=>n.onclick=()=>show(listData.find(a=>a.id===n.dataset.id)));
}
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))}

async function show(a){
  cur=a.id; renderList();
  const stage=$('#stage');
  if(a.displayable===false){
    stage.innerHTML='<div class="box"><h2>无法显示</h2><p>'+esc(a.displayable_reason||'文件内容缺失')+'</p>'
      +(a.source&&a.source.path?'<p class="s">来源：'+esc(a.source.path)+'</p>':'')+'</div>';
    return;
  }
  let body='';
  if(a.kind==='model3d'){
    body='<div class="box"><h2>三维模型</h2><p class="s">'+esc(a.file_name)+' · '+esc(a.mime)+' · '+a.size+' 字节</p>'
      +'<p><a class="btn" href="'+a.urls.viewer+'" target="_blank">打开 3D 预览</a> '
      +'<a class="btn" href="'+a.urls.raw+'" download>下载原文件</a></p></div>';
  }else if(a.kind==='image'||a.kind==='drawing'){
    body='<div class="box"><h2>预览</h2><img class="full" src="'+a.urls.raw+'" alt="'+esc(a.title)+'">'
      +'<p><a class="btn" href="'+a.urls.raw+'" target="_blank">原图</a> <a class="btn" href="'+a.urls.raw+'" download>下载</a></p></div>';
  }else if(a.kind==='page'){
    body='<div class="box"><h2>网页</h2><p><a class="btn" href="'+a.urls.raw+'" target="_blank">在新标签打开</a></p>'
      +(a.html_url?'<p><a class="btn" href="'+a.html_url+'" target="_blank">在线地址</a></p>':'')+'</div>';
  }else if(a.kind==='video'){
    body='<div class="box"><h2>视频</h2><video class="full" controls src="'+a.urls.raw+'"></video></div>';
  }else{
    body='<div class="box"><h2>正文</h2><div class="pre" id="txt">读取中…</div></div>';
  }
  stage.innerHTML='<div class="bar"><b>'+esc(a.title)+'</b><span class="tag '+a.status+'">'+a.status+'</span>'
    +'<span class="tag">'+a.kind+'</span><span class="s">'+esc(a.file_name||'')+'</span><span style="flex:1"></span>'
    +'<a class="btn" href="'+a.urls.raw+'" download>下载</a></div>'+body;
  if(a.kind==='doc'){
    try{const t=await api(a.urls.text);$('#txt').textContent=t.available?t.text:('（'+t.reason+'）')}
    catch(e){$('#txt').textContent='读取失败：'+e.message}
  }
  try{
    const fb=await api('/api/artifacts/'+a.id+'/feedback');
    if(fb.count){stage.insertAdjacentHTML('beforeend','<div class="box"><h2>评审意见（'+fb.count+'）</h2><div class="pre">'
      +fb.annotations.map(x=>'['+x.severity+'] '+esc(x.body)).join('\\n')+'</div></div>')}
  }catch(e){}
}
['kind','status'].forEach(id=>$('#'+id).onchange=load);
let tmr;$('#q').oninput=()=>{clearTimeout(tmr);tmr=setTimeout(load,250)};
load();
</script>
</body></html>`;
}

/* ------------------------------------------------------------------ 路由 */

const routes = [];
function route(method, pattern, handler) { routes.push({ method, pattern, handler }); }

/** 把 /api/artifacts/:id/feedback 编成正则，参数落在 params 里。 */
function compile(pattern) {
  const keys = [];
  const rx = pattern.replace(/:([A-Za-z_]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; });
  return { rx: new RegExp(`^${rx}$`), keys };
}

route('GET', '/api/artifacts/health', async () => ({
  ok: true,
  service: 'pilotv-artifacts',
  data_dir: DATA_DIR,
  stats: store.stats(),
}));

route('GET', '/api/artifacts', async (req, res, params, url) => {
  const q = url.searchParams;
  return store.list({
    kind: q.get('kind') || undefined,
    status: q.get('status') || undefined,
    project: q.get('project') || undefined,
    q: q.get('q') || undefined,
    limit: Number(q.get('limit')) || 100,
    offset: Number(q.get('offset')) || 0,
  });
});

route('POST', '/api/artifacts', async (req) => {
  const body = await readJson(req);
  const art = store.create(body);
  return { id: art.id, version: art.version, status: art.status, artifact: art, review_url: `http://${HOST}:${PORT}/?id=${art.id}` };
});

// ⚠️ 静态路径必须注册在 /api/artifacts/:id 之前。
// 路由按注册顺序首次匹配：wait-rework 排在 :id 后面的话，
// 「wait-rework」会被当成成果 id，接口直接报「成果不存在」。
route('GET', '/api/artifacts/wait-rework', async (req, res, params, url) => {
  const aid = url.searchParams.get('aid');
  const timeout = Number(url.searchParams.get('timeout')) || 25;
  return await store.waitRework(aid, timeout);
});

route('GET', '/api/artifacts/:id', async (req, res, params) => {
  const art = store.get(params.id, { withAnnotations: true });
  if (!art) { const e = new Error('成果不存在'); e.statusCode = 404; throw e; }
  return art;
});

route('GET', '/api/artifacts/:id/feedback', async (req, res, params, url) => {
  const status = url.searchParams.get('status');
  const art = store.get(params.id);
  if (!art) { const e = new Error('成果不存在'); e.statusCode = 404; throw e; }
  const annotations = store.annotationsFor(params.id, status && status !== 'all' ? status : null);
  return {
    artifact_id: params.id,
    version: art.version,
    status: art.status,
    count: annotations.filter((a) => a.status === 'open').length,
    annotations,
  };
});

route('POST', '/api/artifacts/:id/annotations', async (req, res, params) => {
  const body = await readJson(req);
  return store.addAnnotation(params.id, body);
});

route('POST', '/api/artifacts/:id/status', async (req, res, params) => {
  const body = await readJson(req);
  return store.setStatus(params.id, body.status, { actor: body.actor, note: body.note });
});

route('POST', '/api/artifacts/:id/dispatch', async (req, res, params) => {
  const body = await readJson(req);
  return store.dispatch(params.id, body);
});

route('GET', '/api/artifacts/:id/chain', async (req, res, params) => store.chain(params.id));

route('GET', '/api/artifacts/:id/diff', async (req, res, params, url) => {
  const from = url.searchParams.get('from');
  return store.diff(params.id, from || undefined);
});

route('GET', '/api/artifacts/:id/audit', async (req, res, params) => ({ items: store.auditTrail(params.id) }));

route('GET', '/api/artifacts/:id/text', async (req, res, params) => {
  const max = Number(new URL(req.url, 'http://x').searchParams.get('max') || 200000);
  return store.readText(params.id, max);
});

route('GET', '/api/artifacts/:id/raw', async (req, res, params) => {
  const art = store.get(params.id);
  if (!art) { const e = new Error('成果不存在'); e.statusCode = 404; throw e; }
  if (!art.stored_path || !fs.existsSync(art.stored_path)) {
    const e = new Error(art.displayable_reason || '文件不存在'); e.statusCode = 404; throw e;
  }
  const buf = fs.readFileSync(art.stored_path);
  send(res, 200, buf, {
    'Content-Type': art.mime || guessMime(art.stored_path),
    'Content-Disposition': `inline; filename="${encodeURIComponent(art.file_name || 'file')}"`,
  });
  return null;
});

route('GET', '/api/artifacts/:id/thumb', async (req, res, params) => {
  const art = store.get(params.id);
  if (!art) { const e = new Error('成果不存在'); e.statusCode = 404; throw e; }

  // 真缩略图优先：PNG 走纯 JS 解码缩放，SVG 直接用原文件。
  // 列表里一列一模一样的灰块，用户根本分不清哪件是哪件 ——
  // 这正是「成果台看起来只显示一部分」的观感来源之一。
  try {
    const made = makeThumb({ art, thumbsDir: THUMBS_DIR });
    if (made && fs.existsSync(made.path)) {
      send(res, 200, fs.readFileSync(made.path), { 'Content-Type': made.mime, 'Cache-Control': 'public, max-age=3600' });
      return null;
    }
  } catch (err) {
    console.error('[pilotv-artifacts] 缩略图生成失败：', err.message);
  }

  // 退不出来的类型给一张带标题的占位图：至少能认出是什么。
  send(res, 200, placeholderSvg(art.kind, art.file_name || art.title), {
    'Content-Type': 'image/svg+xml; charset=utf-8',
    'Cache-Control': 'public, max-age=60',
  });
  return null;
});

route('GET', '/api/artifacts/:id/viewer', async (req, res, params) => {
  const art = store.get(params.id);
  if (!art) { const e = new Error('成果不存在'); e.statusCode = 404; throw e; }
  const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>${art.title}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#12141a;color:#e6e8eb;font:14px/1.7 -apple-system,"PingFang SC",sans-serif}
.box{text-align:center;max-width:560px;padding:32px}h1{font-size:17px;margin:0 0 10px}a{color:#7aa2ff}</style></head>
<body><div class="box"><h1>${escapeHtml(art.title)}</h1>
<p>这是 ${escapeHtml(art.kind)} 类成果（${escapeHtml(art.mime || '')}）。</p>
<p>内嵌成果台不自带 WebGL 三维渲染器，三维预览需要下载文件用专业工具打开。</p>
<p><a href="/api/artifacts/${art.id}/raw" download>下载原文件（${art.file_name || ''}）</a></p></div></body></html>`;
  send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8' });
  return null;
});

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ------------------------------------------------------------------ 服务 */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);

  if (req.method === 'OPTIONS') { send(res, 204, ''); return; }

  if (pathname === '/' || pathname === '/index.html') {
    send(res, 200, renderConsole(), { 'Content-Type': 'text/html; charset=utf-8' });
    return;
  }

  for (const r of routes) {
    if (r.method !== req.method) continue;
    const { rx, keys } = compile(r.pattern);
    const m = rx.exec(pathname);
    if (!m) continue;
    const params = {};
    keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
    try {
      const out = await r.handler(req, res, params, url);
      if (out !== null && out !== undefined) send(res, 200, out);
      return;
    } catch (err) {
      const code = err.statusCode || 400;
      send(res, code, { error: String(err.message || err) });
      return;
    }
  }
  send(res, 404, { error: `没有这个接口：${pathname}` });
});

/**
 * 端口被占用就顺延：本机已有的 Python 成果台还在 8799，不该被顶掉。
 *
 * 注意：这里必须用 server.on + 手动 removeListener，而不是 once。
 * once 的回调在递归重试时会先把监听器摘掉，导致「监听器还没挂上、
 * listen() 的 EADDRINUSE 已经抛出」——错误没人接，进程静默挂在错误状态，
 * 端口号还报成 8799（其实压根没绑上）。
 */
/**
 * 端口选择：先用探测的方式挑一个**没人用**的端口。
 *
 * 为什么不能直接 listen 再靠 EADDRINUSE 兜底：
 *   Windows 上 `0.0.0.0:8799`（本机 Python 版成果台）和 `127.0.0.1:8799`
 *   可以同时绑定 —— Node 不会抛 EADDRINUSE，但两个服务抢同一个端口号，
 *   连 127.0.0.1 时谁赢取决于谁绑得更具体。用户会看到「成果台一会儿有数据
 *   一会儿没数据」，极难排查。
 *   Linux/macOS 上则会正常报 EADDRINUSE，行为还不一致。
 *
 * 所以监听前先主动问一句：这个端口上有人吗？有人就换下一个。
 */
async function portIsTaken(port) {
  try {
    const ctl = AbortSignal.timeout(800);
    const r = await fetch(`http://127.0.0.1:${port}/api/artifacts/health`, { signal: ctl });
    if (r.ok) {
      const j = await r.json().catch(() => null);
      // 是我们自己的服务（热重载/重复导入）就不算占用。
      return !(j && j.service === 'pilotv-artifacts');
    }
    // 有响应但不是我们的健康接口：端口上确实有别人，照样算占用。
    // 早先这里写成 `if (!r.ok) return false`，把 404/500 的端口判成空闲，
    // 结果 listen 时抛 EADDRINUSE，托盘直崩。
    return true;
  } catch {
    // 连不上不代表没人占用：可能是别的协议在监听。所以再探一次通用 HTTP。
    try {
      const ctl = AbortSignal.timeout(500);
      await fetch(`http://127.0.0.1:${port}/`, { signal: ctl });
      return true;
    } catch {
      return false;
    }
  }
}

async function pickPort(start) {
  for (let p = start; p < start + 20; p += 1) {
    if (!(await portIsTaken(p))) return p;
    console.error(`[pilotv-artifacts] 端口 ${p} 已被占用，换下一个`);
  }
  return start;
}

let boundPort = PORT;
let settling = false;
let retries = 0;

function onError(err) {
  if (settling) return;
  if (err.code === 'EADDRINUSE' && retries < 20) {
    retries += 1;
    settling = true;
    // 关键：**不能**摘掉 onError 再重试。
    // 摘了之后下一次 listen 的 EADDRINUSE 没人接，Node 直接抛未捕获
    // 'error' 事件把进程打挂 —— 表现就是「成果台时好时坏、面板偶发白屏」。
    console.error(`[pilotv-artifacts] 端口 ${boundPort} 被占用，改用 ${boundPort + 1}`);
    boundPort += 1;
    server.listen(boundPort, HOST);
    settling = false;
    return;
  }
  console.error('[pilotv-artifacts] 启动失败：', err);
  process.exit(1);
}

function onListening() {
  console.error(`[pilotv-artifacts] 成果台已启动 http://${HOST}:${boundPort}（数据目录 ${DATA_DIR}）`);
}

server.on('error', onError);
server.on('listening', onListening);

const chosen = await pickPort(PORT);
boundPort = chosen;
server.listen(chosen, HOST);

export { server, store, PORT, HOST, renderConsole };
export function currentPort() { return boundPort; }
/** 成果台的绝对根地址，内嵌面板把相对取数改指它。 */
export function apiBaseUrl() { return `http://${HOST}:${boundPort}`; }

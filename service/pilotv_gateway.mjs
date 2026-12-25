// PilotV 网关：把「同一个前端」接到任意一台 PilotV 后端。
//
// 为什么需要它：官方前端的 REST 与 WebSocket 全部走同源相对路径
// （/api、/ws、/shell、/memory-dashboard），所以只要把这些前缀转发到
// 目标机器，浏览器里看到的仍然是 PilotV 自己的页面，数据却来自那台机器。
// 设备切换只改一个 Cookie，不需要重新构建或重新部署前端。
//
// 允许转发的目标仅来自 devices.json 与环境变量，浏览器无法自带任意地址，
// 因此这不是一个开放代理。

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { decideUnknownDevice, syncDeviceManifestSync } from './deviceManifest.mjs';
import { renderPairPage } from './pairPage.mjs';
import {
  DeviceRegistry,
  isSameOrigin,
  normalizeDeviceName,
  validateDeviceTarget,
} from './device_registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

export const DEVICE_COOKIE = 'pdv_backend';
/**
 * 逐请求指定设备。Cookie 是整个浏览器共享的，两个标签页各连一台设备时必然打架；
 * 前端给每个请求都带上这个头，就能在不动 Cookie 的前提下把各标签页分开。
 */
export const DEVICE_HEADER = 'x-pilotv-device';

/** 只允许 http/https 的 origin，去掉路径、凭据和尾斜杠；不合法返回 null。 */
export function normalizeOrigin(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let url;
  try { url = new URL(value.trim()); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname) return null;
  return url.origin;
}

/** 把 name 变成 URL 友好的短标识：marc-linux-pc → marc-linux-pc。 */
export function slugify(name) {
  return String(name || '').trim().toLowerCase()
    .replace(/[^a-z0-9一-龥]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

/**
 * 解析 ?d=。同时接受完整 origin 和 devices.json 里的设备短标识，
 * 两种写法都只在已知设备清单内解析，解析不出来就交给默认后端。
 */
export function resolveDeviceParam(raw, devices) {
  if (!raw) return { origin: null, reason: null };
  const direct = normalizeOrigin(raw);
  if (direct) {
    const known = devices.find(device => device.origin === direct);
    return known ? { origin: direct, device: known } : { origin: null, reason: 'unknown' };
  }
  const slug = slugify(raw);
  const bySlug = devices.find(device => slugify(device.name) === slug);
  return bySlug ? { origin: bySlug.origin, device: bySlug } : { origin: null, reason: 'unknown' };
}

/** 读 Cookie，只取我们那一个。 */
export function readCookie(header, name) {
  if (!header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return readCookieValue(part.slice(index + 1).trim());
  }
  return null;
}

/**
 * Cookie 值可能带百分号转义。畸形转义（单独的 '%'、截断的 %E4）会让
 * decodeURIComponent 抛 URIError，而这个函数在 resolveBackend 的调用链上，
 * 一抛就把整个请求处理带崩。解不开就当这个 Cookie 没设。
 */
function readCookieValue(raw) {
  if (!raw) return raw;
  try { return decodeURIComponent(raw); } catch { return raw; }
}

// ── 设备写操作的会话鉴权 ───────────────────────────────────────────────
//
// 设备写接口会把新地址加进网关的转发白名单，所以它是这套网关里权限最大的
// 入口。以前只有一道 Origin 检查，而没有 Origin 头的请求（curl、脚本）会
// 直接放行 —— 等于任何能连到网关的客户端都能改清单。
//
// 现在写操作要过两关：
//   1) PILOTV_ALLOW_DEVICE_WRITES=1 显式打开（默认关闭）；
//   2) 带上有效的 pdv_admin 会话 Cookie，或等值的 Bearer 令牌。
// 浏览器打开首页时网关会种下这个 Cookie，所以正常界面照常能用；而一个
// 裸 curl 既没有 Cookie、也过不了同源检查。

export const ADMIN_COOKIE = 'pdv_admin';

/** 没配 PILOTV_ADMIN_TOKEN 就在清单旁边生成一个随机密钥，重启后仍然有效。 */
export function readOrCreateAdminSecret(registryFile) {
  const secretFile = `${registryFile}.secret`;
  try {
    const existing = fs.readFileSync(secretFile, 'utf-8').trim();
    if (existing) return existing;
  } catch { /* 没有就现生成一个 */ }
  const secret = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(path.dirname(secretFile), { recursive: true });
    fs.writeFileSync(secretFile, secret, { mode: 0o600 });
  } catch { /* 落盘失败就用内存里的这份，本进程内照样自洽 */ }
  return secret;
}

function signAdminCookie(secret) {
  return crypto.createHmac('sha256', secret).update('pilotv-admin-session-v1').digest('hex');
}

/** 导出来给测试用：测试要拿同一条签名去模拟合法会话。 */
export const adminTokenFor = signAdminCookie;

/** 定长比较，避免按字节试探出签名。 */
function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf-8');
  const right = Buffer.from(String(b ?? ''), 'utf-8');
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

/**
 * 调用方有没有设备写权限。两条路：管理员令牌（给脚本用），或者网关自己在
 * 首页种下的会话 Cookie（给浏览器界面用）。
 */
export function verifyAdmin(request, config) {
  if (!config?.adminSecret) return false;
  const auth = request.headers?.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ') && safeEqual(auth.slice(7).trim(), signAdminCookie(config.adminSecret))) {
    return true;
  }
  return safeEqual(readCookie(request.headers?.cookie, ADMIN_COOKIE), signAdminCookie(config.adminSecret));
}

/** 首页响应上挂会话 Cookie。同源页面才带得上，跨站脚本读不到也用不了。 */
export function adminCookieHeader(config) {
  if (!config?.adminSecret) return null;
  return `${ADMIN_COOKIE}=${signAdminCookie(config.adminSecret)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`;
}

/**
 * 决定一个请求该转发到哪一类上游。
 * artifacts 必须排在 /api 前面：成果台自己的路由同样挂在 /api/artifacts 下面。
 */
export function classifyPath(pathname) {
  // 群聊（语音聊天室）的接口和页面都是成果台的一部分：/rooms 与 /api/artifacts/rooms*
  // 必须一起按「当前所选设备」的成果台转发，不能固定落到本机 8799 —— 否则切换设备后
  // 群聊列表/消息仍是本机那一份（其它设备看起来共用同一个群聊）。
  // 语音聊天室规范入口：/rooms 交给成果台服务伺服静态房间页；
  // /artifacts/rooms 是历史兼容别名，同一份页面，两者都归 artifacts。
  if (pathname === '/rooms' || pathname.startsWith('/rooms/')) {
    return 'artifacts';
  }
  // 独立成果台页面已删除，只剩成果页要用的静态资源（vendor 三维渲染器、图标）和 API。
  if (pathname.startsWith('/artifacts-static/') || pathname.startsWith('/artifacts/')
    || pathname === '/api/artifacts' || pathname.startsWith('/api/artifacts/')) {
    return 'artifacts';
  }
  if (pathname === '/api' || pathname.startsWith('/api/')) return 'backend';
  if (pathname === '/memory-dashboard' || pathname.startsWith('/memory-dashboard/')) return 'backend';
  if (pathname === '/ws' || pathname === '/shell') return 'socket';
  // 原生 Gateway RPC 专用隧道（手机 PWA 的 hello/list_projects 走这里）。
  if (pathname === NATIVE_GATEWAY_WS_PATH) return 'native-gateway';
  return 'static';
}

/** 只有清单里的地址才允许被转发，浏览器无法自带任意目标。 */
export function buildAllowlist(devices, config) {
  const base = devices || config.devices;
  return new Set([...base.map(device => device.origin), config.defaultBackend]);
}

/**
 * 请求用哪个后端。
 *
 * 优先级：?d= → X-PilotV-Device 头 → Cookie → 默认本机。
 * 头排在 Cookie 前面，是为了让不同标签页各连各的：Cookie 是全浏览器共享的，
 * 任何一个标签页改设备都会影响其他标签页，而请求头是每个标签页自己的。
 * 未知值不报错也不回退到用户输入，而是安静地用默认后端。
 */
export function resolveBackend(request, config, devices) {
  const parsedUrl = new URL(request.url, 'http://pilotv.local');
  const query = parsedUrl.searchParams;
  // /api/pilotv/pair/render.svg?d= 里的 d 是二维码载荷（base64url 的一次性连接串），
  // 不是「切换到哪台设备」。不排除的话它会被当成设备短名，回 409 unknown-device，
  // 二维码图片照样加载不出来。
  const rawQuery = parsedUrl.pathname.startsWith(PILOTV_PAIR_PREFIX) ? null : query.get('d');
  const fromQuery = resolveDeviceParam(rawQuery, devices || config.devices);
  if (fromQuery.origin) return { origin: fromQuery.origin, device: fromQuery.device, source: 'query' };
  // 用户明确点名了一台设备而清单里没有 —— 这是「配置漂移」的现场，必须当场说清楚。
  // 之前这里只是 unknownDevice: true，前端虽然拿到了标记，但 API 请求照样发给本机，
  // 于是「点了没反应」和「网络慢」在用户眼里长得一模一样。
  const unknown = rawQuery && fromQuery.reason === 'unknown'
    ? decideUnknownDevice(rawQuery, devices || config.devices, { source: 'query' })
    : null;

  const allowlist = buildAllowlist(devices, config);
  const rawHeader = request.headers?.[DEVICE_HEADER];
  const fromHeader = normalizeOrigin(Array.isArray(rawHeader) ? rawHeader[0] : rawHeader || '');
  if (fromHeader && allowlist.has(fromHeader)) {
    const device = (devices || config.devices).find(item => item.origin === fromHeader) || null;
    return { origin: fromHeader, device, source: 'header' };
  }

  const fromCookie = normalizeOrigin(readCookie(request.headers?.cookie, DEVICE_COOKIE) || '');
  if (fromCookie && allowlist.has(fromCookie)) {
    const device = (devices || config.devices).find(item => item.origin === fromCookie) || null;
    return { origin: fromCookie, device, source: 'cookie' };
  }
  // 头/Cookie 里的陌生地址多半是改名或下线后的残留：回落本机是对的，
  // 否则人会被自己的 Cookie 锁死在「哪里也去不了」上。但原因同样要留下。
  const stale = fromHeader || fromCookie
    ? decideUnknownDevice(fromHeader || fromCookie, devices || config.devices, {
      source: fromHeader ? 'header' : 'cookie',
      defaultOrigin: config.defaultBackend,
    })
    : null;
  return {
    origin: config.defaultBackend,
    device: null,
    source: 'default',
    unknownDevice: Boolean(unknown) || Boolean(stale?.problem),
    unknownProblem: unknown?.mode === 'error' ? unknown.problem : undefined,
    staleDevice: unknown ? undefined : stale?.problem,
  };
}

/**
 * 成果台上游：每台设备各跑一份独立成果台（默认 8799），本机则用本机那一份。
 *
 * 注意端口是「每台设备单独配的」，不是 PilotV 的 3001：实测各版本 PilotDeck
 * 都不带成果台（/artifacts/api 只是 SPA 回退页），成果台是我们自己部署的独立服务。
 * 设备没显式配置 artifactsPort 就说明它没部署，如实返回 null，让网关回 503，
 * ���不是把它甩到设备的 3001 上换一个来路不明的 404。
 */
export function resolveArtifactsOrigin(backendOrigin, config, devices) {
  if (!config.artifactsPerDevice || backendOrigin === config.defaultBackend) return config.artifactsTarget;
  const list = devices || config.devices || [];
  const device = list.find((item) => item.origin === backendOrigin);
  const port = Number(device && device.artifactsPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  try {
    const url = new URL(backendOrigin);
    // 协议跟着设备走：设备后端是 https 时，成果台大概率也在同一套证书下。
    // 写死 http 会让「设备用 https」这条路上成果台全军覆没，且错误信息很难看。
    return `${url.protocol}//${url.hostname}:${port}`;
  } catch { return null; }
}

/**
 * 成果台 API 的路径在两种后端里不一样：
 *   - 独立成果台服务（8799）：/api/artifacts
 *   - PilotV 自带成果台：  /artifacts/api
 * 但实测新版本 PilotV 上并没有这个自带成果台——/artifacts/api 和随便乱写的路径
 * 返回完全一样（SPA 回退的 HTML），所以不能改写过去，那会把诚实的 404 变成
 * 一个内容类型错误的假 200。保持原样：远端设备没有成果台就如实报 404。
 */

/** 把 index.html 注入运行时信息，前端据此知道自己在跟哪台设备说话。 */
export function injectRuntime(html, runtime) {
  const payload = JSON.stringify(runtime).replace(/</g, '\\u003c');
  const tag = `<script>window.__PILOTV__=${payload};</script>`;
  if (html.includes('</head>')) return html.replace('</head>', `${tag}</head>`);
  return tag + html;
}

/**
 * 「资料」页 iframe 要用的 WeKnora 地址。
 *
 * 优先用 PILOTV_WEKNORA_URL 固定；否则按「打开 PilotV 的这台机器 + WeKnora 的端口」
 * 拼出来——用户是通过局域网 IP 还是 tailscale 打开前端，iframe 就跟着走同一个主机，
 * 不会出现「前端能开、WeKnora 打不开」的分裂。
 */
export function resolveWeknoraUrl(request, config) {
  const fixed = normalizeOrigin(config.weknoraUrl || '');
  if (fixed) return fixed;
  const port = Number(config.weknoraPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const host = String(request?.headers?.host || '').trim();
  if (!host) return null;
  // 去掉 PilotV 自己的端口，保留 IPv6 的方括号写法。
  const hostname = host.startsWith('[')
    ? host.slice(0, host.indexOf(']') + 1)
    : host.split(':')[0];
  if (!hostname) return null;
  const proto = request?.headers?.['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  return `${proto}://${hostname}:${port}`;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav', '.pdf': 'application/pdf', '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm',
  // 客户端安装包走 /download/ 直发。必须给出 apk 的 MIME，
  // 否则部分安卓浏览器会把包存成 .bin，点开装不上。
  '.apk': 'application/vnd.android.package-archive',
};

export function readDevices(jsonText, fallbackOrigin) {
  let payload;
  try { payload = JSON.parse(jsonText); } catch { payload = null; }
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.devices) ? payload.devices : [];
  const devices = [];
  for (const item of list) {
    const origin = normalizeOrigin(item?.origin ?? item?.url);
    const name = typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : '';
    if (!origin || !name) continue;
    if (devices.some(device => device.origin === origin)) continue;
    // artifactsPort 要一起带出来：成果台跑在它自己部署的端口上，不是 PilotV 的端口。
    // 这里漏掉它，后面 resolveArtifactsOrigin 就会把每台远端设备都判成「没部署成果台」。
    const port = Number(item?.artifactsPort);
    const device = { name, origin, backend: origin };
    if (Number.isInteger(port) && port > 0 && port <= 65535) device.artifactsPort = port;
    devices.push(device);
  }
  // 部署 PilotV 的这台机器本身也是一台设备：成果台在它上面跑。
  if (fallbackOrigin && !devices.some(device => device.origin === fallbackOrigin)) {
    devices.unshift({ name: '当前设备', origin: fallbackOrigin, backend: fallbackOrigin });
  }
  return devices;
}

function resolveStaticFile(distDir, pathname) {
  const clean = decodeURIComponent(pathname.split('?')[0]);
  const relative = clean.replace(/^\/+/, '');
  const target = path.resolve(distDir, relative);
  // 目录穿越保护：解析后必须仍在 dist 里面。
  if (target !== distDir && !target.startsWith(distDir + path.sep)) return null;
  return target;
}

/**
 * `/download/<文件名>` → downloads 目录里的那个文件。
 *
 * 只接受一层文件名：安装包是平铺放的，多级路径一律拒绝 —— 这样连
 * 「目录穿越」都不用讨论，`..`、`/`、`\` 都在白名单之外。
 */
function resolveDownloadFile(downloadDir, pathname) {
  let name;
  try {
    name = decodeURIComponent(pathname.slice('/download/'.length).split('?')[0]);
  } catch {
    return null; // 非法的 % 转义
  }
  if (!name || name.includes('/') || name.includes('\\') || name.startsWith('.')) return null;
  const target = path.resolve(downloadDir, name);
  if (!target.startsWith(downloadDir + path.sep)) return null;
  return target;
}

function sendFile(res, filePath, extraHeaders) {
  const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => { if (!res.headersSent) res.writeHead(404); res.end(); });
  stream.on('open', () => {
    res.writeHead(200, { 'content-type': type, 'cache-control': filePath.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache', ...extraHeaders });
  });
  stream.pipe(res);
}

/** 比较 x.y.z 形式的版本号；无法解析时返回 0。 */
export function compareVersions(a, b) {
  const parse = value => String(value || '').split(/[-+]/)[0].split('.').map(part => Number(part) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff !== 0) return Math.sign(diff);
  }
  return 0;
}

/**
 * 安卓客户端版本清单在 downloads/android-version.json，APK 本体由同目录的
 * pilotv-android-latest.apk 发出。构建脚本负责把两者同步，避免「文件名叫 latest
 * 实际是旧包」这种事再次发生。
 */
async function readAndroidRelease(downloadDir) {
  let manifest = null;
  try {
    manifest = JSON.parse(await fsp.readFile(path.join(downloadDir, 'android-version.json'), 'utf-8'));
  } catch {
    manifest = null;
  }
  const name = path.basename(String(manifest?.apk || 'pilotv-android-latest.apk'));
  const apkPath = resolveDownloadFile(downloadDir, `/download/${name}`);
  if (!apkPath) return null;
  try {
    const stat = await fsp.stat(apkPath);
    if (!stat.isFile() || stat.size < 1000) return null;
    return {
      versionName: String(manifest?.versionName || '0.4.0'),
      versionCode: Number(manifest?.versionCode) || 13,
      apk: name,
      apkPath,
      size: stat.size,
      sha256: String(manifest?.sha256 || ''),
      notes: String(manifest?.notes || ''),
      updatedAt: String(manifest?.updatedAt || ''),
    };
  } catch {
    return null;
  }
}

function sendAndroidUpdateInfo(request, response, url, downloadDir) {
  readAndroidRelease(downloadDir).then(release => {
    if (!release) {
      return sendJson(response, 404, { error: 'no-android-package', message: '暂无可用的安卓安装包' });
    }
    const clientVersion = String(url.searchParams.get('v') || url.searchParams.get('version') || '');
    const rawCode = Number(url.searchParams.get('c') || url.searchParams.get('code') || '');
    let hasUpdate = true;
    if (Number.isFinite(rawCode) && rawCode > 0) {
      hasUpdate = rawCode < release.versionCode;
    } else if (clientVersion) {
      hasUpdate = compareVersions(clientVersion, release.versionName) < 0;
    }
    return sendJson(response, 200, {
      // current 保留给旧版客户端显示；语义为本机可提供的版本。
      current: release.versionName,
      latest: release.versionName,
      versionCode: release.versionCode,
      clientVersion,
      hasUpdate,
      downloadUrl: '/api/android/update/download',
      directUrl: `/download/${release.apk}`,
      apk: release.apk,
      sha256: release.sha256,
      size: release.size,
      notes: release.notes,
      updatedAt: release.updatedAt,
    });
  }).catch(() => sendJson(response, 500, { error: 'update-info-failed' }));
}

function sendAndroidUpdateApk(request, response, downloadDir) {
  readAndroidRelease(downloadDir).then(release => {
    if (!release) {
      return sendJson(response, 404, { error: 'no-android-package', message: '暂无可用的安卓安装包' });
    }
    return sendFile(response, release.apkPath, {
      'content-disposition': `attachment; filename="${release.apk}"`,
      'content-type': 'application/vnd.android.package-archive',
      ...(release.sha256 ? { 'x-pilotv-apk-sha256': release.sha256 } : {}),
    });
  }).catch(() => sendJson(response, 500, { error: 'update-download-failed' }));
}

/**
 * 长连接隧道（/ws、/shell）的空闲上限。
 *
 * /ws 通道的前端每 30 秒发一次 ping，服务端也会回 pong，所以一条健康的连接
 * 最多 30 秒就一定有一个字节流过。超过这个窗口还一个字节都没有的，
 * 只可能是已经死了：手机切后台换了网络之后，隧道会一直挂着没人回收，
 * Send-Q 越堆越大，两端却都以为对方还在 —— 用户看到的就是
 * 「整个 App 卡住，只能重启」。
 *
 * 取 150 秒（5 个 ping 周期）是为了留足余量：中间任何一跳（Tailscale、AP）
 * 抖动一下都不该被判死，但一条真死的连接五分钟内一定会被收走。
 */
const WS_TUNNEL_IDLE_MS = 150_000;

/**
 * 隧道「连不上」的上限。跟空闲超时是两回事：空闲超时管的是连上之后没数据，
 * 这里管的是握手阶段就卡住 —— 典型场景是手机休眠或 Tailscale 换路径，
 * SYN 发出去石沉大海，net.connect 既不报错也不回调。
 * 30 秒是 Tailscale 探测对端唤醒的常见量级，超过就基本可以判定连不上了。
 */
const WS_TUNNEL_CONNECT_TIMEOUT_MS = 30_000;

/**
 * 原生 Gateway RPC 的对外 WS 路径。
 *
 * 背景：原生 Gateway（GatewayServer，默认 18789）出于安全考虑只能绑回环，
 * 手机 PWA 的 hello/list_projects 又必须走它——/ws 的浏览器聊天协议听不懂
 * hello 帧，表现就是「已连接但没有会话」。手机唯一可达的入口是本网关，
 * 于是给原生 RPC 单开一条 WS 隧道：/gateway-ws → 127.0.0.1:18789/ws。
 *
 * 为什么单开路径而不是复用 /ws：/ws 已经约定为「按设备转发的浏览器聊天
 * WS」，混进原生协议会破坏设备切换语义；单开路径职责清晰，也便于鉴权。
 * token 仍由客户端在 hello 帧里带（server-token），网关这里不碰凭据。
 */
const NATIVE_GATEWAY_WS_PATH = '/gateway-ws';
const NATIVE_GATEWAY_INTERNAL_PATH = '/ws';

/**
 * /shell 隧道不设空闲上限。
 *
 * 终端通道是另一套协议：它的客户端（useShellConnection）压根没有心跳，
 * 用户开着一个终端想事情的时候可以几分钟不产生任何字节 —— 那是一条
 * 完全健康的连接，拿 /ws 的阈值去砍它就是把「正常终端」变成「终端莫名其妙断了」，
 * 而客户端又没有自动重连，只会更糟。
 *
 * 终端隧道的僵尸连接只占一个 fd，PTY 本来就有 30 分钟的回收机制兜着，
 * 留着这点资源不值得拿功能可用性去换。
 */

/**
 * 转发普通 HTTP 请求时，上游允许的最大静默时间。
 *
 * 上游挂住时前端的 fetch 会永远不 settle，连带 Service Worker 的
 * network-first 也永远不返回，页面就一直转圈。默认给到 10 分钟：
 * 一次长时间的思考/生成中间可以很久没有输出，不能因为这个把流式响应掐断，
 * 但真挂死的请求一定会在这个时间内拿到 504 而不是无限等待。
 */
const UPSTREAM_IDLE_MS = Number(process.env.PILOTV_UPSTREAM_IDLE_MS || 600_000);

/**
 * 转发普通 HTTP 请求时，等待「响应头（第一字节）」的硬上限。
 *
 * UPSTREAM_IDLE_MS 管的是「已连上、但 body 长时间没数据」（流式响应用），
 * 它默认给到 10 分钟。但上游（3001）偶发**事件循环阻塞**时，连响应头都发不出来，
 * 这时若只靠 10 分钟的静默超时，浏览器就要干等两分多钟甚至更久——用户看到的就是
 * 「整个页面卡死、打不开」。
 *
 * 这里给「拿到响应头」单独设一个上限：超过就立刻返回 504，让前端快速重试，
 * 而不是无限转圈。一旦收到响应头，此计时器即取消，流式 body 仍由 UPSTREAM_IDLE_MS 兜底。
 * 用环境变量可调：PILOTV_UPSTREAM_FIRST_BYTE_MS。
 */
const UPSTREAM_FIRST_BYTE_MS = Number(process.env.PILOTV_UPSTREAM_FIRST_BYTE_MS || 60_000);

/** 网关自己的小 JSON 响应。no-store：设备状态变了一秒都不能被缓存。 */
function sendJson(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

function forward(request, response, targetOrigin, pathname, token, stripCallerAuth = false) {
  let target;
  try { target = new URL(targetOrigin); } catch { response.writeHead(502); response.end('bad upstream'); return; }
  const headers = { ...request.headers, host: target.host };
  // Host 改写成上游之后，后端就不知道用户是从哪个入口来的。成果台要把评审链接
  // 指回 PilotV 前端，只能靠这两个头。客户端自带的要覆盖掉，不能让人伪造公网地址。
  headers['x-forwarded-host'] = request.headers.host || request.socket.localAddress;
  // 上游协议决定这个头该怎么填。写死 'http' 在纯 http 后端下是对的，但成果台
  // 会用 X-Forwarded-Proto 拼评审链接（artifacts_console.py），一旦某台设备的
  // 后端上了 https，评审链接就会生成成 http://...，点进去直接连不上。
  const upstreamIsTls = target.protocol === 'https:';
  headers['x-forwarded-proto'] = upstreamIsTls ? 'https' : 'http';
  // 这个头是网关自己的路由标记，后端不需要也不该看到。
  delete headers[DEVICE_HEADER];
  // 远端成果台用令牌鉴权。浏览器带的 Authorization 要换成网关自己持有的那个，
  // 否则既过不去，也等于把令牌当成前端可控的输入。
  if (token) headers.authorization = `Bearer ${token}`;
  if (stripCallerAuth) {
    // 网关没配 artifactsToken 时，上一行 if 不成立，调用方自带的凭据就会原样
    // 被送到成果台 —— 那是个跨源凭据外泄面（浏览器的会话 cookie、Bearer 令牌
    // 都会跟着进去）。所以成果台这一段无条件先摘掉调用方凭据：有网关令牌就
    // 换成网关的，没有就光秃秃过去让上游自己拒。
    delete headers.authorization;
    delete headers['x-artifacts-token'];
    delete headers.cookie;
    if (token) headers.authorization = `Bearer ${token}`;
  }
  // 按清单里的协议转发。 devices.json 允许写 https://<MagicDNS>:3001，
  // 而这里如果恒用 http.request，等于把明文 HTTP 打到一个 TLS 端口上 ——
  // 表现是「上游无响应」这种完全看不出根因的错误。
  let gotHeaders = false;
  let firstByteTimer = null;
  const upstream = (upstreamIsTls ? https : http).request({
    hostname: target.hostname,
    port: target.port || (upstreamIsTls ? 443 : 80),
    method: request.method,
    path: pathname,
    headers,
    // 上游是内网自签/Tailscale 证书。这里必须显式写下来而不是留空：
    // 内网设备用 Tailscale 签发的证书时 SAN 是 MagicDNS 域名，
    // 拿 IP 连必然校验失败；要真正做证书校验得先解决「用什么名字连」。
    rejectUnauthorized: false,
  }, upstreamResponse => {
    gotHeaders = true;
    if (firstByteTimer) { clearTimeout(firstByteTimer); firstByteTimer = null; }
    response.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.headers);
    upstreamResponse.pipe(response);
  });
  // 第一字节硬上限：拿到响应头之前最多等 UPSTREAM_FIRST_BYTE_MS。
  // 上游卡在事件循环里（连响应头都发不出）时，这里快速返回 504，
  // 前端可以立刻重试，而不是被一个悬着的请求拖到天荒地老。
  firstByteTimer = setTimeout(() => {
    if (gotHeaders || response.headersSent) return;
    response.writeHead(504, { 'content-type': 'text/plain; charset=utf-8' });
    response.end(`上游 ${target.host} 超过 ${Math.round(UPSTREAM_FIRST_BYTE_MS / 1000)} 秒未返回响应头（可能正在重启，请稍后重试）`);
    upstream.destroy();
  }, UPSTREAM_FIRST_BYTE_MS);
  firstByteTimer.unref?.();
  // 上游静默超过上限就掐掉，给前端一个明确的 504，而不是让它无限期转圈。
  // 用的是「静默」而不是「总时长」：流式响应中间可以长时间没有输出。
  upstream.setTimeout(UPSTREAM_IDLE_MS, () => {
    if (firstByteTimer) { clearTimeout(firstByteTimer); firstByteTimer = null; }
    if (!response.headersSent) {
      response.writeHead(504, { 'content-type': 'text/plain; charset=utf-8' });
    }
    response.end(`上游 ${target.host} 超过 ${Math.round(UPSTREAM_IDLE_MS / 1000)} 秒没有任何响应`);
    upstream.destroy();
  });
  upstream.on('error', error => {
    if (firstByteTimer) { clearTimeout(firstByteTimer); firstByteTimer = null; }
    if (!response.headersSent) response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    response.end(`上游 ${target.host} 无响应：${error.code || error.message}`);
  });
  request.pipe(upstream);
}

function pipeSocket(request, socket, head, targetOrigin, idleMs = WS_TUNNEL_IDLE_MS, pathOverride = null) {
  let target;
  try { target = new URL(targetOrigin); } catch { socket.destroy(); return; }
  const upstream = net.connect(Number(target.port || (target.protocol === 'https:' ? 443 : 80)), target.hostname);
  const drop = () => { upstream.destroy(); socket.destroy(); };
  // 连不上就一定要有上限。隧道对端常常是手机：手机休眠、Wi-Fi 切蜂窝、
  // Tailscale 换路径时，SYN 会石沉大海（内核一直重试，net.connect 不报错也不回调），
  // 这条隧道就既不建立也不失败，客户端那边看起来就是「连上了但没反应」。
  // 到点直接拆掉，让客户端重连，而不是留一条永远悬着的隧道。
  const connectTimer = setTimeout(drop, WS_TUNNEL_CONNECT_TIMEOUT_MS);
  upstream.on('connect', () => {
    clearTimeout(connectTimer);
    // 原生网关把外部路径 /gateway-ws 改写回内部的 /ws（GatewayServer 只认 /ws）。
    // 只在路径上做替换，query（含 token/d）原样保留——鉴权参数在 hello 帧里，
    // 但保留 query 对将来按 query 路由的实现是兼容的。
    let requestTarget = request.url;
    if (pathOverride) {
      try {
        const u = new URL(request.url, 'http://pilotv.local');
        requestTarget = pathOverride + u.search;
      } catch { requestTarget = pathOverride; }
    }
    const headers = [`GET ${requestTarget} HTTP/1.1`];
    for (let index = 0; index < request.rawHeaders.length; index += 2) {
      const name = request.rawHeaders[index];
      if (name.toLowerCase() === 'host') continue;
      if (name.toLowerCase() === DEVICE_HEADER) continue;
      headers.push(`${name}: ${request.rawHeaders[index + 1]}`);
    }
    headers.push(`Host: ${target.host}`, '', '');
    upstream.write(headers.join('\r\n'));
    if (head?.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);

    // 空闲回收。判「客户端还活着」只看客户端→网关这一个方向：
    // 浏览器每 30 秒发一个 ping，30 秒一个来回，150 秒收不到任何客户端字节
    // 就说明这条路径已经断了（手机切后台换网络、Wi-Fi 切蜂窝、Tailscale 换路径）。
    //
    // 反过来，后端→网关这个方向绝对不能拿来判活：故障现场正是后端在往一个
    // 没人读的 socket 里猛推数据（Send-Q 堆到 2.4MB 且不下降），
    // 拿它当活性信号，死隧道就永远等不到超时，只会被越撑越大。
    if (idleMs > 0) {
      let idleTimer = setTimeout(drop, idleMs);
      const touch = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(drop, idleMs);
      };
      socket.on('data', touch);
      socket.on('close', () => clearTimeout(idleTimer));
    }
  });
  upstream.on('error', () => { clearTimeout(connectTimer); if (!socket.destroyed) socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); else socket.destroy(); });
  socket.on('error', () => upstream.destroy());
  socket.on('close', () => upstream.end());
}

const PILOTV_API_PREFIX = '/api/pilotv/';
// 扫码配对接口挂在同一前缀下，但它是 PilotV 后端自己的能力，不是网关的设备清单接口。
// 以前整个前缀都被 handleRegistryApi 吞掉：POST /pair/new 被当成「新增设备」，
// 直接回 400「设备名不能为空」，二维码永远停在「正在生成」；GET /render.svg
// 则被回成设备清单 JSON，图片也永远加载不出来。
const PILOTV_PAIR_PREFIX = '/api/pilotv/pair/';
// 电脑端升级模式接口也由后端提供（写在 ~/.pilotdeck/update-settings.json，并驱动
// 后台自动更新循环），网关只负责透传，不能当成设备清单接口处理。
const PILOTV_UPDATE_MODE_PREFIX = '/api/pilotv/update-mode';

function isBackendPilotVApi(pathname) {
  return pathname.startsWith(PILOTV_PAIR_PREFIX)
    || pathname === PILOTV_UPDATE_MODE_PREFIX
    || pathname.startsWith(`${PILOTV_UPDATE_MODE_PREFIX}/`);
}

function readJsonBody(request, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { reject(new Error('请求体太大')); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8').trim();
      if (!raw) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('请求体不是合法 JSON')); }
    });
    request.on('error', reject);
  });
}

/**
 * 网关自己的设备管理接口。这一段永远不转发给 PilotV 后端。
 *
 * 这是「在悬浮窗里加一台设备就能切过去」和「换个浏览器还能看到别人改过的名字」
 * 两件事的落点：用户改的清单存服务端，网关每次请求都重新读，
 * 所以新增的设备立刻出现在允许列表里。
 */
function handleRegistryApi(request, response, url, config, registry) {
  const send = (status, body) => {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    response.end(JSON.stringify(body));
  };
  const writable = config.allowRegistryWrites;

  if (request.method === 'GET') {
    const device = config.defaultBackend;
    return send(200, {
      devices: registry.devices(),
      defaultBackend: device,
      defaultName: registry.displayName(device),
      writable,
    });
  }

  // 写操作是这套网关里权限最大的入口：能把新地址加进转发白名单。
  // 三道闸依次过 —— 服务端开关、会话 Cookie/令牌、同源。
  if (!writable) return send(403, { error: '服务端已关闭设备写操作，设置 PILOTV_ALLOW_DEVICE_WRITES=1 可打开' });
  if (!verifyAdmin(request, config)) return send(401, { error: '设备写操作需要有效会话（请从 PilotV 页面进入）或管理员令牌' });
  if (!isSameOrigin(request, config)) return send(403, { error: '只能从 PilotV 页面本身提交' });

  if (request.method === 'POST' || request.method === 'PUT') {
    return readJsonBody(request).then(body => {
      const target = validateDeviceTarget(body?.origin);
      if (!target.ok) return send(400, { error: target.reason });
      const label = normalizeDeviceName(body?.name);
      if (!label.ok) return send(400, { error: label.reason });

      const current = registry.read();
      const hidden = current.hidden.filter(origin => origin !== target.origin);
      const renamed = { ...current.renamed };
      const isBuiltIn = (config.devices || []).some(device => device.origin === target.origin);
      if (isBuiltIn) {
        // 预置设备改名：记成覆盖，免得改回去之前它一直是旧名字。
        renamed[target.origin] = label.name;
      } else if (!current.added.some(entry => entry.origin === target.origin)) {
        current.added.push({ name: label.name, origin: target.origin });
      } else {
        current.added = current.added.map(entry =>
          entry.origin === target.origin ? { ...entry, name: label.name } : entry);
      }
      registry.save({ ...current, renamed, hidden });
      // 写完必须自己看一眼：改名记进了 renamed，而地址又不在预置清单里时，
      // mergeRegistry 根本不会应用它，接口却照样回 200。浏览器于是关掉设置窗口，
      // 名字纹丝不动，用户只得到一句「保存不了」。这里对一遍结果再答复。
      const merged = registry.devices();
      const applied = merged.find(device => device.origin === target.origin);
      if (!applied || applied.name !== label.name) {
        return send(409, {
          error: `网关没能把「${label.name}」写进设备清单：${target.origin} 既不在预置清单里，也没被当成新设备加入`,
          devices: merged,
        });
      }
      return send(200, { devices: merged });
    }).catch(error => send(400, { error: error.message }));
  }

  if (request.method === 'DELETE') {
    const origin = normalizeOrigin(url.searchParams.get('origin') || '');
    if (!origin) return send(400, { error: '要指定要删除的设备地址' });
    const current = registry.read();
    const renamed = { ...current.renamed };
    delete renamed[origin];
    registry.save({
      ...current,
      renamed,
      added: current.added.filter(entry => entry.origin !== origin),
      hidden: current.hidden.includes(origin) ? current.hidden : [...current.hidden, origin],
    });
    return send(200, { devices: registry.devices() });
  }

  return send(405, { error: '不支持的请求方法' });
}

/**
 * 读 TLS 证书。两项必须同时存在才启用 HTTPS —— 只给一半就当没配，
 * 不能让网关在半 TLS 半明文的中间态上跑起来，那比干脆不加密更难排查。
 */
export function readTlsOptions(env = process.env) {
  const cert = (env.PILOTV_TLS_CERT || '').trim();
  const key = (env.PILOTV_TLS_KEY || '').trim();
  if (!cert || !key) {
    if (cert || key) {
      throw new Error('PILOTV_TLS_CERT 与 PILOTV_TLS_KEY 必须同时设置，只给一半不会启用 HTTPS');
    }
    return null;
  }
  if (!fs.existsSync(cert)) throw new Error(`PILOTV_TLS_CERT 不存在: ${cert}`);
  if (!fs.existsSync(key)) throw new Error(`PILOTV_TLS_KEY 不存在: ${key}`);
  return { cert: fs.readFileSync(cert), key: fs.readFileSync(key) };
}

/**
 * 按有没有证书选 https / http。
 *
 * 为什么必须真的上 TLS：安卓 Chrome 只在「安全上下文」里允许注册 Service Worker
 * 和安装 PWA，局域网 http://192.168.x.x:5186 不是安全上下文 —— Service Worker
 * 直接注册失败，浏览器也永远不给安装入口，manifest 写得再对都没用。
 * WebSocket 会跟着页面自动升级成 wss://，升级事件在两种 server 上同名，
 * 所以下面那段隧道逻辑不用改。
 */
export function createGatewayServer(config, listener) {
  const tls = config.tls;
  if (!tls) return http.createServer(listener);
  // HSTS 只在 HTTPS 下才有意义：告诉浏览器一年内别再把这个源降级回 http，
  // 否则用户手输 http:// 打不开，会以为服务挂了。
  return https.createServer({ cert: tls.cert, key: tls.key }, (request, response) => {
    response.setHeader('strict-transport-security', 'max-age=31536000');
    listener(request, response);
  });
}

export function createGateway(config) {
  const distDir = config.distDir;
  // 客户端安装包目录。默认放仓库根的 downloads/（不进版本库，见 .gitignore），
  // 可用 PILOTV_DOWNLOAD_DIR 指到别的卷。
  const downloadDir = path.resolve(config.downloadDir || path.join(REPO_ROOT, 'downloads'));
  const indexPath = path.join(distDir, 'index.html');
  const registry = config.registry;

  // 首页和前端路由回退都得注入运行时信息，漏掉一次刷新就会把当前设备弄丢。
  const serveIndex = (request, response) => {
    const devices = registry ? registry.devices() : config.devices;
    const backend = resolveBackend(request, config, devices);
    return fsp.readFile(indexPath, 'utf-8').then(html => {
      const cookies = [];
      // 只有通过 ?d= 明确切换时才刷新 Cookie，普通刷新不会覆盖别人的选择。
      // 刻意用会话 Cookie（不设 Max-Age）：设备选择只活在当前浏览器会话里，
      // 关掉浏览器再打开就回到本机默认。之前挂 1 年会让一次误点永久生效，
      // 而且设备换了之后请求会被转发到一台没有本机 token 的机器上，
      // 前端一收到 401 就清 token 刷新 —— 表现就是「登录后又弹回登录页」。
      if (backend.source === 'query') {
        cookies.push(`${DEVICE_COOKIE}=${encodeURIComponent(backend.origin)}; Path=/; SameSite=Lax`);
      }
      // 浏览器打开首页才算「从 PilotV 页面进入」，这个会话 Cookie 就是设备
      // 写操作的凭据。裸 curl / 跨站脚本拿不到它。
      const admin = adminCookieHeader(config);
      if (admin) cookies.push(admin);
      const headers = {};
      if (cookies.length) headers['set-cookie'] = cookies;
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', ...headers });
      response.end(injectRuntime(html, {
        backend: backend.origin, device: backend.device, source: backend.source,
        unknownDevice: Boolean(backend.unknownDevice),
        // 原因要能一路走到界面上。「切不过去」这件事本身用户看得见，
        // 看不见的是为什么 —— 那才是需要反复排障的部分。
        unknownDeviceProblem: backend.unknownProblem || backend.staleDevice || null,
        knownDevices: (devices || []).map(device => device.origin),
        artifactsPerDevice: config.artifactsPerDevice,
        defaultBackend: config.defaultBackend,
        defaultName: devices.find(item => item.origin === config.defaultBackend)?.name || '当前设备',
        weknoraUrl: resolveWeknoraUrl(request, config),
      }));
    }).catch(() => { response.writeHead(404); response.end('dist/index.html 不存在，请先构建前端'); });
  };

  const handleRequest = (request, response) => {
    const url = new URL(request.url, 'http://pilotv.local');

    // 安卓客户端更新：必须在 classifyPath 的 backend 转发之前处理，
    // 否则 /api/update/info 会被当成后端 API 转走，永远回不到这里。
    // 桌面前端自己也调 /api/update/info 看宿主版本，因此安卓接口用独立路径
    // /api/android/update/*；只有带 client/v/c 参数的旧版安卓请求才走安卓语义。
    if (url.pathname === '/api/android/update/info'
      || (url.pathname === '/api/update/info'
        && (url.searchParams.has('client') || url.searchParams.has('v') || url.searchParams.has('c')))) {
      return sendAndroidUpdateInfo(request, response, url, downloadDir);
    }
    if (url.pathname === '/api/android/update/download' || url.pathname === '/api/update/download') {
      return sendAndroidUpdateApk(request, response, downloadDir);
    }

    // 只有网关自己的设备管理接口才就地处理；扫码配对与电脑端升级模式一律转发给当前设备的后端。
    if (registry && url.pathname.startsWith(PILOTV_API_PREFIX)
      && !isBackendPilotVApi(url.pathname)) {
      return handleRegistryApi(request, response, url, config, registry);
    }

    const devices = registry ? registry.devices() : config.devices;
    const route = classifyPath(url.pathname);

    if (route === 'artifacts' || route === 'backend') {
      const backend = resolveBackend(request, config, devices);
      // 未知设备不再「照样发给本机」。发出去的话前端会拿到一份**别的机器**的数据
      // 却以为是刚点的那台 —— 那比报错危险得多，而且正是当年「切不过去」查不出
      // 原因的形态。409 表示「你点的资源和当前路由不一致」，前端可以直接显示原因。
      if (backend.unknownProblem) {
        return sendJson(response, 409, {
          error: 'unknown-device',
          message: backend.unknownProblem,
          fallback: backend.origin,
        });
      }
      const upstream = route === 'artifacts' ? resolveArtifactsOrigin(backend.origin, config, devices) : backend.origin;
      if (upstream === null) {
        return sendJson(response, 503, { error: 'device-has-no-artifacts', device: backend.origin });
      }
      const token = route === 'artifacts' ? config.artifactsToken : null;
      return forward(request, response, upstream, url.pathname + url.search, token,
        route === 'artifacts');
    }

    if (url.pathname === '/' || url.pathname === '/index.html') return serveIndex(request, response);

    // 手机扫码页：由网关自己出，因为手机要连的就是这个入口（HTTPS + 设备路由）。
    // 它只调用 /api/pilotv/pair/*，与上游前端构建无关，换版本也不会丢。
    if (url.pathname === '/pair' || url.pathname === '/pair/') {
      const backend = resolveBackend(request, config, devices);
      // 扫码页里的 fetch 不会带 ?d=，多设备部署下会悄悄落到默认后端：在那台机器上
      // 签发的一次性码，手机拿去连刚才 ?d= 指定的设备必然 404。和首页一样把选择
      // 记进会话 Cookie，后续 /api/pilotv/pair/* 才会走同一台机器。
      const cookies = [];
      if (backend.source === 'query') {
        cookies.push(`${DEVICE_COOKIE}=${encodeURIComponent(backend.origin)}; Path=/; SameSite=Lax`);
      }
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...(cookies.length ? { 'set-cookie': cookies } : {}),
      });
      response.end(renderPairPage({
        device: backend.origin,
        deviceName: backend.device?.name || '',
      }));
      return;
    }

    // 客户端安装包直发。为什么不塞进 dist：每次 deploy 都会重建 dist，
    // 2.4 MB 的包会被顺手删掉；而手机上要装 App 时，恰恰是「这台机器刚部署过」的时候。
    if (url.pathname.startsWith('/download/')) {
      const file = resolveDownloadFile(downloadDir, url.pathname);
      if (!file) { response.writeHead(400); response.end('bad path'); return; }
      fs.stat(file, (error, stat) => {
        if (error || !stat.isFile()) {
          response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          response.end('安装包还没放进 downloads/ 目录');
          return;
        }
        sendFile(response, file, {
          'content-disposition': `attachment; filename="${path.basename(file)}"`,
        });
      });
      return;
    }

    const file = resolveStaticFile(distDir, url.pathname);
    if (!file) { response.writeHead(400); response.end('bad path'); return; }
    if (file.endsWith(path.sep + 'index.html')) { sendFile(response, file); return; }
    fs.stat(file, (error, stat) => {
      if (!error && stat.isFile()) return sendFile(response, file);
      // 没有扩展名的路径交给前端路由；其余按 404 处理。
      if (path.extname(file)) { response.writeHead(404); response.end('not found'); return; }
      serveIndex(request, response);
    });
  };

  const server = createGatewayServer(config, handleRequest);

  server.on('upgrade', (request, socket, head) => {
    const pathname = new URL(request.url, 'http://pilotv.local').pathname;
    const route = classifyPath(pathname);
    // 原生 Gateway RPC 专用隧道：/gateway-ws 固定转到本机 18789，不走设备选择，
    // 并把首行路径改写为 /ws（GatewayServer 只认 /ws）。手机 PWA 的 hello/
    // list_projects 走这里——18789 只绑回环，手机够不着，而 /ws 的浏览器聊天
    // 协议听不懂 hello 帧，表现就是「已连接但没有会话」。
    if (route === 'native-gateway') {
      if (!isSameOrigin(request, config)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      const target = config.nativeGatewayTarget;
      if (!target) { socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n'); return; }
      pipeSocket(request, socket, head, target, WS_TUNNEL_IDLE_MS, NATIVE_GATEWAY_INTERNAL_PATH);
      return;
    }
    // 只放行真正的长连接路径。以前这里不看路径直接隧道，等于任何一条
    // WebSocket 请求（包括 /api/... 之类本该走普通 HTTP 的路径）都能被原样
    // 接到上游去，绕开了下面的路由判断和鉴权。
    if (route !== 'socket') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    // 浏览器发起的跨站 WebSocket 握手不带同源限制，Origin 必须自己查。
    if (!isSameOrigin(request, config)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const devices = registry ? registry.devices() : config.devices;
    const backend = resolveBackend(request, config, devices);
    if (backend.unknownProblem) {
      socket.end('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n');
      return;
    }
    const upstream = route === 'artifacts' ? resolveArtifactsOrigin(backend.origin, config, devices) : backend.origin;
    if (upstream === null) { socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n'); return; }
    // /shell 通道的客户端没有心跳，不能套用 /ws 的空闲阈值（见 WS_TUNNEL_IDLE_MS 的说明）。
    const idleMs = pathname.startsWith('/shell') ? 0 : WS_TUNNEL_IDLE_MS;
    pipeSocket(request, socket, head, upstream, idleMs);
  });

  return server;
}

export function loadConfigFromEnv(env = process.env) {
  const distDir = env.PILOTV_DIST || path.join(REPO_ROOT, 'pilotdeck-mobile/upstream-official/ui/dist');
  const devicesFile = env.PILOTV_DEVICES || path.join(REPO_ROOT, 'pilotdeck-mobile/upstream-official/ui/public/devices.json');
  const defaultBackend = normalizeOrigin(`http://${env.PILOTDECK_BACKEND || '127.0.0.1:3001'}`) || 'http://127.0.0.1:3001';
  let devicesText = '';
  try { devicesText = fs.readFileSync(devicesFile, 'utf-8'); } catch { devicesText = ''; }
  const devices = readDevices(devicesText, defaultBackend);
  // devices.json 有两份：这一份是网关用来决定「允许转发到哪」的，
  // dist/devices.json 是**浏览器**读的那一份（设备切换器的预置列表）。
  // 过去要人手工拷，漏拷的后果不是报错，而是「网关不认识这台设备」-> 静默回落本机
  // -> 用户只看到「切不过去」。verify_windows.ps1 比对过两份的哈希，但没人自动跑它。
  // 现在启动时同步一次，把「记得拷」这个隐性要求直接消掉。
  const distDevicesFile = path.join(distDir, 'devices.json');
  const manifestSync = syncDeviceManifestSync(devicesFile, distDevicesFile);
  if (manifestSync.synced) console.log(`[pilotv] devices.json 已同步到 ${distDevicesFile}`);
  else if (manifestSync.reason === 'source-invalid') {
    // 只报不拦：带着坏条目启动（能用的那几条仍然可用）比拒绝启动更可用，
    // 但问题必须显眼，不能等用户发现「少了一台设备」再回来查。
    console.error(`[pilotv] devices.json 有问题，未同步到 dist：
  ${(manifestSync.problems || []).join('\n  ')}`);
  }
  for (const extra of (env.PILOTV_EXTRA_BACKENDS || '').split(',').map(item => item.trim()).filter(Boolean)) {
    const origin = normalizeOrigin(extra);
    if (origin && !devices.some(device => device.origin === origin)) devices.push({ name: origin, origin, backend: origin });
  }
  // 用户在悬浮窗里加的、改名的、藏掉的都存在这份文件里，它不属于构建产物。
  const registryFile = env.PILOTV_REGISTRY || path.join(HERE, 'data', 'devices.local.json');
  // 设备写操作的看门狗令牌。没配就退化成随机密钥落盘，两者都能签发浏览器
  // 的 pdv_admin 会话 Cookie（见 issueAdminCookie）。
  const adminSecret = env.PILOTV_ADMIN_TOKEN || readOrCreateAdminSecret(registryFile);
  return {
    distDir,
    downloadDir: env.PILOTV_DOWNLOAD_DIR || path.join(REPO_ROOT, 'downloads'),
    devices,
    // 暴露给 doctor/测试：启动同步到底做了什么，不能只留在 console 里。
    manifestSync,
    registry: new DeviceRegistry(registryFile, devices),
    registryFile,
    adminSecret,
    // 写操作默认关闭。设备写接口能把新地址加进代理白名单，等于让网关开始
    // 往那个地址转发 —— 谁能写，谁就能决定网关把流量送往哪个内网服务。
    // 必须显式 PILOTV_ALLOW_DEVICE_WRITES=1 打开，且还得能过会话 Cookie 校验。
    allowRegistryWrites: env.PILOTV_ALLOW_DEVICE_WRITES === '1',
    defaultBackend,
    // 原生 Gateway RPC 的隧道目标。默认本机 18789；设为空串可关闭这条隧道。
    // 设为 ws(s):// 也能工作（pipeSocket 只取 host/port），但约定写 http(s)。
    nativeGatewayTarget: env.PILOTV_NATIVE_GATEWAY === ''
      ? null
      : (normalizeOrigin(env.PILOTV_NATIVE_GATEWAY || `http://127.0.0.1:${env.PILOTV_GATEWAY_PORT || 18789}`) || `http://127.0.0.1:${env.PILOTV_GATEWAY_PORT || 18789}`),
    artifactsTarget: normalizeOrigin(env.ARTIFACTS_TARGET || env.PILOTV_ARTIFACTS_TARGET || 'http://127.0.0.1:8799') || 'http://127.0.0.1:8799',
    artifactsPerDevice: env.PILOTV_ARTIFACTS_PER_DEVICE !== '0',
    // 远端成果台的令牌：只存在于网关进程，前端永远看不到。
    artifactsToken: env.PILOTV_ARTIFACTS_TOKEN || '',
    // 资料（WeKnora）：默认与前端同机、同为 http，端口可改；地址也可整段钉死。
    weknoraPort: Number(env.PILOTV_WEKNORA_PORT || 8080),
    weknoraUrl: env.PILOTV_WEKNORA_URL || '',
    port: Number(env.UI_PORT || 5186),
    bind: env.PILOTV_BIND || '0.0.0.0',
    tls: readTlsOptions(env),
  };
}

/**
 * 同一份设备清单只能有一个网关进程在写。
 *
 * 两个实例并存时，后启动的那个读的是最新清单，先启动的那个内存里还留着旧的一份；
 * 谁后写谁赢，前一个刚存进去的改名会被后一个的整份写覆盖。表现就是「改完又变回去」，
 * 而且完全没有提示——因为每次写都成功、每次都回 200。这里改成拿不到锁就别启动，
 * 让人先把老进程停掉（端口不同不代表互不相干，它们共用同一个清单文件）。
 */
export function claimRegistryLock(registryFile) {
  const lockFile = `${registryFile}.lock`;
  const readOwner = () => {
    try {
      const pid = Number(fs.readFileSync(lockFile, 'utf-8').trim());
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    } catch {
      return null;
    }
  };
  /** EPERM 说明进程在，但不是我们能 kill 的——那也得当成「还活着」。 */
  const alive = pid => {
    try { process.kill(pid, 0); return true; }
    catch (error) { return error?.code === 'EPERM'; }
  };

  const owner = readOwner();
  if (owner && owner !== process.pid && alive(owner)) {
    throw new Error(
      `设备清单 ${registryFile} 正被网关进程 ${owner} 使用。` +
      `两个网关共用一份清单会互相覆盖改动，请先停掉那个进程（kill ${owner}）再启动。`);
  }

  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, `${process.pid}\n`, 'utf-8');
  const release = () => {
    try { if (readOwner() === process.pid) fs.unlinkSync(lockFile); } catch { /* 已经没了就算了 */ }
  };
  process.once('exit', release);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    // 只摘掉锁，信号照旧往下走，免得 Ctrl-C 被我们悄悄吃掉。
    process.once(signal, () => { release(); process.kill(process.pid, signal); });
  }
  return { lockFile, release };
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  let config;
  try {
    config = loadConfigFromEnv();
    claimRegistryLock(config.registryFile);
  } catch (error) {
    // 启动期的问题都是「这台机器上的部署状态不对」，不是代码错误，
    // 打一行人话就够了，让人自己去停掉老进程，别被堆栈吓住。
    console.error(`PilotV 网关启动失败：${error.message}`);
    process.exit(1);
  }
  const server = createGateway(config);
  server.listen(config.port, config.bind, () => {
    // 没证书时是 http：安卓 Chrome 不会给安装入口，Service Worker 也注册不了，
    // 启动行必须让人一眼看出来，否则只能对着手机猜为什么装不上。
    console.log(`PilotV 网关已启动：${config.tls ? 'https' : 'http'}://${config.bind}:${config.port}/`);
    if (!config.tls) {
      console.log('  提示：未配置 PILOTV_TLS_CERT/PILOTV_TLS_KEY。安卓浏览器安装桌面应用需要 HTTPS，');
      console.log('       跑 scripts/make_tls_cert.sh 生成证书后再配进本服务。');
    }
    console.log(`  默认后端 ${config.defaultBackend}`);
    console.log(`  可选设备 ${config.registry.devices().map(device => `${device.name}(${device.origin})`).join('  ')}`);
    console.log(`  设备清单 ${config.registryFile}（写操作${config.allowRegistryWrites ? '已开启' : '已关闭'}）`);
    console.log(`  成果台 ${config.artifactsPerDevice ? '跟随设备' : config.artifactsTarget}${config.artifactsToken ? '（远端带令牌）' : ''}`);
  });
}
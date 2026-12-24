// 扫码配对：把桌面端已有的登录态，一次性交给手机/平板客户端。
//
// 为什么不用「在手机上再输一遍账号密码」：PilotV 的账号是单用户的本地账号，
// 手机上输密码既慢又更容易被输入法/截屏带走。二维码里带的是一次性码 + 一次性
// 秘密，5 分钟、只能兑一次、兑换即焚。
//
// 安全边界（逐条对应代码）：
//   * 只有已登录的浏览器能「生成」二维码（authenticateToken）。
//   * 兑换接口不需要登录 —— 它靠 secret 证明「你确实看到了那台机器屏幕上的码」。
//   * 试错上限 5 次，码 6 位且不含易混字符。
//   * 下发的 token 与浏览器同一套 JWT，因此不需要改任何下游鉴权；客户端拿它调
//     /api/* 与 wss://…/ws?token= 即可。revoke 只是从登记表里移除记录，
//     真正让 token 失效仍需换代 JWT_SECRET（README 里写清楚了，不假装能单条吊销）。
import express from 'express';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolvePilotHome } from '../utils/pilotPaths.js';
import { authenticateToken, generateToken } from '../middleware/auth.js';
import { userDb } from '../database/db.js';
import { requestLimiters } from '../middleware/rateLimits.js';
import { createPairStore, REDEEM_REASONS, normalizeCode } from '../pairStore.mjs';
import { qrcode } from '../vendor/qrcode.mjs';

const PAIR_URI_SCHEME = 'pilotv://pair';

function statePath() {
  return path.join(resolvePilotHome(), 'paired-devices.json');
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(statePath(), 'utf8'));
  } catch {
    return { version: 1, devices: [] };
  }
}

async function writeState(snapshot) {
  const file = statePath();
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await fsp.writeFile(temp, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
  await fsp.rename(temp, file);
}

function parseOrigin(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * 二维码里的地址必须是「手机能连上的那个入口」。浏览器自己知道这件事
 * （window.location.origin），所以由页面显式传上来，服务端只校验它的主机名
 * 与本次请求一致 —— 否则任何人都能让二维码指向别处。
 */
function resolveRequestedOrigin(req, requested) {
  const parsed = parseOrigin(requested);
  const forwardedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim();
  if (parsed) {
    const host = new URL(parsed).host;
    if (!forwardedHost || host === forwardedHost) return parsed;
    const allow = String(process.env.PILOTV_PAIR_ORIGINS || '')
      .split(',')
      .map(item => item.trim())
      .filter(Boolean);
    if (allow.includes(parsed)) return parsed;
    return null;
  }
  return parseOrigin(process.env.PILOTV_PAIR_ORIGIN || `http://${forwardedHost}`);
}

/** 局域网地址的可用性排序；返回 9 表示「不要给手机」，探测一轮要白等好几秒。 */
function lanRank(address) {
  if (address.startsWith('192.168.')) return 0;
  if (address.startsWith('10.')) return 1;
  // docker / 容器网桥：宿主机能访问，手机访问不到。
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 9;
  // CGNAT 段，Tailscale 的 100.64/10 也在这里 —— 本方案的目标就是不用它。
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address)) return 9;
  return 2;
}

/**
 * 手机能试连的其它入口。两个来源，各自解决一个问题：
 *   * 公网隧道（PILOTV_PUBLIC_ORIGINS）—— 手机不在同一网络时唯一的办法；
 *   * 局域网 IP（PILOTV_LAN_PORT）—— 同网时不必绕 Cloudflare，延迟差一个数量级。
 *
 * 只由服务端生成，不接受页面传来的值：候选地址会连同一次性秘密一起写进二维码，
 * 若允许页面指定，等于允许把秘密指向任意主机。
 */
export function collectAlternates(primary, env = process.env, interfaces = os.networkInterfaces()) {
  const out = [];
  const push = (value) => {
    const normalized = parseOrigin(value);
    if (!normalized || normalized === primary || out.includes(normalized)) return;
    out.push(normalized);
  };

  for (const item of String(env.PILOTV_PUBLIC_ORIGINS || '').split(',')) {
    const host = item.trim();
    if (!host) continue;
    push(host.includes('://') ? host : `https://${host}`);
  }

  // 局域网网卡（按 lanRank 排序，排除 docker / CGNAT 段）。
  const lanIfaces = [];
  for (const list of Object.values(interfaces || {})) {
    for (const entry of list || []) {
      // Node 14 之后 family 是 'IPv4'，之前是数字 4，两种都得认。
      if (entry.family !== 'IPv4' && entry.family !== 4) continue;
      if (entry.internal) continue;
      const rank = lanRank(entry.address);
      if (rank >= 9) continue;
      lanIfaces.push({ address: entry.address, rank });
    }
  }
  lanIfaces.sort((a, b) => a.rank - b.rank);

  // 局域网 HTTPS 前置：Caddy 已在 *:5186 对所有网卡监听并终结 TLS，
  // 手机同 Wi-Fi 下直连它最快最稳，且不依赖 Tailscale / 公网隧道。
  // 与网关是否回环绑定无关（网关回环只影响明文 5187；Caddy 的 5186 始终对外）。
  // 端口可被 PILOTV_LAN_HTTPS_PORT 覆盖，默认 5186（与 Caddyfile 一致）。
  const httpsFrontPort = Number(env.PILOTV_LAN_HTTPS_PORT || 5186);
  if (Number.isInteger(httpsFrontPort) && httpsFrontPort > 0 && httpsFrontPort < 65536) {
    for (const item of lanIfaces) push(`https://${item.address}:${httpsFrontPort}`);
    // Tailscale 网卡（100.64/10）单独作为候选：手机在蜂窝网络且开着 Tailscale 时，
    // IP 字面量入口不需要 MagicDNS / 系统 DNS 也能连网关（WebView 走系统 DNS，
    // 经常解析不了 *.ts.net）。只在主入口本身就是 Tailscale MagicDNS 域名时附带，
    // 公网隧道部署仍沿用原来的「公网 + 局域网」两位候选。
    let primaryHost = '';
    try { primaryHost = new URL(primary).hostname.toLowerCase(); } catch { primaryHost = ''; }
    if (primaryHost.endsWith('.ts.net')) {
      for (const list of Object.values(interfaces || {})) {
        for (const entry of list || []) {
          if (entry.family !== 'IPv4' && entry.family !== 4) continue;
          if (entry.internal) continue;
          if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(entry.address)) {
            push(`https://${entry.address}:${httpsFrontPort}`);
          }
        }
      }
    }
  }

  // 明文局域网（需把 PILOTV_BIND 改成 0.0.0.0 才会真通；网关回环时这是死地址，
  // 探一轮只会白等超时，所以 boundToLoopback 时才跳过）。
  const bind = String(env.PILOTV_BIND || '0.0.0.0').trim();
  const boundToLoopback = bind === '::1' || bind.startsWith('127.');
  const lanPort = Number(env.PILOTV_LAN_PORT || 0);
  if (!boundToLoopback && Number.isInteger(lanPort) && lanPort > 0 && lanPort < 65536) {
    for (const item of lanIfaces) push(`http://${item.address}:${lanPort}`);
  }

  // 二维码容量有限：每多一个地址约多 30 字符，带三个以上会把版本推到 v12+，
  // 屏幕上更难扫。公网 + 局域网两个足够。
  return out.slice(0, 2);
}

/**
 * 二维码候选入口的排序：从 Tailscale MagicDNS（*.ts.net）页面生成码时，把 IP 字面量
 * 入口提到主位（h），MagicDNS 域名退到备用（a）。
 *
 * 原因：手机 App 的 WebView 用系统 DNS，Android 上经常解析不了 *.ts.net（Tailscale
 * 按应用排除 DNS / 未开 MagicDNS），于是配对成功、WebView 却报「无法连接宿主」。
 * IP 字面量入口不依赖 DNS，证书按配对时钉住的指纹校验；页面当时用的域名原样保留
 * 在备用列表里，浏览器/公共 CA 场景不受影响。
 */
export function preferIpCandidates(origin, alternates = []) {
  let host = '';
  try { host = new URL(origin).hostname.toLowerCase(); } catch { return { origin, alternates }; }
  if (!host.endsWith('.ts.net')) return { origin, alternates };
  const isIp = (value) => {
    try { return net.isIP(new URL(value).hostname) !== 0; } catch { return false; }
  };
  const ipEntries = alternates.filter(isIp);
  if (!ipEntries.length) return { origin, alternates };
  const primary = ipEntries[0];
  const rest = [
    ...ipEntries.slice(1),
    ...alternates.filter(item => item !== primary && !ipEntries.includes(item) && item !== origin),
    origin,
  ];
  return {
    origin: primary,
    alternates: rest
      .filter((item, index) => item !== primary && rest.indexOf(item) === index)
      .slice(0, 2),
  };
}

export function buildPairUri({ origin, alternates = [], code, secret, serverName, ttlSeconds }) {
  const params = new URLSearchParams({
    v: '1',
    h: origin,
    ...(alternates.length ? { a: alternates.join('|') } : {}),
    c: code,
    s: secret,
    ...(serverName ? { n: serverName } : {}),
    ...(Number.isFinite(ttlSeconds) ? { ttl: String(ttlSeconds) } : {}),
  });
  return `${PAIR_URI_SCHEME}?${params.toString()}`;
}

/** 生成 SVG，不引第三方服务：配对秘密不能出现在任何外部的 URL 里。 */
export function qrSvg(text, { scale = 8, margin = 4, dark = '#0A0A0A', light = '#FFFFFF' } = {}) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const size = (count + margin * 2) * scale;
  const rects = [];
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (!qr.isDark(row, col)) continue;
      rects.push(`M${(col + margin) * scale} ${(row + margin) * scale}h${scale}v${scale}h-${scale}z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" role="img" aria-label="PilotV 配对二维码"><rect width="${size}" height="${size}" fill="${light}"/><path d="${rects.join('')}" fill="${dark}"/></svg>`;
}

export function createPilotVPairRouter({
  now = () => Date.now(),
  serverName = process.env.PILOTV_SERVER_NAME || '',
  store = createPairStore({ now, devices: readState().devices || [] }),
  persist = writeState,
  tokenFor = generateToken,
  // 注入点：单测里换成假的鉴权中间件，就能把路由真跑起来（而不是只测纯函数）。
  authenticate = authenticateToken,
} = {}) {
  const router = express.Router();

  router.post('/new', authenticate, async (req, res) => {
    const body = req.body || {};
    const origin = resolveRequestedOrigin(req, body.origin);
    if (!origin) {
      return res.status(400).json({ error: 'origin 不是合法的入口地址，或与当前请求主机不一致', code: 'bad_origin' });
    }
    // deviceOrigin：网关当前把请求转发到哪台设备。手机没有 Cookie，后续每个请求
    // 都要带 X-PilotV-Device 才不会被路由到默认设备上。只接受 http(s) 源。
    const deviceOrigin = parseOrigin(body.deviceOrigin) || '';
    // 备用入口：手机扫到码之后可以逐个试连，哪个通就用哪个。
    // 从 *.ts.net 页面生成时，IP 字面量入口会排到主位（见 preferIpCandidates）。
    const preferred = preferIpCandidates(origin, collectAlternates(origin));
    const issued = store.issue({
      origin: preferred.origin,
      alternates: preferred.alternates,
      deviceOrigin,
      serverName: String(body.serverName || serverName || '').slice(0, 60),
      userId: req.user?.id ?? null,
      username: req.user?.username ?? null,
      ttl: Number(body.ttlSeconds) > 0 ? Number(body.ttlSeconds) * 1000 : undefined,
    });
    const ttlSeconds = Math.round((issued.expiresAt - now()) / 1000);
    return res.json({
      code: issued.code,
      secret: issued.secret,
      expiresAt: new Date(issued.expiresAt).toISOString(),
      ttlSeconds,
      origin: issued.origin,
      serverName: issued.serverName,
      deviceOrigin,
      alternates: issued.alternates || [],
      uri: buildPairUri({ ...issued, alternates: issued.alternates || [], ttlSeconds }),
      qrPath: `/api/pilotv/pair/${issued.code}/qr.svg`,
    });
  });

  // 秘密只在签发响应里出现过一次，服务端只留哈希，无法重算二维码内容，
  // 所以由签发页面把 uri 用 base64url 传上来渲染 —— 这样二维码里不会出现
  // 任何第三方服务，秘密也不会离开这台机器。
  router.get('/render.svg', authenticate, (req, res) => {
    const data = String(req.query.d || '');
    if (!data || data.length > 2048) return res.status(400).json({ error: 'bad payload' });
    let text;
    try {
      text = Buffer.from(data, 'base64url').toString('utf8');
    } catch {
      return res.status(400).json({ error: 'bad payload' });
    }
    if (!text.startsWith(PAIR_URI_SCHEME)) return res.status(400).json({ error: 'not a pair uri' });
    res.writeHead(200, {
      'content-type': 'image/svg+xml; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(qrSvg(text));
  });

  router.get('/status', authenticate, (req, res) => {
    const code = normalizeCode(req.query.code || '');
    return res.json({ code, ...store.inspect(code) });
  });

  // 兑换：唯一一个不需要登录的写操作，靠 secret + 试错上限保护。
  router.post('/redeem', requestLimiters.auth, async (req, res) => {
    const body = req.body || {};
    if (typeof body.secret !== 'string' || body.secret.length < 16) {
      return res.status(400).json({ error: 'secret 缺失', code: REDEEM_REASONS.badSecret });
    }
    const result = store.redeem({
      code: body.code,
      secret: body.secret,
      deviceName: body.deviceName,
      platform: body.platform,
      deviceId: typeof body.deviceId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(body.deviceId) ? body.deviceId : null,
    });
    if (!result.ok) {
      const status = result.reason === REDEEM_REASONS.badSecret ? 401
        : result.reason === REDEEM_REASONS.tooManyAttempts ? 429
          : result.reason === REDEEM_REASONS.alreadyUsed ? 409
            : 404;
      return res.status(status).json({ error: result.reason, code: result.reason, remaining: result.remaining });
    }
    // token 必须与浏览器同一套 JWT 的 userId（用户表里的真实 id），校验时
    // authenticateToken 会 getUserById(decoded.userId)。这里此前误用设备 id
    // （dev_xxx），用户表查不到 → 401「登录态失效」，配对台账虽写入但永远用不了。
    // 兜底：老记录/测试没有 userId 时回退到首个活跃用户，避免再次签发不可用 token。
    let tokenUserId = result.record?.userId;
    if (tokenUserId == null) {
      try { tokenUserId = userDb.getFirstUser()?.id ?? null; } catch { tokenUserId = null; }
    }
    const token = tokenFor({ id: tokenUserId, username: result.record?.username || result.device.username || 'pilotv' });
    try {
      await persist(store.snapshot());
    } catch (error) {
      // 落盘失败不能把已经发出去的 token 变成「未知状态」：设备记录只是台账，
      // 内存里已经有，重试交给下一次写入。
      console.error('[pilotv-pair] 设备台账写入失败:', error?.message || error);
    }
    return res.json({
      ok: true,
      token,
      tokenType: 'Bearer',
      device: result.device,
      origin: result.record.origin,
      alternates: result.record.alternates || [],
      deviceOrigin: result.record.deviceOrigin || '',
      serverName: result.record.serverName,
      expiresAt: new Date(now() + 7 * 24 * 3600 * 1000).toISOString(),
    });
  });

  router.get('/devices', authenticate, (req, res) => {
    return res.json({ devices: store.listDevices() });
  });

  router.delete('/devices/:id', authenticate, async (req, res) => {
    const removed = store.revoke(req.params.id);
    if (removed) {
      try { await persist(store.snapshot()); } catch { /* 台账失败不影响本次撤销结果 */ }
    }
    return res.json({ ok: removed });
  });

  return router;
}

export default createPilotVPairRouter;

// 网关的纯函数与端到端行为。端到端部分真起两个假后端，
// 用来确认「同一个前端入口」确实能按设备切到不同的后端。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import {
  DEVICE_COOKIE, DEVICE_HEADER, ADMIN_COOKIE, adminTokenFor, claimRegistryLock, classifyPath, compareVersions, createGateway,
  injectRuntime, loadConfigFromEnv, normalizeOrigin, readTlsOptions,
  readCookie, readDevices, resolveArtifactsOrigin, resolveBackend, resolveDeviceParam, resolveWeknoraUrl,
  slugify, verifyAdmin,
} from './pilotv_gateway.mjs';
import {
  DeviceRegistry, isPrivateHost, mergeRegistry, normalizeDeviceName, pruneDeadRenames, readRegistryFile,
  validateDeviceTarget,
} from './device_registry.mjs';
import { createSelfSignedCert, tlsCapability } from './selfSignedCert.mjs';

/** 端到端用例里的固定会话密钥，配合 send() 默认带的令牌使用。 */
const TEST_ADMIN_SECRET = 'test-admin-secret-do-not-use-in-prod';

const DEVICES = [
  { name: 'marc-linux-pc', origin: 'http://100.72.0.111:3001', backend: 'http://100.72.0.111:3001' },
  { name: 'leo-mac-studio', origin: 'http://100.117.103.34:3001', backend: 'http://100.117.103.34:3001' },
  { name: 'jx88', origin: 'http://100.108.86.109:3001', backend: 'http://100.108.86.109:3001' },
];

test('normalizeOrigin 只接受 http(s) 并去掉路径', () => {
  assert.equal(normalizeOrigin('http://100.0.0.1:3001/'), 'http://100.0.0.1:3001');
  assert.equal(normalizeOrigin('https://host:8443/a/b?c=1'), 'https://host:8443');
  assert.equal(normalizeOrigin('file:///etc/passwd'), null);
  assert.equal(normalizeOrigin('javascript:alert(1)'), null);
  assert.equal(normalizeOrigin('100.0.0.1:3001'), null);
  assert.equal(normalizeOrigin(''), null);
  assert.equal(normalizeOrigin(undefined), null);
});

test('slugify 生成的短标识可用于 ?d=', () => {
  assert.equal(slugify('MARC Linux PC'), 'marc-linux-pc');
  assert.equal(slugify('  jx88  '), 'jx88');
});

test('resolveDeviceParam 认 origin 和短标识，其余一律拒绝', () => {
  assert.equal(resolveDeviceParam('http://100.108.86.109:3001', DEVICES).origin, 'http://100.108.86.109:3001');
  assert.equal(resolveDeviceParam('jx88', DEVICES).origin, 'http://100.108.86.109:3001');
  assert.equal(resolveDeviceParam('marc-linux-pc', DEVICES).origin, 'http://100.72.0.111:3001');
  assert.equal(resolveDeviceParam('http://evil.example:3001', DEVICES).reason, 'unknown');
  assert.equal(resolveDeviceParam('169.254.169.254', DEVICES).reason, 'unknown');
  assert.equal(resolveDeviceParam('jx88', []).reason, 'unknown');
});

test('readCookie 只取自己那一个', () => {
  assert.equal(readCookie('a=1; pdv_backend=http%3A%2F%2Fjx%3A3001; b=2', DEVICE_COOKIE), 'http://jx:3001');
  assert.equal(readCookie('a=1', DEVICE_COOKIE), null);
  assert.equal(readCookie(undefined, DEVICE_COOKIE), null);
});

test('classifyPath 让成果台先于通用 /api', () => {
  assert.equal(classifyPath('/api/artifacts'), 'artifacts');
  assert.equal(classifyPath('/api/artifacts/abc'), 'artifacts');
  assert.equal(classifyPath('/api/artifacts/rooms'), 'artifacts');
  assert.equal(classifyPath('/api/artifacts/rooms/r1/messages'), 'artifacts');
  assert.equal(classifyPath('/artifacts-static/x.png'), 'artifacts');
  assert.equal(classifyPath('/rooms'), 'artifacts');
  assert.equal(classifyPath('/rooms/'), 'artifacts');
  assert.equal(classifyPath('/api/projects'), 'backend');
  assert.equal(classifyPath('/memory-dashboard'), 'backend');
  assert.equal(classifyPath('/ws'), 'socket');
  assert.equal(classifyPath('/shell'), 'socket');
  assert.equal(classifyPath('/assets/index.js'), 'static');
  assert.equal(classifyPath('/artifacts.json'), 'static');
});

const config = {
  devices: DEVICES,
  defaultBackend: 'http://127.0.0.1:3001',
  artifactsTarget: 'http://127.0.0.1:8799',
  artifactsPerDevice: true,
};
const request = (url, cookie) => ({ url, headers: cookie ? { cookie } : {} });

test('resolveBackend：?d= 优先于 Cookie，Cookie 再优先于默认后端', () => {
  assert.equal(resolveBackend(request('/?d=jx88'), config).origin, 'http://100.108.86.109:3001');
  assert.equal(resolveBackend(request('/', `${DEVICE_COOKIE}=http://100.72.0.111:3001`), config).origin, 'http://100.72.0.111:3001');
  assert.equal(resolveBackend(request('/'), config).origin, 'http://127.0.0.1:3001');
});

test('resolveBackend：Cookie 里的陌生地址被忽略，不能借它探测内网', () => {
  const resolved = resolveBackend(request('/', `${DEVICE_COOKIE}=http://169.254.169.254:80`), config);
  assert.equal(resolved.origin, 'http://127.0.0.1:3001');
  assert.equal(resolveBackend(request('/?d=http://evil.example'), config).unknownDevice, true);
});

test('成果台跟到设备自己那一份（端口单独配，不走 3001）', () => {
  const withPorts = [
    { name: '本机', origin: 'http://127.0.0.1:3001' },
    { name: 'jx88', origin: 'http://100.108.86.109:3001', artifactsPort: 8799 },
    { name: 'leo', origin: 'http://100.117.103.34:3002', artifactsPort: 8899 },
  ];
  // 远端设备用它们自己部署的成果台，端口来自设备记录，不是 PilotDeck 的 3001。
  assert.equal(resolveArtifactsOrigin('http://100.108.86.109:3001', config, withPorts), 'http://100.108.86.109:8799');
  assert.equal(resolveArtifactsOrigin('http://100.117.103.34:3002', config, withPorts), 'http://100.117.103.34:8899');
  // 本机用本机那份，不受设备记录影响。
  assert.equal(resolveArtifactsOrigin('http://127.0.0.1:3001', config, withPorts), 'http://127.0.0.1:8799');
  // 关闭跟随设备时一律用本机那份。
  assert.equal(resolveArtifactsOrigin('http://100.108.86.109:3001', { ...config, artifactsPerDevice: false }, withPorts), 'http://127.0.0.1:8799');
});

test('读设备清单时成果台端口不能被吞掉', () => {
  const parsed = readDevices(JSON.stringify({ devices: [
    { name: 'jx88', origin: 'http://100.108.86.109:3001', artifactsPort: 8799 },
    { name: '坏了', origin: 'http://100.9.9.9:3001', artifactsPort: 'abc' },
    { name: '越界', origin: 'http://100.9.9.8:3001', artifactsPort: 99999 },
  ] }), 'http://127.0.0.1:3001');
  // 本机会被 unshift 到最前面，所以按 origin 找，别按下标。
  const jx88 = parsed.find(d => d.origin === 'http://100.108.86.109:3001');
  assert.equal(jx88.artifactsPort, 8799, '合法端口必须带出来，否则远端会被误判成没部署成果台');
  assert.equal('artifactsPort' in parsed.find(d => d.origin === 'http://100.9.9.9:3001'), false, '非法端口不该进清单');
  assert.equal('artifactsPort' in parsed.find(d => d.origin === 'http://100.9.9.8:3001'), false, '越界端口不该进清单');
});

test('设备没部署成果台就如实报缺失，不甩到它的 3001', () => {
  const noArtifacts = [
    { name: 'jx88', origin: 'http://100.108.86.109:3001' },                  // 没配
    { name: 'leo', origin: 'http://100.117.103.34:3002', artifactsPort: 0 },   // 端口非法
    { name: 'marc', origin: 'http://100.72.0.111:3001', artifactsPort: 'abc' }, // 不是数字
    { name: 'x', origin: 'http://100.9.9.9:3001', artifactsPort: 99999 },      // 越界
  ];
  for (const device of noArtifacts) {
    assert.equal(resolveArtifactsOrigin(device.origin, config, noArtifacts), null, device.name + ' 应判为未部署');
  }
  // 分类器必须把成果 API 与成果页要用的静态资源交给 artifacts 上游，
  // 而不是普通后端；独立成果台页面已删除，不再有 /artifacts.html。
  assert.equal(classifyPath('/api/artifacts'), 'artifacts');
  assert.equal(classifyPath('/api/artifacts/workspace'), 'artifacts');
  assert.equal(classifyPath('/artifacts-static/vendor/model-viewer.min.js'), 'artifacts');
  assert.equal(classifyPath('/artifacts.html'), 'static');
  assert.equal(classifyPath('/api/projects'), 'backend');
});

test('injectRuntime 把当前后端写进页面', () => {
  const html = injectRuntime('<html><head></head><body></body></html>', { backend: 'http://jx:3001' });
  assert.match(html, /window\.__PILOTV__=/);
  assert.match(html, /http:\/\/jx:3001/);
  assert.equal(html.indexOf('__PILOTV__') < html.indexOf('</head>'), true);
});

test('resolveWeknoraUrl 跟着当前入口主机走，只换端口', () => {
  assert.equal(
    resolveWeknoraUrl({ headers: { host: '100.90.196.104:5186' } }, { weknoraPort: 8080 }),
    'http://100.90.196.104:8080',
  );
  // 没带端口的 Host 也要能用。
  assert.equal(
    resolveWeknoraUrl({ headers: { host: 'pilotv.local' } }, { weknoraPort: 18080 }),
    'http://pilotv.local:18080',
  );
  // IPv6 的方括号是 Host 的一部分，不能切。
  assert.equal(
    resolveWeknoraUrl({ headers: { host: '[fd00::1]:5186' } }, { weknoraPort: 8080 }),
    'http://[fd00::1]:8080',
  );
  // 反代在前面终止 TLS 时，按转发协议给 https，否则 iframe 会被浏览器判成混合内容。
  assert.equal(
    resolveWeknoraUrl({ headers: { host: 'a:5186', 'x-forwarded-proto': 'https' } }, { weknoraPort: 8080 }),
    'https://a:8080',
  );
});

test('resolveWeknoraUrl 优先用钉死的地址，端口非法或没有 Host 时返回 null', () => {
  assert.equal(
    resolveWeknoraUrl({ headers: { host: 'a:5186' } }, { weknoraUrl: 'http://docs.lan:9000/', weknoraPort: 8080 }),
    'http://docs.lan:9000',
  );
  assert.equal(
    resolveWeknoraUrl({ headers: { host: 'a:5186' } }, { weknoraUrl: 'not-a-url', weknoraPort: 8080 }),
    'http://a:8080',
  );
  assert.equal(resolveWeknoraUrl({ headers: { host: 'a:5186' } }, { weknoraPort: 0 }), null);
  assert.equal(resolveWeknoraUrl({ headers: {} }, { weknoraPort: 8080 }), null);
});

test('readDevices 去重、剔除非法项并补上本机设备', () => {
  const devices = readDevices(JSON.stringify({
    devices: [
      { name: 'jx88', origin: 'http://100.108.86.109:3001' },
      { name: '重复', origin: 'http://100.108.86.109:3001/' },
      { name: '坏地址', origin: 'not-a-url' },
      { name: '  ', origin: 'http://x:1' },
    ],
  }), 'http://127.0.0.1:3001');
  assert.deepEqual(devices.map(item => item.name), ['当前设备', 'jx88']);
});

test('readDevices 容忍坏 JSON', () => {
  assert.deepEqual(readDevices('not json', 'http://127.0.0.1:3001').map(item => item.origin), ['http://127.0.0.1:3001']);
});

// ---- 端到端 ----

function listen(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

const fakeBackend = label => (req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    backend: label,
    url: req.url,
    host: req.headers.host,
    forwardedHost: req.headers['x-forwarded-host'] || null,
    forwardedProto: req.headers['x-forwarded-proto'] || null,
  }));
};

async function withGateway(run) {
  const distDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pilotv-dist-'));
  await fsp.writeFile(path.join(distDir, 'index.html'), '<html><head><title>PilotV</title></head><body>ok</body></html>');
  await fsp.writeFile(path.join(distDir, 'devices.json'), '{"devices":[]}');
  const a = await listen(fakeBackend('A'));
  const b = await listen(fakeBackend('B'));
  const console = await listen(fakeBackend('LOCAL-CONSOLE'));
  const originA = `http://127.0.0.1:${a.port}`;
  const originB = `http://127.0.0.1:${b.port}`;
  const registryDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pilotv-reg-'));
  const c = await listen(fakeBackend('C'));
  const originC = `http://127.0.0.1:${c.port}`;
  const baseDevices = [
    { name: 'A机', origin: originA, backend: originA, artifactsPort: console.port },
    { name: 'B机', origin: originB, backend: originB, artifactsPort: console.port },
  ];
  const gatewayConfig = {
    distDir,
    devices: baseDevices,
    // C 不在基线里：它就是「用户在界面上现加的那台」。
    registry: new DeviceRegistry(path.join(registryDir, 'devices.local.json'), baseDevices),
    allowRegistryWrites: true,
    // 设备写操作的会话密钥。测试里的 send() 默认带上等值的 Bearer 令牌，
    // 模拟「已经通过首页拿到会话的客户端」。
    adminSecret: TEST_ADMIN_SECRET,
    defaultBackend: originA,
    artifactsTarget: `http://127.0.0.1:${console.port}`,
    artifactsPerDevice: true,
  };
  const gateway = createGateway(gatewayConfig);
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  const port = gateway.address().port;
  const get = (pathname, headers) => new Promise(resolve => {

    http.get({ host: '127.0.0.1', port, path: pathname, headers }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', error => resolve({ status: 0, body: error.message }));
  });
  // 默认带上管理员令牌 —— 大多数用例关心的是写操作之后的行为，不是鉴权本身。
  // 鉴权单独有用例覆盖；显式传 admin: false 可以关掉它。
  const send = (method, pathname, payload, headers, admin = true) => new Promise(resolve => {
    const auth = admin
      ? { authorization: `Bearer ${adminTokenFor(TEST_ADMIN_SECRET)}` }
      : {};
    const request = http.request(
      { host: '127.0.0.1', port, path: pathname, method, headers: { host: `127.0.0.1:${port}`, ...auth, ...headers } },
      res => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      },
    );
    request.on('error', error => resolve({ status: 0, body: error.message }));
    if (payload) request.write(typeof payload === 'string' ? payload : JSON.stringify(payload));
    request.end();
  });
  try { await run({ get, send, distDir, originA, originB, originC, consolePort: console.port, port, registry: gatewayConfig.registry, adminSecret: TEST_ADMIN_SECRET }); }
  finally {
    await new Promise(resolve => { gateway.closeAllConnections(); gateway.close(resolve); });
    await new Promise(resolve => { a.server.closeAllConnections(); a.server.close(resolve); });
    await new Promise(resolve => { b.server.closeAllConnections(); b.server.close(resolve); });
    await new Promise(resolve => { c.server.closeAllConnections(); c.server.close(resolve); });
    await new Promise(resolve => { console.server.closeAllConnections(); console.server.close(resolve); });
    await fsp.rm(distDir, { recursive: true, force: true });
  }
}

test('同一个入口按 ?d= 切到不同后端', async () => {
  await withGateway(async ({ get, originA, originB }) => {
    const first = await get('/api/projects');
    assert.equal(JSON.parse(first.body).backend, 'A');

    // 文档请求带上 ?d= 就会记住新设备，并把运行时信息注入页面。
    const switched = await get('/?d=' + encodeURIComponent(originB));
    assert.match(switched.headers['set-cookie'][0], new RegExp(`${DEVICE_COOKIE}=${encodeURIComponent(originB)}`));
    assert.match(switched.body, new RegExp(`window.__PILOTV__={"backend":"${originB.replace(/[/.]/g, '\\$&')}"`));

    // 记住之后，不带参数的 /api 也命中 B。
    const remembered = await get('/api/projects', { cookie: switched.headers['set-cookie'][0].split(';')[0] });
    assert.equal(JSON.parse(remembered.body).backend, 'B');
    assert.equal(JSON.parse(remembered.body).host, new URL(originB).host, '转发时应改写 Host');

    // 陌生设备不会变成开放代理：安静回落到默认后端，也不写设备 Cookie。
    // 首页现在无条件种一个 pdv_admin 会话 Cookie（设备写操作的凭据，与设备
    // 选择无关），所以这里查的是「有没有写 pdv_backend」，而不是整个响应头。
    const unknown = await get('/?d=http://127.0.0.1:1');
    assert.match(unknown.body, new RegExp(`window.__PILOTV__={"backend":"${originA.replace(/[/.]/g, '\\$&')}"`));
    const unknownCookies = [].concat(unknown.headers['set-cookie'] || []);
    assert.equal(unknownCookies.some(value => value.startsWith(`${DEVICE_COOKIE}=`)), false);
    assert.equal(unknownCookies.some(value => value.startsWith(`${ADMIN_COOKIE}=`)), true,
      '首页应当种下设备写操作的会话 Cookie');
    assert.equal(unknown.body.includes('unknownDevice":true'), true);
  });
});

test('成果台路由跟着设备走，与通用 /api 分开', async () => {
  await withGateway(async ({ get, send, originA, originB, originC, consolePort, port }) => {
    // 本机（包括选中本机自己）走本机成果台。
    assert.equal(JSON.parse((await get('/api/artifacts')).body).backend, 'LOCAL-CONSOLE');
    assert.equal(JSON.parse((await get('/api/artifacts', { cookie: `${DEVICE_COOKIE}=${originA}` })).body).backend, 'LOCAL-CONSOLE');
    assert.equal(JSON.parse((await get('/api/artifacts/abc')).body).backend, 'LOCAL-CONSOLE');
    // 通用 /api 不受影响，始终跟着设备走。
    assert.equal(JSON.parse((await get('/api/projects')).body).backend, 'A');

    // 装了自己成果台的远端设备：请求要发到它的成果台端口（这里指到假成果台），
    // 而不是它的 3001——那边只会回 B，证明请求没走错地方。
    await send('POST', '/api/pilotv/devices', { name: 'B机-装成果台', origin: originB, artifactsPort: consolePort },
      { origin: `http://127.0.0.1:${port}` });
    const viaSidecar = await get('/api/artifacts', { cookie: `${DEVICE_COOKIE}=${originB}` });
    assert.equal(JSON.parse(viaSidecar.body).backend, 'LOCAL-CONSOLE');

    // 没部署成果台的设备：如实回 503，不要甩到它的 3001 上去换一个来路不明的 404。
    await send('POST', '/api/pilotv/devices', { name: 'C机-没成果台', origin: originC },
      { origin: `http://127.0.0.1:${port}` });
    const missing = await get('/api/artifacts', { cookie: `${DEVICE_COOKIE}=${originC}` });
    assert.equal(missing.status, 503);
    assert.equal(JSON.parse(missing.body).error, 'device-has-no-artifacts');
  });
});

test('群聊 rooms API 跟随当前设备，不再固定转发到本机房间服务', async () => {
  const distDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pilotv-rooms-'));
  await fsp.writeFile(path.join(distDir, 'index.html'), '<html><head></head><body>ok</body></html>');
  await fsp.writeFile(path.join(distDir, 'devices.json'), '{"devices":[]}');
  const seen = [];
  const fakeArtifacts = label => (req, res) => {
    seen.push({
      label,
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization || null,
      cookie: req.headers.cookie || null,
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ artifacts: label, url: req.url }));
  };
  const backendA = await listen(fakeBackend('A'));
  const backendB = await listen(fakeBackend('B'));
  const localConsole = await listen(fakeArtifacts('LOCAL-ARTIFACTS'));
  const remoteConsole = await listen(fakeArtifacts('B-ARTIFACTS'));
  const originA = `http://127.0.0.1:${backendA.port}`;
  const originB = `http://127.0.0.1:${backendB.port}`;
  const gateway = createGateway({
    distDir,
    devices: [
      { name: '本机', origin: originA, backend: originA, artifactsPort: localConsole.port },
      { name: 'B机', origin: originB, backend: originB, artifactsPort: remoteConsole.port },
    ],
    defaultBackend: originA,
    artifactsTarget: `http://127.0.0.1:${localConsole.port}`,
    artifactsPerDevice: true,
    artifactsToken: 'gateway-artifacts-token',
  });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  const port = gateway.address().port;
  const request = (method, pathname, headers) => new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', error => resolve({ status: 0, body: error.message }));
    req.end();
  });
  try {
    // 默认（本机）仍然走本机成果台。
    const local = await request('GET', '/api/artifacts/rooms');
    assert.equal(local.status, 200);
    assert.equal(JSON.parse(local.body).artifacts, 'LOCAL-ARTIFACTS');

    // 切到 B 机：群聊列表/详情/消息/删除都跟着 B 机自己的成果台走。
    // 前端 Sidebar 用 X-PilotV-Device 头，iframe / Cookie 场景用 pdv_backend Cookie，两种都要认。
    for (const headers of [
      { [DEVICE_HEADER]: originB },
      { cookie: `${DEVICE_COOKIE}=${encodeURIComponent(originB)}` },
    ]) {
      const listed = await request('GET', '/api/artifacts/rooms', headers);
      assert.equal(listed.status, 200);
      assert.equal(JSON.parse(listed.body).artifacts, 'B-ARTIFACTS');
      assert.equal(JSON.parse(listed.body).url, '/api/artifacts/rooms');

      const messages = await request('GET', '/api/artifacts/rooms/room_1/messages', headers);
      assert.equal(JSON.parse(messages.body).artifacts, 'B-ARTIFACTS');
      assert.equal(JSON.parse(messages.body).url, '/api/artifacts/rooms/room_1/messages');

      const created = await request('POST', '/api/artifacts/rooms', headers);
      assert.equal(JSON.parse(created.body).artifacts, 'B-ARTIFACTS');
    }

    // /rooms 静态房间页和 rooms API 必须落在同一台设备的成果台，不能一个跟设备一个固定本机。
    const page = await request('GET', '/rooms', { cookie: `${DEVICE_COOKIE}=${encodeURIComponent(originB)}` });
    assert.equal(JSON.parse(page.body).artifacts, 'B-ARTIFACTS');
    assert.equal(JSON.parse(page.body).url, '/rooms');

    // 转发到成果台时不能把浏览器的 Cookie 带过去，Authorization 换成网关自己的令牌。
    const remoteSeen = seen.filter(item => item.label === 'B-ARTIFACTS');
    assert.ok(remoteSeen.length >= 4);
    for (const item of remoteSeen) {
      assert.equal(item.authorization, 'Bearer gateway-artifacts-token');
      assert.equal(item.cookie, null);
    }
  } finally {
    await new Promise(resolve => { gateway.closeAllConnections(); gateway.close(resolve); });
    for (const entry of [backendA, backendB, localConsole, remoteConsole]) {
      await new Promise(resolve => { entry.server.closeAllConnections(); entry.server.close(resolve); });
    }
    await fsp.rm(distDir, { recursive: true, force: true });
  }
});

test('转发时带上公网地址，成果台才知道链接该发给谁', async () => {
  await withGateway(async ({ send, port }) => {
    // Host 被改写成上游地址是代理的常规做法，但也因此丢了「用户是从哪个入口来的」。
    // 成果台要靠转发头把评审链接指回 PilotV 前端，不然发出来的是 8799 的 JSON 页。
    const response = await send('GET', '/api/artifacts', null, { host: `pilotv.example:${port}` });
    const payload = JSON.parse(response.body);
    assert.equal(payload.forwardedHost, `pilotv.example:${port}`);
    assert.equal(payload.forwardedProto, 'http');
    // 客户端自己带的转发头要被覆盖，不能让人伪造公网地址。
    const spoofed = await send('GET', '/api/artifacts', null, { host: `pilotv.example:${port}`, 'x-forwarded-host': 'evil.example' });
    assert.equal(JSON.parse(spoofed.body).forwardedHost, `pilotv.example:${port}`);
  });
});

test('静态资源、SPA 回退与目录穿越', async () => {
  await withGateway(async ({ get, distDir, originB }) => {
    assert.equal((await get('/devices.json')).status, 200);
    const deep = await get('/settings/general');
    assert.match(deep.body, /PilotV/);
    // 前端路由回退也必须注入运行时信息：漏掉一次，深链刷新就会丢掉当前设备。
    assert.match(deep.body, /window\.__PILOTV__=/);
    const deepOnDevice = await get('/p/general', { cookie: `${DEVICE_COOKIE}=${originB}` });
    assert.match(deepOnDevice.body, new RegExp(`window\\.__PILOTV__=\\{"backend":"${originB.replace(/[/.]/g, '\\$&')}"`));
    assert.equal((await get('/missing.js')).status, 404);
    // 穿越只会被当成前端路由回落到 index.html，不会读到 dist 之外的文件。
    const traversal = await get('/../../../../etc/passwd');
    assert.equal(traversal.body.includes('root:'), false);
    assert.match(traversal.body, /PilotV/);
    assert.equal(fs.existsSync(distDir), true);
  });
});

test('WebSocket upgrade 按当前设备转发', async () => {
  const seen = [];
  const upstreamSockets = [];
  const wss = http.createServer();
  wss.on('upgrade', (req, socket) => {
    seen.push(req.url);
    upstreamSockets.push(socket);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.write('hi-from-remote');
  });
  await new Promise(resolve => wss.listen(0, '127.0.0.1', resolve));
  const wsPort = wss.address().port;
  const origin = `http://127.0.0.1:${wsPort}`;
  const distDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pilotv-ws-'));
  await fsp.writeFile(path.join(distDir, 'index.html'), '<html><head></head></html>');
  const gateway = createGateway({
    distDir, devices: [{ name: 'WS机', origin, backend: origin }],
    defaultBackend: origin, artifactsTarget: origin, artifactsPerDevice: true,
  });
  // upgrade 之后的连接不再受 closeAllConnections 管辖，得自己收。
  const gatewaySockets = [];
  gateway.on('connection', socket => gatewaySockets.push(socket));
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));

  const payload = await new Promise((resolve, reject) => {
    const socket = net.connect(gateway.address().port, '127.0.0.1', () => {
      socket.write('GET /ws?token=abc HTTP/1.1\r\nHost: pilotv.local\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: x\r\nSec-WebSocket-Version: 13\r\n\r\n');
    });
    let data = '';
    socket.on('data', chunk => { data += chunk; if (data.includes('hi-from-remote')) { socket.destroy(); resolve(data); } });
    socket.on('error', reject);
    setTimeout(() => { socket.destroy(); reject(new Error('timeout')); }, 4000).unref();
  });

  assert.match(payload, /101 Switching Protocols/);
  assert.match(payload, /hi-from-remote/);
  assert.deepEqual(seen, ['/ws?token=abc']);

  for (const socket of gatewaySockets) socket.destroy();
  for (const socket of upstreamSockets) socket.destroy();
  await new Promise(resolve => gateway.close(resolve));
  await new Promise(resolve => wss.close(resolve));
  await fsp.rm(distDir, { recursive: true, force: true });
});
test('原生 Gateway 隧道：/gateway-ws 改写为 /ws 并固定转到 nativeGatewayTarget', async () => {
  // 假原生网关只认 /ws：收到别的路径就回 404，用它反证路径确实被改写。
  const seen = [];
  const upstreamSockets = [];
  const native = http.createServer();
  native.on('upgrade', (req, socket) => {
    seen.push(req.url);
    upstreamSockets.push(socket);
    if (req.url.split('?')[0] !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.write('hello-from-native');
  });
  await new Promise(resolve => native.listen(0, '127.0.0.1', resolve));
  const nativeOrigin = `http://127.0.0.1:${native.address().port}`;

  const distDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pilotv-native-ws-'));
  await fsp.writeFile(path.join(distDir, 'index.html'), '<html><head></head></html>');
  // 故意让默认后端指向一个会被拒绝的地址：原生隧道必须无视设备选择、钉死 nativeGatewayTarget。
  const gateway = createGateway({
    distDir, devices: [], defaultBackend: 'http://127.0.0.1:9',
    nativeGatewayTarget: nativeOrigin, artifactsPerDevice: true,
  });
  const gatewaySockets = [];
  gateway.on('connection', socket => gatewaySockets.push(socket));
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));

  const payload = await new Promise((resolve, reject) => {
    const socket = net.connect(gateway.address().port, '127.0.0.1', () => {
      socket.write('GET /gateway-ws?token=abc HTTP/1.1\r\nHost: 127.0.0.1:' + gateway.address().port + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: x\r\nSec-WebSocket-Version: 13\r\n\r\n');
    });
    let data = '';
    socket.on('data', chunk => { data += chunk; if (data.includes('hello-from-native')) { socket.destroy(); resolve(data); } });
    socket.on('error', reject);
    setTimeout(() => { socket.destroy(); reject(new Error('timeout')); }, 4000).unref();
  });

  assert.match(payload, /101 Switching Protocols/);
  assert.match(payload, /hello-from-native/);
  assert.deepEqual(seen, ['/ws?token=abc'], '上游收到的必须是改写后的 /ws，query 保留');

  for (const socket of gatewaySockets) socket.destroy();
  for (const socket of upstreamSockets) socket.destroy();
  await new Promise(resolve => gateway.close(resolve));
  await new Promise(resolve => native.close(resolve));
  await fsp.rm(distDir, { recursive: true, force: true });
});

test('loadConfigFromEnv 的原生网关目标：默认 18789 / 可禁用 / 可改端口', () => {
  assert.equal(loadConfigFromEnv({}).nativeGatewayTarget, 'http://127.0.0.1:18789');
  assert.equal(loadConfigFromEnv({ PILOTV_NATIVE_GATEWAY: '' }).nativeGatewayTarget, null);
  assert.equal(loadConfigFromEnv({ PILOTV_GATEWAY_PORT: '19999' }).nativeGatewayTarget, 'http://127.0.0.1:19999');
  assert.equal(loadConfigFromEnv({ PILOTV_NATIVE_GATEWAY: 'http://10.0.0.5:18888' }).nativeGatewayTarget, 'http://10.0.0.5:18888');
});

// 双上游夹具只使用合成清单；所有 TCP 连接（包括升级后的连接）都在 finally 回收。
async function withUpgradeGateway(run) {
  const servers = [];
  const sockets = new Set();
  const upgrades = { A: [], B: [] };
  const track = socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  };
  const start = async server => {
    servers.push(server);
    server.on('connection', track);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    return `http://127.0.0.1:${server.address().port}`;
  };
  try {
    const devices = [];
    for (const name of ['A', 'B']) {
      const server = http.createServer();
      server.on('upgrade', (req, socket) => {
        upgrades[name].push(req.url);
        socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n' +
          `Connection: Upgrade\r\nX-Test-Device: ${name}\r\n\r\n`);
      });
      devices.push({ name, origin: await start(server) });
    }
    const gateway = createGateway({ distDir: path.resolve('.'), devices, defaultBackend: devices[0].origin });
    const gatewayOrigin = await start(gateway);
    const attempt = (pathname, cookie) => new Promise((resolve, reject) => {
      const socket = net.connect(gateway.address().port, '127.0.0.1', () => {
        socket.write(`GET ${pathname} HTTP/1.1\r\nHost: ${new URL(gatewayOrigin).host}\r\n` +
          `Origin: ${gatewayOrigin}\r\n` +
          (cookie ? `Cookie: ${DEVICE_COOKIE}=${encodeURIComponent(cookie)}\r\n` : '') +
          'Connection: Upgrade\r\nUpgrade: websocket\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
      });
      track(socket);
      let raw = '';
      socket.setTimeout(3000, () => {
        socket.destroy();
        reject(new Error('升级响应未及时关闭连接'));
      });
      socket.on('data', chunk => { raw += chunk.toString('utf-8'); });
      socket.on('error', reject);
      socket.on('close', () => resolve(raw));
    });
    await run({ attempt, devices, upgrades });
  } finally {
    const closed = [...sockets].map(socket => new Promise(resolve => socket.once('close', resolve)));
    for (const socket of sockets) socket.destroy();
    await Promise.all(closed);
    await Promise.all(servers.map(server => new Promise((resolve, reject) => {
      if (!server.listening) return resolve();
      server.close(error => error ? reject(error) : resolve());
    })));
  }
}

for (const pathname of ['/ws', '/shell']) {
  test(`未知设备 ${pathname} 升级返回 409 且不连接任一上游`, async () => {
    await withUpgradeGateway(async ({ attempt, upgrades }) => {
      const raw = await attempt(`${pathname}?d=missing-device`);
      assert.match(raw, /^HTTP\/1\.1 409 Conflict\r\n/);
      assert.doesNotMatch(raw, /HTTP\/1\.1 101/);
      assert.deepEqual(upgrades, { A: [], B: [] });
    });
  });
}

test('有效设备并行升级按 query 选择 A/B，优先于相反 Cookie', async () => {
  await withUpgradeGateway(async ({ attempt, devices, upgrades }) => {
    for (const pathname of ['/ws', '/shell']) {
      const paths = devices.map(device => `${pathname}?d=${encodeURIComponent(device.origin)}`);
      const responses = await Promise.all([
        attempt(paths[0], devices[1].origin),
        attempt(paths[1], devices[0].origin),
      ]);
      for (const [index, name] of ['A', 'B'].entries()) {
        assert.match(responses[index], /^HTTP\/1\.1 101 Switching Protocols\r\n/);
        assert.match(responses[index], new RegExp(`X-Test-Device: ${name}\\r\\n`));
        assert.doesNotMatch(responses[index], new RegExp(`X-Test-Device: ${name === 'A' ? 'B' : 'A'}\\r\\n`));
        assert.equal(upgrades[name].at(-1), paths[index]);
      }
    }
    assert.equal(upgrades.A.length, 2);
    assert.equal(upgrades.B.length, 2);
  });
});

// ── 服务端设备注册表 ────────────────────────────────────────────────

test('只放行内网地址，云元数据和公网地址都不行', () => {
  assert.equal(isPrivateHost('100.72.0.111'), true);      // Tailscale
  assert.equal(isPrivateHost('192.168.1.20'), true);
  assert.equal(isPrivateHost('10.1.2.3'), true);
  assert.equal(isPrivateHost('172.16.0.9'), true);
  assert.equal(isPrivateHost('127.0.0.1'), true);
  assert.equal(isPrivateHost('localhost'), true);
  assert.equal(isPrivateHost('::1'), true);
  assert.equal(isPrivateHost('169.254.169.254'), false);  // 云元数据，绝不能代理
  assert.equal(isPrivateHost('169.254.1.1'), false);
  assert.equal(isPrivateHost('8.8.8.8'), false);
  assert.equal(isPrivateHost('example.com'), false);
  assert.equal(isPrivateHost('172.32.0.1'), false);       // 172.16/12 之外
});

test('校验设备地址：必须写明端口且必须是内网', () => {
  assert.equal(validateDeviceTarget('http://100.72.0.111:3001').ok, true);
  assert.equal(validateDeviceTarget('http://100.72.0.111').ok, false);          // 缺端口
  assert.equal(validateDeviceTarget('http://169.254.169.254:80').ok, false);    // 元数据
  assert.equal(validateDeviceTarget('http://example.com:3001').ok, false);       // 域名
  assert.equal(validateDeviceTarget('file:///etc/passwd').ok, false);
  assert.equal(validateDeviceTarget('  ').ok, false);
});

test('校验设备名', () => {
  assert.deepEqual(normalizeDeviceName('  我的   NAS  '), { ok: true, name: '我的 NAS' });
  assert.equal(normalizeDeviceName('   ').ok, false);
  assert.equal(normalizeDeviceName('x'.repeat(65)).ok, false);
});

test('注册表覆盖预置设备的名字、增删设备', () => {
  const base = [
    { name: 'marc-linux-pc', origin: 'http://100.72.0.111:3001', backend: 'http://100.72.0.111:3001' },
    { name: 'leo-mac-studio', origin: 'http://100.117.103.34:3001', backend: 'http://100.117.103.34:3001' },
  ];
  const merged = mergeRegistry(base, {
    added: [{ name: '书房机器', origin: 'http://192.168.1.30:3001' }],
    renamed: { 'http://100.72.0.111:3001': 'Marc 的 PC' },
    hidden: ['http://100.117.103.34:3001'],
  });
  assert.deepEqual(merged.map(device => device.name), ['Marc 的 PC', '书房机器']);
});

test('注册表文件损坏时退回空清单，不影响启动', () => {
  const file = path.join(os.tmpdir(), `pilotv-broken-${process.pid}.json`);
  fs.writeFileSync(file, '{ 这不是 json');
  assert.deepEqual(readRegistryFile(file), { added: [], renamed: {}, hidden: [] });
  fs.rmSync(file, { force: true });
});

test('切换设备后，浏览器加的设备也能被代理到（原来会回落本机）', async () => {
  await withGateway(async ({ get, send, originA, originB, originC, port }) => {
    const created = await send('POST', '/api/pilotv/devices', { name: '书房机器', origin: originC });
    assert.equal(created.status, 200);
    assert.deepEqual(JSON.parse(created.body).devices.map(device => device.name).sort(), ['A机', 'B机', '书房机器']);

    // 关键：它不在构建产物里，但网关现在认它了。
    const proxied = await get('/api/projects', { [DEVICE_HEADER]: originC });
    assert.equal(JSON.parse(proxied.body).backend, 'C');
  });
});

test('新增设备要同源，且拒绝公网和元数据地址', async () => {
  await withGateway(async ({ send, port }) => {
    const cross = await send('POST', '/api/pilotv/devices', { name: 'x', origin: 'http://192.168.1.5:3001' },
      { origin: 'http://evil.example.com', 'content-type': 'application/json' });
    assert.equal(cross.status, 403);

    const publicTarget = await send('POST', '/api/pilotv/devices', { name: '外网', origin: 'http://8.8.8.8:80' },
      { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' });
    assert.equal(publicTarget.status, 400);
    assert.match(JSON.parse(publicTarget.body).error, /不是内网地址/);

    const metadata = await send('POST', '/api/pilotv/devices', { name: '元数据', origin: 'http://169.254.169.254:80' },
      { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' });
    assert.equal(metadata.status, 400);

    const noPort = await send('POST', '/api/pilotv/devices', { name: '没端口', origin: 'http://192.168.1.5' },
      { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' });
    assert.equal(noPort.status, 400);
  });
});

test('改名和删除会同步给别的浏览器', async () => {
  await withGateway(async ({ send, port, originC }) => {
    await send('POST', '/api/pilotv/devices', { name: 'B机', origin: originC },
      { origin: `http://127.0.0.1:${port}` });
    const renamed = await send('POST', '/api/pilotv/devices', { name: '家里的 jx88', origin: originC },
      { origin: `http://127.0.0.1:${port}` });
    assert.equal(JSON.parse(renamed.body).devices.some(d => d.name === '家里的 jx88'), true);

    // 另一个浏览器（没有 Cookie、没有 localStorage）应该直接看到新名字。
    const listed = await send('GET', '/api/pilotv/devices');
    assert.equal(JSON.parse(listed.body).devices.some(d => d.name === '家里的 jx88'), true);

    const deleted = await send('DELETE', `/api/pilotv/devices?origin=${originC}`, null,
      { origin: `http://127.0.0.1:${port}` });
    assert.equal(JSON.parse(deleted.body).devices.some(d => d.origin === originC), false);
  });
});

// 写进去却没生效的改名必须当场被拒。旧版本照回 200，浏览器于是关掉窗口，
// 名字纹丝不动——这就是「改完保存不了」最像的一种：请求成功，改动没了。
test('改名没落进清单时接口自己报错，而不是回一个假的成功', async () => {
  await withGateway(async ({ send, port, registry }) => {
    // 让清单「假装没收到这次改名」，重现真正的故障现场。
    const readDevices = registry.devices.bind(registry);
    registry.devices = () => readDevices().map(device =>
      device.origin === 'http://100.108.86.109:3001' ? { ...device, name: '旧名字' } : device);

    const res = await send('POST', '/api/pilotv/devices', { name: '机房的 jx88', origin: 'http://100.108.86.109:3001' },
      { origin: `http://127.0.0.1:${port}` });
    assert.equal(res.status, 409);
    const body = JSON.parse(res.body);
    assert.match(body.error, /机房的 jx88/);
    // 回给浏览器的清单仍然是旧样子，别让它以为改成了。
    assert.equal(body.devices.some(d => d.name === '机房的 jx88'), false);

    registry.devices = readDevices;
    const ok = await send('POST', '/api/pilotv/devices', { name: '机房的 jx88', origin: 'http://100.108.86.109:3001' },
      { origin: `http://127.0.0.1:${port}` });
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.body).devices.some(d => d.name === '机房的 jx88'), true);
  });
});

test('保存时清掉对不上任何设备的改名残骸', () => {
  const base = [{ name: 'jx88', origin: 'http://100.108.86.109:3001' }];
  const pruned = pruneDeadRenames({
    added: [{ name: '新机器', origin: 'http://100.72.9.9:3001' }],
    renamed: {
      'http://100.108.86.109:3001': '改过的 jx88',
      'http://100.72.9.9:3001': '改过的新机器',
      'http://100.117.103.34:3001': '端口改前的名字',
    },
  }, base);
  assert.deepEqual(pruned, {
    'http://100.108.86.109:3001': '改过的 jx88',
    'http://100.72.9.9:3001': '改过的新机器',
  });
});

test('同一份设备清单只允许一个网关进程在用', async () => {
  const registryDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pilotv-lock-'));
  const registryFile = path.join(registryDir, 'devices.local.json');
  const lockFile = `${registryFile}.lock`;

  const mine = claimRegistryLock(registryFile);
  assert.equal(fs.readFileSync(lockFile, 'utf-8').trim(), String(process.pid));
  mine.release();
  assert.equal(fs.existsSync(lockFile), false);

  // 另一个活着的网关正拿着这份清单：新的这个必须起不来。
  const alive = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
  await new Promise(resolve => alive.once('spawn', resolve));
  fs.writeFileSync(lockFile, `${alive.pid}\n`);
  assert.throws(() => claimRegistryLock(registryFile), new RegExp(String(alive.pid)));
  alive.kill();
  await new Promise(resolve => alive.once('exit', resolve));

  // 进程早就没了的残锁不该把启动堵死。
  fs.writeFileSync(lockFile, `${alive.pid}\n`);
  const takeover = claimRegistryLock(registryFile);
  assert.equal(fs.readFileSync(lockFile, 'utf-8').trim(), String(process.pid));
  takeover.release();
});

// ── 多标签隔离 ────────────────────────────────────────────────────

test('请求头决定设备，优先于共享的 Cookie', () => {
  const config = { devices: DEVICES, defaultBackend: 'http://127.0.0.1:3001' };
  const backend = resolveBackend({
    url: '/api/projects',
    headers: { [DEVICE_HEADER]: 'http://100.108.86.109:3001', cookie: `${DEVICE_COOKIE}=http%3A%2F%2F100.72.0.111%3A3001` },
  }, config);
  assert.equal(backend.origin, 'http://100.108.86.109:3001');
  assert.equal(backend.source, 'header');
});

test('两个标签页各连一台设备，不会互相干扰', () => {
  const config = { devices: DEVICES, defaultBackend: 'http://127.0.0.1:3001' };
  // Cookie 停在 B 上（标签页 A 刚切过），但两个标签页的请求头各自说各话。
  const cookie = { cookie: `${DEVICE_COOKIE}=http%3A%2F%2F100.117.103.34%3A3001` };
  const tabA = resolveBackend({ url: '/api/projects', headers: { ...cookie, [DEVICE_HEADER]: 'http://100.72.0.111:3001' } }, config);
  const tabB = resolveBackend({ url: '/api/projects', headers: { ...cookie, [DEVICE_HEADER]: 'http://100.108.86.109:3001' } }, config);
  assert.equal(tabA.origin, 'http://100.72.0.111:3001');
  assert.equal(tabB.origin, 'http://100.108.86.109:3001');
});

test('请求头里的陌生地址不会被代理', () => {
  const backend = resolveBackend({
    url: '/api/projects',
    headers: { [DEVICE_HEADER]: 'http://169.254.169.254:80' },
  }, { devices: DEVICES, defaultBackend: 'http://127.0.0.1:3001' });
  assert.equal(backend.origin, 'http://127.0.0.1:3001');
  assert.equal(backend.source, 'default');
});

test('Cookie 仍然兜底：命令行和没有 JS 的客户端还能用', () => {
  const backend = resolveBackend({
    url: '/api/projects',
    headers: { cookie: `${DEVICE_COOKIE}=http%3A%2F%2F100.108.86.109%3A3001` },
  }, { devices: DEVICES, defaultBackend: 'http://127.0.0.1:3001' });
  assert.equal(backend.origin, 'http://100.108.86.109:3001');
  assert.equal(backend.source, 'cookie');
});

// ── 安全回归 ──────────────────────────────────────────────────────────
// 下面每条都对应一次审查发现，改坏了会立刻红。

test('设备写操作必须带会话凭据：裸客户端加不了设备', async () => {
  await withGateway(async ({ send, registry, originC, port }) => {
    const before = registry.devices().length;

    // 没有 Cookie、没有令牌 —— 这正是以前的 curl 能直接改清单的姿势。
    const anonymous = await send('POST', '/api/pilotv/devices', { name: '偷偷加的', origin: originC },
      { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' }, false);
    assert.equal(anonymous.status, 401);
    assert.equal(registry.devices().length, before, '被拒的请求不能改动设备清单');

    // 令牌写错一样不行。
    const wrong = await send('POST', '/api/pilotv/devices', { name: '偷偷加的', origin: originC },
      { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json',
        authorization: 'Bearer wrong-secret' });
    assert.equal(wrong.status, 401);

    // 带上首页种的那个会话 Cookie 就该通过 —— 浏览器界面正是这条路。
    const viaCookie = await send('POST', '/api/pilotv/devices', { name: '界面加的', origin: originC },
      { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json',
        cookie: `${ADMIN_COOKIE}=${adminTokenFor(TEST_ADMIN_SECRET)}` }, false);
    assert.equal(viaCookie.status, 200);
    assert.equal(registry.devices().some(d => d.name === '界面加的'), true);
  });
});

test('跨站请求即使拿着会话 Cookie 也被拒', async () => {
  await withGateway(async ({ send, originC, port }) => {
    const cross = await send('POST', '/api/pilotv/devices', { name: '跨站的', origin: originC },
      { origin: 'http://evil.example.com', 'content-type': 'application/json' });
    assert.equal(cross.status, 403, '令牌不能替代同源检查');
  });
});

test('verifyAdmin 只认等值签名', () => {
  const config = { adminSecret: 'secret-a' };
  const good = adminTokenFor('secret-a');
  assert.equal(verifyAdmin({ headers: { authorization: `Bearer ${good}` } }, config), true);
  assert.equal(verifyAdmin({ headers: { cookie: `${ADMIN_COOKIE}=${good}` } }, config), true);
  assert.equal(verifyAdmin({ headers: { authorization: `Bearer ${adminTokenFor('secret-b')}` } }, config), false);
  assert.equal(verifyAdmin({ headers: { authorization: 'Bearer secret-a' } }, config), false, '不能直接拿密钥当令牌');
  assert.equal(verifyAdmin({ headers: {} }, config), false);
  assert.equal(verifyAdmin({ headers: { authorization: `Bearer ${good}` } }, { adminSecret: '' }), false,
    '没配密钥时一律拒绝，不能退化成放行');
});

test('畸形 Cookie 不会把请求处理带崩', () => {
  // 单独一个 '%' 或截断的 %E4 都会让 decodeURIComponent 抛 URIError。
  assert.equal(readCookie('pdv_backend=%', DEVICE_COOKIE), '%');
  assert.equal(readCookie('pdv_backend=%E4', DEVICE_COOKIE), '%E4');
  assert.equal(readCookie('pdv_backend=%zz', DEVICE_COOKIE), '%zz');
  // 正常值照旧能解。
  assert.equal(readCookie('pdv_backend=http%3A%2F%2F100.1.1.1%3A3001', DEVICE_COOKIE), 'http://100.1.1.1:3001');
});

test('WebSocket 升级只放行 /ws 和 /shell', async () => {
  // 路由分类层面就要拦住：不是 socket 的路径连升级都不该考虑。
  assert.equal(classifyPath('/ws'), 'socket');
  assert.equal(classifyPath('/shell'), 'socket');
  assert.equal(classifyPath('/api/projects'), 'backend');
  assert.equal(classifyPath('/'), 'static');
});

test('端到端：非 socket 路径的升级请求拿不到隧道', async () => {
  await withGateway(async ({ port, originB }) => {
    // 直接发一个 upgrade 握手。路径不是 /ws 或 /shell，网关应当自己回 404，
    // 而不是把这条连接原样接到上游去 —— 这正是审查发现的绕过口。
    const attempt = async pathname => new Promise(resolve => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(
          `GET ${pathname} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          'Connection: Upgrade\r\nUpgrade: websocket\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
          'Sec-WebSocket-Version: 13\r\n\r\n',
        );
      });
      let raw = '';
      socket.setTimeout(3000, () => { socket.destroy(); resolve({ raw, closed: true }); });
      socket.on('data', chunk => {
        raw += chunk.toString('utf-8');
        if (raw.includes('\r\n\r\n')) { socket.destroy(); resolve({ raw, closed: false }); }
      });
      socket.on('error', () => resolve({ raw, closed: true }));
    });

    const denied = await attempt('/api/projects');
    assert.match(denied.raw, /^HTTP\/1\.1 404/, `不该隧道的路径应被拒，实得：${denied.raw.split('\r\n')[0]}`);

    // 带 Origin 的跨站握手同样要挡住。
    const crossOrigin = await new Promise(resolve => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(
          'GET /ws HTTP/1.1\r\n' +
          `Host: 127.0.0.1:${port}\r\n` +
          'Origin: http://evil.example.com\r\n' +
          'Connection: Upgrade\r\nUpgrade: websocket\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
          'Sec-WebSocket-Version: 13\r\n\r\n',
        );
      });
      let raw = '';
      socket.setTimeout(3000, () => { socket.destroy(); resolve({ raw }); });
      socket.on('data', chunk => {
        raw += chunk.toString('utf-8');
        if (raw.includes('\r\n\r\n')) { socket.destroy(); resolve({ raw }); }
      });
      socket.on('error', () => resolve({ raw }));
    });
    assert.match(crossOrigin.raw, /^HTTP\/1\.1 403/, `跨站升级应被拒，实得：${crossOrigin.raw.split('\r\n')[0]}`);
    assert.ok(originB);
  });
});

// --- HTTPS ------------------------------------------------------------------
//
// 安卓 Chrome 只在安全上下文里注册 Service Worker、才给「安装桌面应用」入口。
// 局域网 http://192.168.x.x:5186 不是安全上下文，SW 注册直接失败，浏览器永远
// 不给安装入口 —— manifest 写得再对都没用。所以网关必须真的能起 https。

/**
 * 自签证书由 selfSignedCert.mjs 生成：openssl 优先，退到 python cryptography。
 * 之前只认 openssl，于是这些 TLS 用例在 Windows 开发机上长期 skip ——
 * 也就是「网关真的会用 https 应答」这件事在本地从来没有被验证过。
 */
const TLS_CAPABILITY = tlsCapability();
const SKIP_TLS = TLS_CAPABILITY.ok ? false : TLS_CAPABILITY.reason;
function makeSelfSigned(dir) {
  return createSelfSignedCert(dir);
}

test('readTlsOptions: 两项齐全才启用 HTTPS，只给一半直接报错', () => {
  assert.equal(readTlsOptions({}), null);
  assert.equal(readTlsOptions({ PILOTV_TLS_CERT: '', PILOTV_TLS_KEY: '' }), null);
  // 半 TLS 半明文比干脆不加密更难排查，所以必须拒绝启动而不是降级。
  assert.throws(() => readTlsOptions({ PILOTV_TLS_CERT: '/tmp/x.pem' }), /必须同时设置/);
  assert.throws(() => readTlsOptions({ PILOTV_TLS_KEY: '/tmp/x.pem' }), /必须同时设置/);
  // 文件不存在也要报错，不能等到握手时才崩。
  assert.throws(() => readTlsOptions({ PILOTV_TLS_CERT: '/no/such.pem', PILOTV_TLS_KEY: '/no/such.pem' }), /PILOTV_TLS_CERT 不存在/);
});

test('readTlsOptions: 证书齐全时把内容读出来', { skip: SKIP_TLS }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilotv-tls-'));
  try {
    const paths = makeSelfSigned(dir);
    const tls = readTlsOptions({ PILOTV_TLS_CERT: paths.cert, PILOTV_TLS_KEY: paths.key });
    assert.ok(Buffer.isBuffer(tls.cert) && tls.cert.length > 0);
    assert.ok(Buffer.isBuffer(tls.key) && tls.key.length > 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('端到端：配了证书的网关真的用 https 应答，并带上 HSTS', { skip: SKIP_TLS }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilotv-tls-'));
  const distDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pilotv-dist-'));
  try {
    await fsp.writeFile(path.join(distDir, 'index.html'), '<!doctype html><title>PilotV</title>');
    const paths = makeSelfSigned(dir);
    const gateway = createGateway({
      distDir,
      devices: [],
      registry: null,
      registryFile: path.join(dir, 'devices.json'),
      adminSecret: TEST_ADMIN_SECRET,
      allowRegistryWrites: false,
      defaultBackend: 'http://127.0.0.1:3001',
      artifactsTarget: 'http://127.0.0.1:8799',
      artifactsPerDevice: true,
      tls: readTlsOptions({ PILOTV_TLS_CERT: paths.cert, PILOTV_TLS_KEY: paths.key }),
    });
    await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
    const port = gateway.address().port;

    const res = await new Promise(resolve => {
      const request = https.get(
        { host: '127.0.0.1', port, path: '/', rejectUnauthorized: false,
          headers: { host: `127.0.0.1:${port}` } },
        r => { r.resume(); resolve(r); },
      );
      request.on('error', error => resolve({ error }));
    });
    assert.ok(!res.error, `https 握手应成功：${res.error?.message}`);
    assert.equal(res.statusCode, 200);
    // HSTS：让浏览器别把这个源降级回 http，否则用户手输 http:// 会以为服务挂了。
    assert.equal(res.headers['strict-transport-security'], 'max-age=31536000');

    // 明文端口必须不再是可用的 HTTP 服务 —— 否则等于给了个降级入口。
    // TLS 服务器握手失败时直接断开、**一个字节都不回**，所以必须监听 close：
    // 只等 data/error 的话 socket 被对端销毁后没有任何事件，这个 Promise 永远不落定。
    const plain = await new Promise(resolve => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
      });
      let raw = '';
      const done = () => { socket.destroy(); resolve(raw); };
      socket.setTimeout(3000, done);
      socket.on('data', chunk => { raw += chunk.toString('utf-8'); done(); });
      socket.on('error', done);
      socket.on('close', () => resolve(raw));
    });
    assert.doesNotMatch(plain, /^HTTP\/1\.1 200/, '明文请求不该拿到正常响应');
    await new Promise(resolve => { gateway.closeAllConnections(); gateway.close(resolve); });
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
    await fsp.rm(distDir, { recursive: true, force: true });
  }
});

test('没配证书时网关仍然是 http（不因为新增 TLS 支持就改默认行为）', async () => {
  const distDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pilotv-dist-'));
  try {
    await fsp.writeFile(path.join(distDir, 'index.html'), '<!doctype html><title>PilotV</title>');
    const gateway = createGateway({
      distDir, devices: [], registry: null, registryFile: path.join(distDir, 'devices.json'),
      adminSecret: TEST_ADMIN_SECRET, allowRegistryWrites: false,
      defaultBackend: 'http://127.0.0.1:3001',
      artifactsTarget: 'http://127.0.0.1:8799', artifactsPerDevice: true,
    });
    await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
    const port = gateway.address().port;
    const res = await new Promise(resolve => {
      http.get({ host: '127.0.0.1', port, path: '/', headers: { host: `127.0.0.1:${port}` } }, r => {
        r.resume(); resolve(r);
      }).on('error', error => resolve({ error }));
    });
    assert.ok(!res.error, `http 应仍可用：${res.error?.message}`);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['strict-transport-security'], undefined);
    await new Promise(resolve => { gateway.closeAllConnections(); gateway.close(resolve); });
  } finally { await fsp.rm(distDir, { recursive: true, force: true }); }
});

// --- 协议感知转发（计划 P1.6 的前置：清单允许 https，转发就得真的会走 https） ---

test('resolveArtifactsOrigin：成果台端口跟着设备协议走', () => {
  const config = { artifactsPerDevice: true, defaultBackend: 'http://127.0.0.1:3001', artifactsTarget: 'http://127.0.0.1:8799' };
  const httpsDevice = [{ origin: 'https://marc.tail.ts.net:3001', artifactsPort: 8799 }];
  assert.equal(
    resolveArtifactsOrigin('https://marc.tail.ts.net:3001', config, httpsDevice),
    'https://marc.tail.ts.net:8799',
    '设备是 https 时成果台也必须 https，写死 http 会把这条路上所有成果台打死');

  const httpDevice = [{ origin: 'http://100.108.86.109:3001', artifactsPort: 8799 }];
  assert.equal(resolveArtifactsOrigin('http://100.108.86.109:3001', config, httpDevice),
    'http://100.108.86.109:8799', '纯 http 设备的行为不能被这次改动带偏');
});

test('转发到 https 后端：真的用 TLS 建连，并如实上报 x-forwarded-proto=https', { skip: SKIP_TLS }, async () => {
  // 这个用例钉的是一个「看起来完全不像 bug」的故障：devices.json 里写 https:// 之后，
  // 如果 forward() 恒用 http.request，就是拿明文 HTTP 去打 TLS 端口，
  // 用户只会看到「上游无响应：ERR_HTTP_PARSER_TRACE / socket hang up」。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilotv-tls-fwd-'));
  const distDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pilotv-dist-'));
  const registryDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pilotv-reg-'));
  try {
    await fsp.writeFile(path.join(distDir, 'index.html'), '<html><body>ok</body></html>');
    const paths = makeSelfSigned(dir);

    let seen = null;
    const secure = https.createServer({ cert: fs.readFileSync(paths.cert), key: fs.readFileSync(paths.key) }, (req, res) => {
      seen = { proto: req.headers['x-forwarded-proto'] || null, host: req.headers.host };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ backend: 'TLS-BACKEND', forwardedProto: seen.proto }));
    });
    await new Promise(resolve => secure.listen(0, '127.0.0.1', resolve));
    const secureOrigin = `https://127.0.0.1:${secure.address().port}`;
    const plain = await listen(fakeBackend('PLAIN-A'));
    const plainOrigin = `http://127.0.0.1:${plain.server.address().port}`;

    const devices = [
      { name: '明文机', origin: plainOrigin, backend: plainOrigin },
      { name: 'TLS机', origin: secureOrigin, backend: secureOrigin },
    ];
    const gateway = createGateway({
      distDir,
      devices,
      registry: new DeviceRegistry(path.join(registryDir, 'devices.local.json'), devices),
      allowRegistryWrites: false,
      adminSecret: TEST_ADMIN_SECRET,
      defaultBackend: plainOrigin,
      artifactsTarget: plainOrigin,
      artifactsPerDevice: false,
    });
    await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
    const port = gateway.address().port;

    const body = await new Promise(resolve => {
      http.get({
        host: '127.0.0.1', port, path: '/api/projects',
        headers: { [DEVICE_HEADER]: secureOrigin },
        // 网关用 rejectUnauthorized:false 连内网自签上游；这里客户端只管网关。
      }, res => {
        let text = '';
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, text }));
      }).on('error', error => resolve({ status: 0, text: error.message }));
    });

    assert.equal(body.status, 200, `转发到 https 后端必须成功，实际：${body.text}`);
    assert.equal(JSON.parse(body.text).backend, 'TLS-BACKEND');
    assert.equal(seen.proto, 'https',
      '成果台用 X-Forwarded-Proto 拼评审链接（artifacts_console.py），报成 http 就会生成连不上的链接');

    // 反向确认：纯 http 后端仍然报 http，这次改动没有把老行为带偏。
    const plainBody = await new Promise(resolve => {
      http.get({ host: '127.0.0.1', port, path: '/api/projects', headers: { [DEVICE_HEADER]: plainOrigin } },
        res => { let text = ''; res.on('data', c => { text += c; }); res.on('end', () => resolve(text)); })
        .on('error', error => resolve(error.message));
    });
    assert.equal(JSON.parse(plainBody).forwardedProto, 'http');

    await new Promise(resolve => { gateway.closeAllConnections(); gateway.close(resolve); });
    await new Promise(resolve => { secure.closeAllConnections(); secure.close(resolve); });
    await new Promise(resolve => { plain.server.close(resolve); });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await fsp.rm(distDir, { recursive: true, force: true });
    await fsp.rm(registryDir, { recursive: true, force: true });
  }
});
// --- 未知设备：从「静默回落」改成「如实报错」（计划 P1.6） ---------------------

test('未知设备的 API 请求显式失败，不再把本机数据冒充成目标机', async () => {
  await withGateway(async ({ get, originA }) => {
    // 点名一台清单里没有的机器。
    const hit = await get('/api/projects?d=' + encodeURIComponent('http://10.9.9.9:3001'));
    assert.equal(hit.status, 409, 'API 请求不能静默打到本机');
    const body = JSON.parse(hit.body);
    assert.equal(body.error, 'unknown-device');
    assert.match(body.message, /清单里没有这台设备/);
    assert.match(body.message, /http:\/\/10\.9\.9\.9:3001/, '要把用户点的那个地址原样说回去');
    assert.match(body.message, new RegExp(originA.replace(/[/.]/g, '\\$&')), '要顺手列出当前可用的设备');
    assert.equal(body.backend, undefined, '绝不能带 backend 字段骗过前端');
  });
});

test('未知设备的文档请求仍然回落到本机，但把原因注入运行时', async () => {
  await withGateway(async ({ get }) => {
    const page = await get('/?d=' + encodeURIComponent('http://10.9.9.9:3001'));
    assert.equal(page.status, 200, '文档请求要能打开，否则用户连报错都看不到');
    assert.match(page.body, /"unknownDevice":true/);
    assert.match(page.body, /unknownDeviceProblem/, '原因必须一路走到界面上');
    assert.match(page.body, /knownDevices/, '顺手给出可用清单，前端才能直接提示');
    // 仍然不能变成开放代理：不写设备 Cookie。
    const cookies = [].concat(page.headers['set-cookie'] || []);
    assert.equal(cookies.some(value => value.startsWith(`${DEVICE_COOKIE}=`)), false);
  });
});

test('Cookie 里的陈旧设备：回落本机但留下原因，不把人锁死', async () => {
  await withGateway(async ({ get }) => {
    const page = await get('/', { cookie: `${DEVICE_COOKIE}=http://renamed-away:3001` });
    assert.equal(page.status, 200);
    // 陈旧选择同样如实标记，并且原因里带上是哪个地址留下的残留 ——
    // 排障时「谁的 Cookie 把我锁在本机」正是最难自己发现的一环。
    assert.match(page.body, /"unknownDevice":true/);
    assert.match(page.body, /stale-selection:http:\/\/renamed-away:3001/);
    // 数据照常来自默认后端：设备改名不该让页面变成 409。
    const api = await get('/api/projects', { cookie: `${DEVICE_COOKIE}=http://renamed-away:3001` });
    assert.equal(api.status, 200, '陈旧 Cookie 走回落而不是 409，否则用户会被自己的 Cookie 锁死');
  });
});

test('陌生地址永远不会因为报错而变成转发目标（安全边界）', async () => {
  await withGateway(async ({ get }) => {
    for (const raw of ['http://169.254.169.254:80', 'http://evil.example:9999']) {
      const hit = await get('/api/projects?d=' + encodeURIComponent(raw));
      assert.equal(hit.status, 409, `${raw} 必须被拒绝`);
      assert.notEqual(hit.body.includes('metadata'), true);
    }
  });
});

// ---- 启动即同步：把「记得手工拷 devices.json」这个隐性要求消掉 ----

test('启动时自动把 public/devices.json 同步进 dist（漏拷曾是切不过去的根因）', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pilotv-boot-'));
  try {
    const publicDir = path.join(dir, 'public');
    const distDir = path.join(dir, 'dist');
    await fsp.mkdir(publicDir, { recursive: true });
    await fsp.mkdir(distDir, { recursive: true });
    await fsp.writeFile(path.join(publicDir, 'devices.json'), JSON.stringify({
      devices: [{ name: 'pc', origin: 'http://pc.tailnet.ts.net:3001', artifactsPort: 8799 }],
    }));
    await fsp.writeFile(path.join(distDir, 'devices.json'), '{"devices":[{"name":"stale","origin":"http://old:3001"}]}');
    const config = loadConfigFromEnv({
      PILOTV_DIST: distDir,
      PILOTV_DEVICES: path.join(publicDir, 'devices.json'),
      PILOTV_REGISTRY: path.join(dir, 'devices.local.json'),
    });
    assert.equal(config.manifestSync.synced, true);
    assert.deepEqual(JSON.parse(await fsp.readFile(path.join(distDir, 'devices.json'), 'utf-8')).devices,
      [{ name: 'pc', origin: 'http://pc.tailnet.ts.net:3001', artifactsPort: 8799 }]);
    assert.ok(config.devices.some(device => device.origin === 'http://pc.tailnet.ts.net:3001'));
  } finally { await fsp.rm(dir, { recursive: true, force: true }); }
});

test('启动同步：源清单有占位符时报出来但不拦启动，且不把坏清单扩散给浏览器', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pilotv-boot-bad-'));
  try {
    const publicDir = path.join(dir, 'public');
    const distDir = path.join(dir, 'dist');
    await fsp.mkdir(publicDir, { recursive: true });
    await fsp.mkdir(distDir, { recursive: true });
    await fsp.writeFile(path.join(publicDir, 'devices.json'), JSON.stringify({
      devices: [
        { name: 'good', origin: 'http://good.example:3001' },
        { name: 'placeholder', origin: 'http://REPLACE_ME:3001' },
      ],
    }));
    await fsp.writeFile(path.join(distDir, 'devices.json'), '{"devices":[{"name":"last-known-good","origin":"http://good.example:3001"}]}');
    const config = loadConfigFromEnv({
      PILOTV_DIST: distDir,
      PILOTV_DEVICES: path.join(publicDir, 'devices.json'),
      PILOTV_REGISTRY: path.join(dir, 'devices.local.json'),
    });
    assert.equal(config.manifestSync.synced, false);
    assert.equal(config.manifestSync.reason, 'source-invalid');
    assert.ok(config.devices.some(device => device.origin === 'http://good.example:3001'));
    const browser = JSON.parse(await fsp.readFile(path.join(distDir, 'devices.json'), 'utf-8'));
    assert.equal(browser.devices[0].name, 'last-known-good');
  } finally { await fsp.rm(dir, { recursive: true, force: true }); }
});

test('MagicDNS 名称（*.tail<hex>.ts.net）算内网：清单改用域名后不能把它挡在门外', () => {
  assert.equal(isPrivateHost('marc-pc.tail2b98e5.ts.net'), true);
  assert.equal(isPrivateHost('Leo-s-Mac-Studio.TAIL2B98E5.TS.NET'), true); // 大小写不敏感
  assert.equal(validateDeviceTarget('http://marc-pc.tail2b98e5.ts.net:3001').ok, true);
});

test('但 .ts.net 不等于「整个后缀都放行」：形状不对一律拒绝', () => {
  assert.equal(isPrivateHost('evil.ts.net'), false);                 // 少了 tail<hex> 这一段
  assert.equal(isPrivateHost('tail2b98e5.ts.net'), false);           // 少了主机名
  assert.equal(isPrivateHost('marc-pc.tail2b98e5.ts.net.evil.com'), false); // 后缀伪装
  assert.equal(isPrivateHost('marc-pc.tailxyz.ts.net'), false);      // 网络后缀不是十六进制
  assert.equal(validateDeviceTarget('http://evil.ts.net:3001').ok, false);
});

test('扫码配对接口转发给后端，不再被设备管理接口吞掉', async () => {
  await withGateway(async ({ get, send, originB, port }) => {
    // 旧行为：POST /pair/new 被 handleRegistryApi 当成新增设备，回 400「设备名不能为空」。
    const issued = await send('POST', '/api/pilotv/pair/new',
      { origin: `http://127.0.0.1:${port}`, deviceOrigin: originB });
    assert.equal(issued.status, 200);
    const payload = JSON.parse(issued.body);
    assert.equal(payload.backend, 'A');
    assert.equal(payload.url, '/api/pilotv/pair/new');

    // 二维码 SVG 与已配对设备列表同样要真转发，不能被回成设备清单 JSON。
    const svg = await get('/api/pilotv/pair/render.svg?d=Zm9v');
    assert.equal(JSON.parse(svg.body).url, '/api/pilotv/pair/render.svg?d=Zm9v');
    const pairedDevices = await get('/api/pilotv/pair/devices');
    assert.equal(JSON.parse(pairedDevices.body).backend, 'A');

    // 按设备头转发到 B，不能悄悄落在默认后端上。
    const bound = await send('POST', '/api/pilotv/pair/new',
      { origin: `http://127.0.0.1:${port}`, deviceOrigin: originB },
      { [DEVICE_HEADER]: originB });
    assert.equal(JSON.parse(bound.body).backend, 'B');

    // 网关自己的设备清单接口照旧生效。
    const registry = await get('/api/pilotv/devices');
    assert.equal(registry.status, 200);
    assert.ok(Array.isArray(JSON.parse(registry.body).devices));
  });
});

test('电脑端升级模式接口转发给后端，不被设备管理接口吞掉', async () => {
  await withGateway(async ({ get, send, originB }) => {
    const read = await get('/api/pilotv/update-mode');
    assert.equal(read.status, 200);
    assert.equal(JSON.parse(read.body).backend, 'A');
    assert.equal(JSON.parse(read.body).url, '/api/pilotv/update-mode');

    const written = await send('PUT', '/api/pilotv/update-mode', { mode: 'auto' },
      { [DEVICE_HEADER]: originB });
    assert.equal(written.status, 200);
    assert.equal(JSON.parse(written.body).backend, 'B');
    assert.equal(JSON.parse(written.body).url, '/api/pilotv/update-mode');
  });
});

test('/pair?d= 会把设备选择带到后续配对请求', async () => {
  await withGateway(async ({ get, originB }) => {
    const page = await get('/pair?d=' + encodeURIComponent(originB));
    assert.equal(page.status, 200);
    assert.match(page.body, /__PILOTV_DEVICE__/);
    const cookies = page.headers['set-cookie'] || [];
    assert.ok(cookies.some(item => item.startsWith(DEVICE_COOKIE + '=')), '应写入设备 Cookie');
    assert.ok(cookies[0].includes(encodeURIComponent(originB)), 'Cookie 应指向 ?d= 指定的设备');
  });
});

// /download/ 是手机拿安装包的唯一入口：它必须由网关自己发，不能塞进 dist
// （每次部署都会重建 dist，包会被顺手删掉），也不能只认一层以上的路径。
test('/download 直接发安装包，拒绝子路径与穿目录', async () => {
  const distDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pilotv-dist-'));
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pilotv-dl-'));
  const downloadDir = path.join(root, 'downloads');
  await fsp.mkdir(downloadDir, { recursive: true });
  await fsp.writeFile(path.join(distDir, 'index.html'), '<html><head><title>PilotV</title></head></html>');
  const apk = Buffer.from('PK\u0003\u0004-pilotv-fake-apk', 'binary');
  await fsp.writeFile(path.join(downloadDir, 'pilotv-android-latest.apk'), apk);
  // 放在 downloads 的**上一级**：任何穿目录成功的请求都能读到它。
  await fsp.writeFile(path.join(root, 'secret.txt'), 'TOP-SECRET');

  const gateway = createGateway({
    distDir,
    downloadDir,
    devices: [],
    registry: null,
    registryFile: path.join(root, 'devices.json'),
    adminSecret: TEST_ADMIN_SECRET,
    allowRegistryWrites: false,
    defaultBackend: 'http://127.0.0.1:3001',
    artifactsTarget: 'http://127.0.0.1:8799',
    artifactsPerDevice: true,
  });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  const port = gateway.address().port;

  const get = pathname => new Promise(resolve => {
    http.get({ host: '127.0.0.1', port, path: pathname }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', error => resolve({ status: 0, body: Buffer.from(error.message) }));
  });

  try {
    const ok = await get('/download/pilotv-android-latest.apk');
    assert.equal(ok.status, 200);
    assert.equal(ok.body.toString('binary'), apk.toString('binary'));
    // MIME 不对的话安卓浏览器会存成 .bin，点了装不上。
    assert.match(ok.headers['content-type'], /android\.package-archive/);
    assert.match(ok.headers['content-disposition'], /attachment; filename="pilotv-android-latest\.apk"/);

    const missing = await get('/download/pilotv-9.9.9.apk');
    assert.equal(missing.status, 404);

    for (const evil of ['/download/%2e%2e%2fsecret.txt', '/download/sub/dir.apk', '/download/%E0%A4%A']) {
      const res = await get(evil);
      assert.equal(res.status, 400, `${evil} 应被拒绝`);
      assert.ok(!res.body.toString().includes('TOP-SECRET'), `${evil} 不能读到 downloads 之外的文件`);
    }

    // 普通静态文件仍然照常工作，别把 /download 的拦截泄漏到其它路径。
    const index = await get('/');
    assert.equal(index.status, 200);
  } finally {
    await new Promise(resolve => { gateway.closeAllConnections(); gateway.close(resolve); });
    await fsp.rm(root, { recursive: true, force: true });
    await fsp.rm(distDir, { recursive: true, force: true });
  }
});

// 安卓「设置里检查更新」必须拿到真实版本清单，而不是被 /api/ 代理转给后端。
test('/api/android/update/info 与 download 由网关就地处理', async () => {
  const distDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pilotv-dist-'));
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pilotv-upd-'));
  const downloadDir = path.join(root, 'downloads');
  await fsp.mkdir(downloadDir, { recursive: true });
  await fsp.writeFile(path.join(distDir, 'index.html'), '<html><head><title>PilotV</title></head></html>');
  const apk = Buffer.concat([Buffer.from('PK\u0003\u0004-pilotv-fake-apk-'), Buffer.alloc(2048, 0x41)]);
  const sha256 = crypto.createHash('sha256').update(apk).digest('hex');
  await fsp.writeFile(path.join(downloadDir, 'pilotv-android-latest.apk'), apk);
  await fsp.writeFile(path.join(downloadDir, 'android-version.json'), JSON.stringify({
    versionName: '0.5.0', versionCode: 14, apk: 'pilotv-android-latest.apk',
    sha256, notes: '完整 Web 模式与设置页更新', updatedAt: '2026-12-24',
  }));

  const gateway = createGateway({
    distDir,
    downloadDir,
    devices: [],
    registry: null,
    registryFile: path.join(root, 'devices.json'),
    adminSecret: TEST_ADMIN_SECRET,
    allowRegistryWrites: false,
    defaultBackend: 'http://127.0.0.1:3001',
    artifactsTarget: 'http://127.0.0.1:8799',
    artifactsPerDevice: true,
  });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  const port = gateway.address().port;
  const get = pathname => new Promise(resolve => {
    http.get({ host: '127.0.0.1', port, path: pathname }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', error => resolve({ status: 0, body: Buffer.from(error.message) }));
  });

  try {
    const older = await get('/api/android/update/info?v=0.4.0&c=13');
    assert.equal(older.status, 200);
    const info = JSON.parse(older.body.toString());
    assert.equal(info.latest, '0.5.0');
    assert.equal(info.versionCode, 14);
    assert.equal(info.hasUpdate, true);
    assert.equal(info.downloadUrl, '/api/android/update/download');
    assert.equal(info.sha256, sha256);
    assert.equal(info.size, apk.length);

    const same = await get('/api/android/update/info?v=0.5.0&c=14');
    assert.equal(JSON.parse(same.body.toString()).hasUpdate, false);

    // 旧版客户端按 /api/update/info?v=&c= 查询，也应得到安卓版本信息。
    const legacy = await get('/api/update/info?v=0.4.0&c=13');
    assert.equal(JSON.parse(legacy.body.toString()).latest, '0.5.0');

    const file = await get('/api/android/update/download');
    assert.equal(file.status, 200);
    assert.equal(file.body.toString('binary'), apk.toString('binary'));
    assert.match(file.headers['content-type'], /android\.package-archive/);
    assert.equal(file.headers['x-pilotv-apk-sha256'], sha256);
    assert.ok(compareVersions('0.10.0', '0.9.0') > 0, '版本号按数值段比较');
    assert.ok(compareVersions('0.4.0', '0.5.0') < 0);
  } finally {
    await new Promise(resolve => { gateway.closeAllConnections(); gateway.close(resolve); });
    await fsp.rm(root, { recursive: true, force: true });
    await fsp.rm(distDir, { recursive: true, force: true });
  }
});

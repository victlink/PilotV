#!/usr/bin/env node
/**
 * Publish the signed-in WorkBuddy desktop gateway for executors that live
 * outside the desktop process tree (e.g. the PilotDeck gateway on port 18789,
 * which has no CODEBUDDY_GATEWAY_* environment variables).
 *
 * Run from a terminal started by the WorkBuddy desktop app, once after every
 * WorkBuddy restart: both the port and the gateway password change on restart.
 *
 * The snapshot contains a local gateway bearer token. It is written with
 * owner-only permissions; do not share it or commit it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const password = process.env.CODEBUDDY_GATEWAY_PASSWORD || process.env.WORKBUDDY_GATEWAY_PASSWORD;
if (!password) {
  console.error('[pilotv] no gateway password in environment. Run this from a WorkBuddy terminal.');
  process.exit(1);
}

const source = process.env.CODEBUDDY_GATEWAY_URL
  || process.env.WORKBUDDY_GATEWAY_URL
  || process.env.CODEBUDDY_SERVICE_PROXY_URL
  || '';
let endpoint = '';
try {
  const u = new URL(source);
  if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
    endpoint = `http://127.0.0.1:${u.port || 80}`;
  }
} catch {
  /* handled below */
}
if (!endpoint) {
  console.error('[pilotv] cannot determine local gateway port from environment.');
  process.exit(1);
}

const res = await fetch(`${endpoint}/api/v1/auth/status`, {
  headers: { Authorization: `Bearer ${password}` },
  signal: AbortSignal.timeout(6000),
});
const body = await res.json().catch(() => ({}));
if (!body?.authenticated) {
  console.error(`[pilotv] gateway at ${endpoint} refused the credentials; nothing published.`);
  process.exit(1);
}

const home = process.env.PILOTDECK_HOME || path.join(os.homedir(), '.pilotdeck');
const target = path.join(home, 'workbuddy-gateway.json');
fs.writeFileSync(
  target,
  `${JSON.stringify({ endpoint, password, publishedAt: new Date().toISOString() }, null, 2)}\n`,
  { mode: 0o600 },
);
console.log(`[pilotv] published authenticated gateway ${endpoint} -> ${target}`);

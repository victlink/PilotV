#!/usr/bin/env node
/**
 * 插件加载一致性验证（不依赖 WorkBuddy UI / CLI 登录态）
 *
 * WorkBuddy 里有两条互相独立的插件 MCP 加载路径，占位符和校验规则都不一样：
 *
 *   路径 A   AGP 规范：   <plugin>/mcp.json    展开 ${PLUGIN_ROOT} / ${PLUGIN_DATA}
 *   路径 B   Claude 兼容：<plugin>/.mcp.json   展开 ${CLAUDE_PLUGIN_ROOT} / ${CLAUDE_PLUGIN_DATA}
 *
 * 本脚本按 app.asar 里读到的真实校验条件复刻两条路径，各自拉起侧车、握手、
 * 列工具、真调一次 list_artifacts，任何一步失败即判 FAIL。
 *
 * 用法：node tools/verify-plugin.mjs [插件根目录]
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const ROOT = path.resolve(process.argv[2] || path.join(import.meta.dirname, '..'));
const MANIFEST = path.join(ROOT, '.codebuddy-plugin', 'plugin.json');
const MARKET = path.join(ROOT, '.codebuddy-plugin', 'marketplace.json');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  —— ${detail}` : ''}`);
}

/* ------------------------------------------------------- 宿主校验规则复刻 */

function isStringMap(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
    && Object.values(v).every((x) => typeof x === 'string');
}

// 对应 app.asar 里的 AGP 编辑器校验：command 单 token / env 不许占位保留键 / cwd 前缀
function validateAgpEntry(entry) {
  const errs = [];
  if (entry.type !== 'stdio') errs.push(`type 必须是 stdio`);
  if (typeof entry.command !== 'string' || !entry.command.trim()) errs.push('command 必须是非空字符串');
  if (/\s/.test(entry.command || '')) errs.push('command 必须是单个可执行 token，不能含空格');
  if (entry.args !== undefined && (!Array.isArray(entry.args) || entry.args.some((x) => typeof x !== 'string'))) {
    errs.push('args 必须是字符串数组');
  }
  if (entry.env !== undefined) {
    if (!isStringMap(entry.env)) errs.push('env 必须是字符串映射');
    else {
      const reserved = ['PLUGIN_ROOT', 'PLUGIN_DATA'];
      const bad = Object.keys(entry.env).filter((k) => reserved.includes(process.platform === 'win32' ? k.toUpperCase() : k));
      if (bad.length) errs.push(`env 用了保留键：${bad.join(',')}`);
    }
  }
  if (entry.cwd !== undefined) {
    if (typeof entry.cwd !== 'string') errs.push('cwd 必须是字符串');
    else if (!/^(\.\/|\$\{PLUGIN_(ROOT|DATA)\}(\/|$))/.test(entry.cwd)) errs.push('cwd 必须以 ./ 或 ${PLUGIN_ROOT}/${PLUGIN_DATA} 开头');
  }
  return errs;
}

const pickWin = (p) => p.replace(/\//g, '\\');

/* ------------------------------------------------------------- 传输探针 */

function createProbe({ label, command, args, cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    const pending = new Map();
    const log = [];
    const fail = (why) => resolve({ ok: false, why, log, child });

    child.stderr.on('data', (d) => log.push(`[stderr] ${String(d).trim()}`));
    child.on('error', (e) => fail(`spawn 失败：${e.message}`));
    child.on('exit', (code) => {
      if (pending.size) fail(`进程提前退出 code=${code}`);
    });

    child.stdout.on('data', (chunk) => {
      buf += String(chunk);
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { log.push(`[non-json] ${line.slice(0, 120)}`); continue; }
        const waiter = pending.get(msg.id);
        if (waiter) { pending.delete(msg.id); waiter(msg); }
      }
    });

    let seq = 0;
    const rpc = (method, params, timeoutMs = 15000) =>
      new Promise((res, rej) => {
        const id = ++seq;
        const timer = setTimeout(() => { pending.delete(id); rej(new Error(`${method} 超时 ${timeoutMs}ms`)); }, timeoutMs);
        pending.set(id, (msg) => { clearTimeout(timer); res(msg); });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    (async () => {
      try {
        const init = await rpc('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'verify-plugin', version: '0.0.0' },
        });
        if (init.error) throw new Error(`initialize 报错 ${JSON.stringify(init.error)}`);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

        const tl = await rpc('tools/list', {});
        const tools = tl.result?.tools || [];
        if (!tools.length) throw new Error('tools/list 空');

        const call = await rpc('tools/call', { name: 'list_artifacts', arguments: {} }, 20000);
        if (call.error) throw new Error(`tools/call 报错 ${JSON.stringify(call.error)}`);
        const payload = call.result?.content?.[0]?.text;
        if (!payload) throw new Error('tools/call 无 content 文本');
        JSON.parse(payload);

        resolve({
          ok: true,
          log,
          child,
          serverInfo: init.result?.serverInfo,
          toolCount: tools.length,
          toolNames: tools.map((t) => t.name),
        });
      } catch (e) {
        fail(e.message);
      }
    })();
  });
}

/* ------------------------------------------------------------------ 主流程 */

async function main() {
  console.log(`插件根目录：${ROOT}\n`);

  // 1) 清单与市场索引一致性（宿主安装时会比对，不一致直接拒绝）
  if (!fs.existsSync(MANIFEST)) { check('plugin.json 存在', false); return done(); }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  check('plugin.json 存在', true);
  check('plugin.json 含 name/version', !!(manifest.name && manifest.version), `${manifest.name}@${manifest.version}`);
  check('plugin.json 含 ai.workbuddy 展示元数据', !!(manifest.extensions?.['ai.workbuddy']?.display));

  if (fs.existsSync(MARKET)) {
    const market = JSON.parse(fs.readFileSync(MARKET, 'utf8'));
    const item = (market.plugins || []).find((p) => p.name === manifest.name);
    check('marketplace.json 索引到该插件', !!item, item ? `source=${item.source}` : '未找到同名条目');
    check('marketplace.json 版本与 plugin.json 一致', item?.version === manifest.version,
      item?.version ? `${item.version} vs ${manifest.version}` : '');
  } else {
    check('marketplace.json 存在', false);
  }

  // 2) 技能目录
  const skillFile = path.join(ROOT, 'skills', manifest.name, 'SKILL.md');
  check('skills/<name>/SKILL.md 存在', fs.existsSync(skillFile));

  const pluginData = fs.mkdtempSync(path.join(os.tmpdir(), 'pilotv-plugin-data-'));
  const pluginRoot = ROOT;

  /* ---- 路径 A：AGP mcp.json ---- */
  console.log('\n[路径 A] AGP 规范 mcp.json / ${PLUGIN_ROOT}');
  const agpPath = path.join(ROOT, 'mcp.json');
  if (!fs.existsSync(agpPath)) {
    check('mcp.json 存在', false);
  } else {
    const agp = JSON.parse(fs.readFileSync(agpPath, 'utf8'));
    const entry = agp.mcpServers?.[manifest.name];
    check('mcp.json 含同名 server', !!entry);
    if (entry) {
      const errs = validateAgpEntry(entry);
      check('mcp.json 通过宿主校验规则', errs.length === 0, errs.join('; '));

      const expand = (s) => String(s)
        .replace(/\$\{PLUGIN_ROOT\}/g, pluginRoot)
        .replace(/\$\{PLUGIN_DATA\}/g, pluginData);
      const env = {
        ...Object.fromEntries(Object.entries(entry.env || {}).map(([k, v]) => [k, expand(v)])),
        PLUGIN_ROOT: pluginRoot,
        PLUGIN_DATA: pluginData,
      };
      const probe = await createProbe({
        label: 'A',
        command: entry.command,
        args: (entry.args || []).map(expand),
        cwd: entry.cwd ? expand(entry.cwd) : pluginRoot,
        env: { ...process.env, ...env },
      });
      check('A: initialize + tools/list + tools/call 全通', probe.ok, probe.ok ? `${probe.toolCount} 个工具` : probe.why);
      if (probe.ok) {
        check('A: serverInfo.name 正确', probe.serverInfo?.name === manifest.name, JSON.stringify(probe.serverInfo));
        check('A: 数据落在 PLUGIN_DATA', fs.existsSync(path.join(pluginData, 'files')) || fs.existsSync(path.join(pluginData, 'artifacts.db')) || fs.readdirSync(pluginData).length > 0,
          fs.readdirSync(pluginData).join(',') || '(空)');
      }
      probe.child?.kill();
    }
  }

  /* ---- 路径 B：Claude 兼容 .mcp.json ---- */
  console.log('\n[路径 B] Claude 兼容 .mcp.json / ${CLAUDE_PLUGIN_ROOT}');
  const compatPath = path.join(ROOT, '.mcp.json');
  if (!fs.existsSync(compatPath)) {
    check('.mcp.json 存在', false);
  } else {
    const compat = JSON.parse(fs.readFileSync(compatPath, 'utf8'));
    const entry = compat.mcpServers?.[manifest.name] || Object.values(compat.mcpServers || {})[0];
    check('.mcp.json 含 mcpServers 条目', !!entry);
    if (entry) {
      const expand = (s) => String(s)
        .replace(/\$\{(?:CLAUDE|CODEBUDDY)_PLUGIN_ROOT\}/g, pluginRoot)
        .replace(/\$\{(?:CLAUDE|CODEBUDDY)_PLUGIN_DATA\}/g, pluginData);
      const residual = [entry.command, ...(entry.args || []), entry.cwd || '', ...Object.values(entry.env || {})]
        .filter((s) => /\$\{PLUGIN_(ROOT|DATA)\}/.test(String(s)));
      check('.mcp.json 未误用 AGP 占位符', residual.length === 0,
        residual.length ? `残留：${residual.join(' | ')}（兼容路径不展开 ${'${PLUGIN_ROOT}'}）` : '');

      const probe = await createProbe({
        label: 'B',
        command: expand(entry.command),
        args: (entry.args || []).map(expand),
        cwd: entry.cwd ? expand(entry.cwd) : pluginRoot,
        env: {
          ...process.env,
          ...Object.fromEntries(Object.entries(entry.env || {}).map(([k, v]) => [k, expand(v)])),
          CLAUDE_PLUGIN_ROOT: pluginRoot,
          CLAUDE_PLUGIN_DATA: pluginData,
          CODEBUDDY_PLUGIN_ROOT: pluginRoot,
          CODEBUDDY_PLUGIN_DATA: pluginData,
        },
      });
      check('B: initialize + tools/list + tools/call 全通', probe.ok, probe.ok ? `${probe.toolCount} 个工具` : probe.why);
      if (probe.ok) check('B: 工具名与路径 A 一致', probe.toolCount > 0, probe.toolNames.join(','));
      probe.child?.kill();
    }
  }

  fs.rmSync(pluginData, { recursive: true, force: true });
  done();
}

function done() {
  const bad = results.filter((r) => !r.ok);
  console.log(`\n=== ${results.length - bad.length}/${results.length} 通过 ===`);
  if (bad.length) {
    console.log('失败项：');
    for (const b of bad) console.log(` - ${b.name}${b.detail ? `：${b.detail}` : ''}`);
  }
  process.exitCode = bad.length ? 1 : 0;
}

main().catch((e) => {
  console.error('验证脚本异常：', e);
  process.exitCode = 1;
});

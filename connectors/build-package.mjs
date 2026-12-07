#!/usr/bin/env node
/**
 * 打包两个产物：
 *
 *   dist/pilotv-artifacts-1.0.0.zip    插件包（外层有 pilotv-artifacts/ 目录）
 *                                      —— 手动安装 / --plugin-dir / 解压到 cache
 *
 *   dist/pilotv-marketplace-1.0.0.zip  市场包（根目录就是市场根，插件在 plugin/）
 *                                      —— WorkBuddy「插件 → + → 市场地址」用这个
 *
 * 市场包布局照抄官方 workbuddy-wecom-unified（已装在本机可对照）：
 *   <root>/.codebuddy-plugin/marketplace.json   { source: "./plugin" }
 *   <root>/.marketplace-version
 *   <root>/plugin/...                           插件本体
 *
 * 用法：node connectors/build-package.mjs
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const CONNECTORS = path.resolve(import.meta.dirname);
const SRC = path.join(CONNECTORS, 'pilotv-artifacts');
const DIST = path.join(CONNECTORS, 'dist');
const STAGE = path.join(CONNECTORS, '.stage');

const manifest = JSON.parse(fs.readFileSync(path.join(SRC, '.codebuddy-plugin', 'plugin.json'), 'utf8'));
const { name, version } = manifest;
const MARKET = 'pilotv-connectors';

function sh(cmd, args) {
  return execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
}

function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name);
    const b = path.join(to, e.name);
    if (e.isDirectory()) copyDir(a, b);
    else fs.copyFileSync(a, b);
  }
}

function zip(srcDir, outZip, rootName) {
  rmrf(outZip);
  const ps = [
    '$ErrorActionPreference="Stop"',
    `Compress-Archive -Path '${path.join(srcDir, rootName || '*')}' -DestinationPath '${outZip}' -Force`,
  ].join('; ');
  sh('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps]);
  const size = fs.statSync(outZip).size;
  return size;
}

function main() {
  rmrf(DIST);
  rmrf(STAGE);
  fs.mkdirSync(DIST, { recursive: true });

  /* ---------- 插件包：外层带同名目录 ---------- */
  const stagePlugin = path.join(STAGE, 'plugin-wrap');
  copyDir(SRC, path.join(stagePlugin, name));
  const pluginZip = path.join(DIST, `${name}-${version}.zip`);
  const s1 = zip(stagePlugin, pluginZip, name);

  /* ---------- 市场包：根目录即市场根 ---------- */
  const stageMarket = path.join(STAGE, 'market');
  copyDir(SRC, path.join(stageMarket, 'plugin'));
  // 插件里自带的 marketplace.json 在 plugin/ 子目录里没有意义，删掉避免歧义
  const strayMarket = path.join(stageMarket, 'plugin', '.codebuddy-plugin', 'marketplace.json');
  if (fs.existsSync(strayMarket)) fs.rmSync(strayMarket);
  // 插件包里的构建脚本不进市场包
  rmrf(path.join(stageMarket, 'plugin', 'tools'));

  fs.mkdirSync(path.join(stageMarket, '.codebuddy-plugin'), { recursive: true });
  fs.writeFileSync(
    path.join(stageMarket, '.codebuddy-plugin', 'marketplace.json'),
    JSON.stringify({
      name: MARKET,
      version,
      owner: { name: 'PilotV' },
      description: 'PilotV 连接器索引（自建市场）',
      plugins: [{ name, source: './plugin', version }],
    }, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(path.join(stageMarket, '.marketplace-version'), version + '\n', 'utf8');

  const marketZip = path.join(DIST, `pilotv-marketplace-${version}.zip`);
  const s2 = zip(stageMarket, marketZip, null);

  rmrf(STAGE);

  console.log(`插件包  ${pluginZip}  ${s1} 字节`);
  console.log(`市场包  ${marketZip}  ${s2} 字节`);
  console.log(`\n自检：市场包根必须同时有 .codebuddy-plugin/marketplace.json 与 plugin/`);
}

main();

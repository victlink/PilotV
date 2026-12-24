#!/usr/bin/env node
// PilotV 执行器 MCP —— stdio 传输，把 opencode / workbuddy 的 headless CLI 包成 agent 可调用的工具。
//
// 设计目标（2026-11-17，承接 docs/research-auto-executor-routing.md 的方案 A）：
//   1. "用分配的工具真正执行任务"——每个工具 spawn 一个真 CLI 进程（不是模拟、不是占位）。
//   2. "工具优先用它自己的默认模型"——正常路径不传 --model，让 CLI 用它配置的默认模型。
//   3. "结果有问题或模型不可用后用 PilotV 设置的模型"——检测失败信号后，带 --model 重试一次。
//
// 为什么是 stdio：和 secrets-mcp.mjs 同一个理由——每个会话各起一个进程、无共享状态、不占端口、
// 失败只影响当前会话。协议壳手写（零依赖），在任何装了 node 的机器上都能跑，不需要先找 node_modules。
//
// 失败检测与回退（核心逻辑，见 detectFailure / executeWithFallback）：
//   - 硬失败：退出码≠0、超时、spawn error -> 回退。
//   - 软失败：stderr/JSON 里出现鉴权错误、模型不可用、限流、空结果 -> 回退。
//   - 回退只做一次，避免死循环；回退仍失败则把两次的原始输出都交回给 agent 判断。
//
// 环境变量：
//   PILOTV_OPENCODE_BIN    覆盖 opencode-cli.exe 路径
//   PILOTV_WORKBUDDY_BIN   覆盖 codebuddy 路径
//   PILOTV_EXECUTOR_NO_FALLBACK=1  关掉回退重试（只跑一次，便于观察原始行为）
//   PILOTDECK_HOME         覆盖 ~/.pilotdeck（用于读 pilotdeck.yaml 的回退模型）

import { spawn } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import {
  desktopSidecarStatus,
  discoverWorkBuddyRuntime,
  discoverWorkBuddyRuntimes,
  getWorkBuddyEffectiveModel,
  runWorkBuddyPrompt,
  setWorkBuddyModel,
} from './workbuddy-acp.mjs';

const SERVER_INFO = { name: 'pilotv-executor', version: '1.0.0' };
const PROTOCOL_FALLBACK = '2024-11-05';

/* ------------------------------------------------------------------ CLI 定位 */

const HOME = os.homedir();
const DEFAULT_BINS = {
  opencode: 'C:/Users/music/AppData/Local/Programs/ai.opencode.desktop/resources/opencode-cli.exe',
  workbuddy: 'C:/Program Files/WorkBuddy/resources/app.asar.unpacked/cli/bin/codebuddy',
};

// WorkBuddy 桌面版自动更新会把 CLI 装进版本化目录
// （versions/<ver>/resources/app.asar.unpacked/cli/bin/codebuddy）；
// 不带版本段的旧默认路径在升级后不存在，导致 "CLI not found"。
// 优先用 env 覆盖（路径真实存在时），否则扫 versions/* 取最高版本，
// 最后才落回旧默认路径（保持原报错行为）。
function discoverWorkBuddyBin() {
  const root = 'C:/Program Files/WorkBuddy/versions';
  let names;
  try { names = readdirSync(root); } catch { return null; }
  let best = null;
  for (const name of names) {
    const candidate = `${root}/${name}/resources/app.asar.unpacked/cli/bin/codebuddy`;
    if (!existsSync(candidate)) continue;
    if (!best || name.localeCompare(best, undefined, { numeric: true }) > 0) best = name;
  }
  return best ? `${root}/${best}/resources/app.asar.unpacked/cli/bin/codebuddy` : null;
}

function resolveBin(kind, env = process.env) {
  const override = kind === 'opencode' ? env.PILOTV_OPENCODE_BIN : env.PILOTV_WORKBUDDY_BIN;
  if (override && existsSync(override)) return override;
  if (kind === 'workbuddy') {
    const discovered = discoverWorkBuddyBin();
    if (discovered) return discovered;
  }
  return override || DEFAULT_BINS[kind];
}

/* ------------------------------------------------------------------ 回退模型 */

// PilotV 侧模型 ID -> 各 CLI 原生模型 ID。只映射能对上的；对不上的回退时不传 --model，
// 让 CLI 用自身默认（至少不会因为传了无效 ID 而二次失败）。
// 来源：pilotdeck.yaml 的 router.tiers + cbc --help 支持的模型列表 + `opencode models` 列表。
// 注意：opencode 自带免费模型有区域限制（实测 RegionError 403 "This model is not available in
// your country"），已在 opencode.jsonc 把顶层默认模型设为 omlx/Qwen4（本机 oMLX 服务，/v1/models
// 实测在列）。正常路径不传 -m 也会走本地模型；下面的映射供显式 --model 回退用。
const MODEL_MAP = {
  workbuddy: {
    'MiniMax/MiniMax-M3.1-Flash': 'minimax-m3.1-flash',
    'oMlx/Qwen3.8-27B': 'custom-local:Qwen3.8-27B',
    // 当前 pilotdeck.yaml 的 router.scenarios.default = oMlx/Qwen4。
    // 缺这条映射时 mapModel() 返回 undefined，回退直接放弃，第一次调用撞上
    // WorkBuddy 默认云端模型 hy4flash-free 的 RegionError 403 就把错误抛给用户，
    // 不会再用本地 oMLX 重试（2026-12-07 实测）。
    'oMlx/Qwen4': 'custom-local:Qwen4',
    'omlx/Qwen4': 'custom-local:Qwen4',
    'custom-local:Qwen4': 'custom-local:Qwen4',
    'custom-local:MiniMax-M3.1-Flash': 'custom-local:MiniMax-M3.1-Flash',
    'minimax-m3.1-flash': 'minimax-m3.1-flash',
  },
  opencode: {
    // PilotV 的 MiniMax 默认模型 -> opencode 自带 provider 的同一模型（实测 opencode models 里有）。
    // 当前 pilotdeck.yaml 的 router.scenarios.default 就是 MiniMax/MiniMax-M3.1-Flash，
    // 缺这条映射会让 opencode 回退时 mapModel() 返回 undefined、直接放弃重试。
    'MiniMax/MiniMax-M3.1-Flash': 'minimax-cn/MiniMax-M3.1-Flash',
    'minimax-cn/MiniMax-M3.1-Flash': 'minimax-cn/MiniMax-M3.1-Flash',
    'oMlx/Qwen3.8-27B': 'omlx/Qwen3.8-27B',
    'omlx/Qwen3.8-27B': 'omlx/Qwen3.8-27B',
    // 当前 pilotdeck.yaml 的 router.scenarios.default = oMlx/Qwen4；oMLX 服务实测在列。
    // 缺这条映射时回退 mapModel() 返回 undefined、放弃重试，首次的区域限制错误会直接抛给用户。
    'oMlx/Qwen4': 'omlx/Qwen4',
    'omlx/Qwen4': 'omlx/Qwen4',
  },
};

// 从 pilotdeck.yaml 读 RouterDecision 的首选回退模型（scenarios.default）。
// 不引 yaml 依赖：只抓 `router:` 下 `scenarios:` 的第一个 `default:` 行，够用且无副作用。
function readPilotVModel(env = process.env) {
  const home = env.PILOTDECK_HOME || path.join(HOME, '.pilotdeck');
  const cfg = path.join(home, 'pilotdeck.yaml');
  if (!existsSync(cfg)) return undefined;
  try {
    const lines = readFileSync(cfg, 'utf8').split(/\r?\n/);
    let inRouter = false;
    let inScenarios = false;
    for (const raw of lines) {
      const line = raw.replace(/#.*$/, '').replace(/\s+$/, '');
      if (!line.trim()) continue;
      const indent = line.length - line.trimStart().length;
      if (/^router\s*:/.test(line.trim())) { inRouter = true; inScenarios = false; continue; }
      if (inRouter && indent === 0 && !/^router\s*:/.test(line.trim())) break;
      if (inRouter && /^scenarios\s*:/.test(line.trim())) { inScenarios = true; continue; }
      if (inRouter && inScenarios) {
        const m = line.trim().match(/^default\s*:\s*(.+)$/);
        if (m) return m[1].trim().replace(/^["']|["']$/g, '');
      }
    }
  } catch {
    // 读配置失败不该拖垮工具：回退时就不带 --model。
  }
  return undefined;
}

function mapModel(kind, pilotVModel) {
  if (!pilotVModel) return undefined;
  return (MODEL_MAP[kind] || {})[pilotVModel];
}

/* ------------------------------------------------------------------ 工作类型路由 */

// 从 pilotdeck.yaml 读 executorRoutes 段。配置由 UI 设置页以 raw YAML 写回，
// 这里用手写的缩进解析零依赖读取（和 readPilotVModel 同一个理由）。
// 结构：
//   executorRoutes:
//     enabled: true
//     default: opencode
//     routes:
//       - id: coding
//         label: 编码
//         match: [编码, 写代码, 重构, bug]
//         tool: opencode
//         model: ""
export function readExecutorRoutes(raw) {
  const empty = { enabled: false, default: 'opencode', routes: [] };
  if (typeof raw !== 'string') return empty;
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  let inSection = false;
  let sectionIndent = -1;
  let defaultTool = 'opencode';
  let enabled = false;
  const routes = [];
  let current = null;
  let parsingMatch = false;

  const finalize = () => {
    if (current && current.id) {
      current.match = (current.match || []).filter(Boolean);
      routes.push(current);
    }
    current = null;
    parsingMatch = false;
  };

  for (const rawLine of lines) {
    const noComment = rawLine.replace(/(^|\s)#.*$/, '');
    if (!noComment.trim()) continue;
    const indent = noComment.length - noComment.trimStart().length;
    const trimmed = noComment.trim();

    if (!inSection) {
      if (/^executorRoutes\s*:/.test(trimmed)) { inSection = true; sectionIndent = indent; }
      continue;
    }
    // 离开段落：同级或更浅的新顶层 key
    if (indent <= sectionIndent && !/^executorRoutes\s*:/.test(trimmed)) { finalize(); break; }

    if (/^enabled\s*:/.test(trimmed)) {
      finalize();
      enabled = /true/i.test(trimmed.replace(/^enabled\s*:\s*/, ''));
      continue;
    }
    if (/^default\s*:/.test(trimmed) && indent <= sectionIndent + 2) {
      finalize();
      defaultTool = trimmed.replace(/^default\s*:\s*/, '').replace(/^["']|["']$/g, '').trim();
      continue;
    }
    if (/^routes\s*:/.test(trimmed)) { finalize(); continue; }

    // 列表项 "- 调研"（纯值）属于 match 多行列表；"- id: coding"（key: value）才是新 route。
    const dashItem = trimmed.match(/^-\s+(.*)$/);
    if (dashItem) {
      const inline = dashItem[1];
      const isField = /^[A-Za-z_][\w-]*\s*:/.test(inline);
      if (!isField) {
        if (parsingMatch && current) current.match.push(stripQuotes(inline));
        continue;
      }
      finalize();
      current = {};
      parsingMatch = false;
      const m = inline.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
      if (m) {
        const key = m[1];
        const value = stripQuotes(m[2]);
        if (key === 'match') { current.match = parseInlineList(value); parsingMatch = !value.trim(); }
        else current[key] = value;
      }
      continue;
    }
    if (!current) continue;
    const field = trimmed.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (!field) { parsingMatch = false; continue; }
    const key = field[1];
    const value = field[2];
    if (key === 'match') {
      if (value.trim()) { current.match = parseInlineList(value); parsingMatch = false; }
      else { current.match = current.match || []; parsingMatch = true; }
    } else {
      current[key] = stripQuotes(value);
      parsingMatch = false;
    }
  }
  finalize();
  const valid = routes.filter((r) => r.tool === 'opencode' || r.tool === 'workbuddy');
  return { enabled, default: validDefault(defaultTool), routes: valid };
}

function validDefault(tool) { return tool === 'workbuddy' ? 'workbuddy' : 'opencode'; }
function stripQuotes(value) {
  const v = String(value ?? '').trim();
  return v.replace(/^["']|["']$/g, '');
}
function parseInlineList(value) {
  const v = String(value ?? '').trim();
  if (!v.startsWith('[')) return v ? [stripQuotes(v)] : [];
  return v.replace(/^\[|\]$/g, '').split(',').map(stripQuotes).filter(Boolean);
}

export function loadExecutorRoutes(env = process.env) {
  const home = env.PILOTDECK_HOME || path.join(HOME, '.pilotdeck');
  const cfg = path.join(home, 'pilotdeck.yaml');
  if (!existsSync(cfg)) return { enabled: false, default: 'opencode', routes: [] };
  try { return readExecutorRoutes(readFileSync(cfg, 'utf8')); }
  catch { return { enabled: false, default: 'opencode', routes: [] }; }
}

// 按 prompt 与各 route.match 关键词的命中数打分，选最高分；无命中走 default。
// 纯函数，便于单测。大小写不敏感，英文按词边界避免 "go" 命中 "algorithm"。
export function pickRoute(routesConfig, prompt) {
  const text = String(prompt || '').toLowerCase();
  let best = null;
  let bestScore = 0;
  for (const route of routesConfig.routes || []) {
    let score = 0;
    for (const kw of route.match || []) {
      const k = String(kw).toLowerCase().trim();
      if (!k) continue;
      if (/^[a-z0-9][a-z0-9 ._-]*$/.test(k)) {
        const re = new RegExp(`(^|[^a-z0-9])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i');
        if (re.test(text)) score += 1;
      } else if (text.includes(k)) {
        score += 1;
      }
    }
    if (score > bestScore) { bestScore = score; best = route; }
  }
  const chosen = best || { tool: routesConfig.default || 'opencode', model: '', id: '(default)', label: '默认' };
  return { route: chosen, score: bestScore, matched: bestScore > 0 };
}

/* ------------------------------------------------------------------ 工具面 */

const COMMON_PROPS = {
  prompt: { type: 'string', description: 'The task to delegate to the external executor.' },
  cwd: { type: 'string', description: 'Working directory for the executor (defaults to the MCP server cwd).' },
  sessionId: { type: 'string', description: 'Optional session id to continue a previous run (opencode -s / workbuddy --resume).' },
  timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, description: 'Hard timeout per attempt (default 300000).' },
  fallbackModel: {
    type: 'string',
    description: 'PilotV-side model id to retry with if the first attempt fails. If omitted, reads router.scenarios.default from pilotdeck.yaml. Leave unset to let the executor use its own default model on the first attempt.',
  },
  autoApprove: {
    type: 'boolean',
    description: 'Auto-approve tool permissions inside the external CLI (opencode --auto / workbuddy -y). Default true. Set false to require the CLI\'s own approval flow.',
  },
  emitJson: {
    type: 'boolean',
    description: 'Ask the CLI for structured JSON output when supported. Default true.',
  },
};

export function toolManifest() {
  return [
    {
      name: 'delegate_task',
      description:
        'PREFERRED entry point for delegating work to an external executor. Reads the PilotV work-type routing config '
        + '(set in Settings > Work types) and automatically picks the right executor — coding work goes to OpenCode, '
        + 'research/open-ended work goes to WorkBuddy — plus the configured model. You only pass the task prompt; '
        + 'the tool/work/model choice is config-driven, not guessed. Override with toolHint if you must. '
        + 'Use this instead of calling opencode_execute / workbuddy_execute directly unless the user explicitly names one. '
        + 'Returns {ok, output, routing:{workType, score, tool, model}, fallbackUsed, attempts, diagnostics}.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'The task to delegate. Routing is decided from its content.' },
          toolHint: { type: 'string', enum: ['opencode', 'workbuddy'], description: 'Optional override of the config-selected executor.' },
          cwd: COMMON_PROPS.cwd,
          sessionId: COMMON_PROPS.sessionId,
          timeoutMs: COMMON_PROPS.timeoutMs,
          autoApprove: COMMON_PROPS.autoApprove,
          emitJson: COMMON_PROPS.emitJson,
        },
        required: ['prompt'],
      },
    },
    {
      name: 'opencode_execute',
      description:
        'Delegate a CODING task (write/refactor/debug code, multi-file edits, terminal work) to OpenCode, a code-first agent CLI. '
        + 'Use this for implementation work. The first attempt uses OpenCode\'s own default model; only if it fails or returns an unusable '
        + 'result do we retry once with the PilotV-configured model. Returns {ok, output, model, fallbackUsed, attempts, diagnostics}.',
      inputSchema: { type: 'object', properties: COMMON_PROPS, required: ['prompt'] },
    },
    {
      name: 'workbuddy_execute',
      description:
        'Delegate a RESEARCH / open-ended task (web research, investigation, reports, gathering and synthesizing information, '
        + 'or work needing WorkBuddy connectors/knowledge) to WorkBuddy. Use this for research and general knowledge work. '
        + 'The first attempt uses WorkBuddy\'s own default model; only if it fails or returns an unusable result do we retry once with '
        + 'the PilotV-configured model. Returns {ok, output, model, fallbackUsed, attempts, diagnostics}.',
      inputSchema: { type: 'object', properties: COMMON_PROPS, required: ['prompt'] },
    },
    {
      name: 'executor_status',
      description:
        'Check whether both external executors (opencode, workbuddy) are installed and ready, and which model PilotV would use as fallback. '
        + 'Call this first if an execute tool reports the binary is missing.',
      inputSchema: { type: 'object', properties: {}, required: [] },
    },
  ];
}

/* ------------------------------------------------------------------ 调用 CLI */

function buildArgs(kind, args, { model } = {}) {
  const prompt = String(args.prompt);
  const auto = args.autoApprove !== false;
  if (kind === 'opencode') {
    // opencode run <message> ...（-m 是 provider/model#variant）
    // --standalone: 用私有 server 跑本次调用，不共享桌面版后台 service；
    // 这样 CLI 升级到 2.6.7 后即使桌面端仍是旧版，执行核心也是新版本，
    // 且并行多次 delegate 之间不会互相占用同一 service 会话。
    const a = ['run', '--standalone'];
    if (args.emitJson !== false) a.push('--format', 'json');
    if (args.sessionId) a.push('--session', String(args.sessionId));
    if (auto) a.push('--auto');
    if (model) a.push('--model', model);
    a.push(prompt);
    return a;
  }
  // workbuddy: cbc -p --output-format json ...
  const a = ['-p', '--output-format', args.emitJson !== false ? 'json' : 'text'];
  if (args.sessionId) a.push('--resume', String(args.sessionId));
  if (auto) a.push('-y');
  if (model) a.push('--model', model);
  a.push(prompt);
  return a;
}

// On Windows, extensionless Node scripts with a `#!/usr/bin/env node` shebang
// (WorkBuddy's `codebuddy`) can't be launched by CreateProcess with shell:false
// — spawn() throws ENOENT even though the file exists. Run those through node.exe.
function spawnSpec(bin, argv) {
  const ext = path.extname(bin).toLowerCase();
  const winExecutable = ['.exe', '.com', '.cmd', '.bat'].includes(ext);
  if (process.platform === 'win32' && !winExecutable) {
    return { cmd: process.execPath, args: [bin.replace(/\//g, '\\'), ...argv] };
  }
  return { cmd: bin, args: argv };
}

// WorkBuddy's bin/codebuddy shim defaults to require('../dist/codebuddy') (a
// TUI bundle that isn't shipped); the desktop build only has
// codebuddy-lite-wb.mjs. Pin the lite-wb route so the fallback CLI loads the
// bundle that exists and reports the real problem ("Authentication required")
// instead of a misleading MODULE_NOT_FOUND. The supported path is the desktop
// ACP runtime; this only keeps the fallback diagnosable.
function cliEnvFor(bin, env) {
  const name = path.basename(bin).toLowerCase();
  if (name === 'codebuddy' || name.startsWith('codebuddy')) {
    return { ...env, CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1' };
  }
  return env;
}

function runCli(bin, argv, { cwd, timeoutMs, env }) {
  return new Promise((resolve) => {
    let child;
    try {
      const { cmd, args } = spawnSpec(bin, argv);
      child = spawn(cmd, args, {
        cwd: cwd || undefined,
        env: cliEnvFor(bin, env),
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error?.message || error), timedOut: false, spawnError: true });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const cap = 2_000_000;
    child.stdout.on('data', (c) => { if (stdout.length < cap) stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { if (stderr.length < cap) stderr += c.toString('utf8'); });
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}`, timedOut, spawnError: true });
    });
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      resolve({ code: exitCode ?? -1, stdout, stderr, timedOut, spawnError: false });
    });
  });
}

// 判定一次结果是否"可用"。返回 { usable, reasons[] }。
// 保守：只在明确出错/空结果时判为不可用；一般文本输出都算可用，避免误触发回退。
export function evaluateResult(kind, result) {
  const reasons = [];
  if (result.spawnError) reasons.push('spawn_error');
  if (result.timedOut) reasons.push('timeout');
  if (result.code !== 0) reasons.push(`exit_${result.code}`);
  const combined = `${result.stderr}\n${result.stdout.slice(0, 2000)}`.toLowerCase();
  const authSignals = ['authentication required', 'not logged in', 'unauthorized', '401', 'please use /login', 'invalid api key'];
  const modelSignals = ['model not found', 'model_not_found', 'unknown model', 'model is not available', 'overloaded', 'rate limit', 'quota', 'billing', '频率限制', 'usage limit', 'too many requests'];
  if (authSignals.some((s) => combined.includes(s))) reasons.push('auth_error');
  if (modelSignals.some((s) => combined.includes(s))) reasons.push('model_unavailable');
  const hasOutput = result.stdout.trim().length > 0;
  if (!hasOutput && !result.spawnError && !result.timedOut && result.code === 0) reasons.push('empty_output');
  if (jsonMalformed(result.stdout)) reasons.push('invalid_json_output');
  return { usable: reasons.length === 0, reasons };
}

function jsonMalformed(stdout) {
  // 只在输出看起来是 JSON（以 { 或 [ 开头）时才校验完整性：CLI 常把日志和 JSON 混在 stdout，
  // 这种"非纯 JSON"不算失败，交给 agent 阅读即可。
  if (!stdout || !stdout.trim()) return false;
  const t = stdout.trim();
  if (!(t.startsWith('{') || t.startsWith('['))) return false;
  // opencode --format json 输出的是 JSON Lines：每行一个事件对象。
  // 逐行解析，全部合法才算合法（单行原始 JSON 也走这条路径）。
  const lines = t.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length > 1 && lines.every((line) => line.startsWith('{') || line.startsWith('['))) {
    const allValid = lines.every((line) => {
      try { JSON.parse(line); return true; } catch { return false; }
    });
    return !allValid;
  }
  try { JSON.parse(t); return false; } catch { return true; }
}

/**
 * 把 opencode `--format json` 的 JSON Lines 事件流拼成干净文本。
 * 事件形如 {"type":"text","part":{"type":"text","text":"..."}}，
 * 只取 part.type === 'text' 的 part.text 顺序拼接。无法解析（或没有文本事件）
 * 时原样返回 stdout，保持对旧版/非 JSON 输出的兼容。
 */
function extractOpencodeText(stdout) {
  if (!stdout || !stdout.trim()) return stdout;
  const chunks = [];
  let sawJson = false;
  for (const line of stdout.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    let ev;
    try { ev = JSON.parse(s); } catch { continue; }
    sawJson = true;
    const part = ev?.part;
    if (ev?.type === 'text' && part?.type === 'text' && typeof part.text === 'string') {
      chunks.push(part.text);
    }
  }
  return sawJson && chunks.length ? chunks.join('') : stdout;
}

/* ------------------------------------------------------------------ 工具实现 */

const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });
const fail = (message) => ({ content: [{ type: 'text', text: String(message) }], isError: true });

export function createHandlers({
  env = process.env,
  runCliImpl = runCli,
  routesConfig = undefined,
  desktopRunImpl = runWorkBuddyPrompt,
  desktopRuntimesImpl = discoverWorkBuddyRuntimes,
  desktopModelImpl = getWorkBuddyEffectiveModel,
} = {}) {
  const getRoutes = () => routesConfig || loadExecutorRoutes(env);

  /**
   * WorkBuddy runs through the desktop app's already-authenticated CLI.
   *
   * A standalone `codebuddy` cannot decrypt the desktop login state (the tokens
   * are sealed with an at-rest envelope only the Electron main process holds),
   * so spawning it directly always ends in "Authentication required". The
   * desktop app instead owns a sidecar that spawns authenticated CLI runtimes;
   * we reach them over ACP, in a dedicated session, with the model pinned.
   *
   * Returns null when no desktop runtime is reachable, so the caller can fall
   * back to the standalone CLI.
   */
  async function runWorkBuddyViaDesktop(args, timeoutMs) {
    const runtimes = await desktopRuntimesImpl(env);
    if (runtimes.length === 0) return null;

    const probe = await desktopModelImpl(env);
    const pilotVModel = args.fallbackModel || readPilotVModel(env);
    const pilotVCliModel = mapModel('workbuddy', pilotVModel) || pilotVModel || null;

    // First attempt: the executor's own default model (no model pinned).
    // Only when that fails do we retry with the PilotV-configured model.
    const attempts = [];
    const first = await desktopRunImpl(
      String(args.prompt),
      { cwd: args.cwd || undefined, timeoutMs },
      env,
    );
    const firstModel = first.model || probe.modelId || '(executor default)';
    attempts.push({
      model: firstModel,
      reasons: first.error ? ['desktop_run_failed'] : [],
      output: first.text.slice(0, 8000),
      error: first.error || null,
    });

    if (!first.error && first.text) {
      return {
        ok: true,
        executor: 'workbuddy',
        model: firstModel,
        fallbackUsed: false,
        attempts: 1,
        output: first.text,
        diagnostics: {
          transport: 'workbuddy-desktop-acp',
          reasons: [],
          endpoint: first.endpoint,
          sessionId: first.sessionId,
        },
      };
    }

    if (env.PILOTV_EXECUTOR_NO_FALLBACK === '1' || !pilotVCliModel) {
      return {
        ok: false,
        executor: 'workbuddy',
        model: firstModel,
        fallbackUsed: false,
        attempts: 1,
        output: first.text,
        diagnostics: {
          transport: 'workbuddy-desktop-acp',
          reasons: ['desktop_run_failed'],
          error: first.error,
          note: pilotVCliModel
            ? 'fallback disabled by env'
            : `no model mapping for PilotV model "${pilotVModel || '(none)'}" on workbuddy, so no retry was made.`,
          pilotVModel: pilotVModel || null,
        },
      };
    }

    // Second attempt: the PilotV-configured model.
    const second = await desktopRunImpl(
      String(args.prompt),
      { cwd: args.cwd || undefined, timeoutMs, modelId: pilotVCliModel },
      env,
    );
    attempts.push({
      model: pilotVCliModel,
      reasons: second.error ? ['desktop_run_failed'] : [],
      output: second.text.slice(0, 8000),
      error: second.error || null,
    });

    const ok = !second.error && !!second.text;
    return {
      ok,
      executor: 'workbuddy',
      model: ok ? pilotVCliModel : firstModel,
      fallbackUsed: true,
      fallbackModel: { pilotV: pilotVModel || null, cli: pilotVCliModel },
      attempts: 2,
      output: (ok ? second.text : first.text).trim(),
      diagnostics: {
        transport: 'workbuddy-desktop-acp',
        reasons: ok ? [] : ['desktop_run_failed'],
        note: ok
          ? 'first attempt failed, retried once with PilotV-configured model'
          : 'both attempts failed; inspect attempts[]',
      },
      attempts_detail: attempts,
    };
  }

  async function execute(kind, args = {}) {
    if (!args.prompt || !String(args.prompt).trim()) return fail(`${kind}_execute 需要 prompt`);
    const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 300_000, 1_000), 600_000);
    const opts = { cwd: args.cwd, timeoutMs, env };
    const noFallback = env.PILOTV_EXECUTOR_NO_FALLBACK === '1';

    // WorkBuddy: 优先走桌面版已登录的 CLI（自带登录态，模型可按需指定）。
    if (kind === 'workbuddy') {
      const desktop = await runWorkBuddyViaDesktop(args, timeoutMs);
      if (desktop) {
        return desktop.ok ? text(desktop) : { ...text(desktop), isError: true };
      }
      // 没有桌面版运行时才退到独立 CLI（会因缺少登录态而失败，仅作兜底）。
    }

    const bin = resolveBin(kind, env);
    if (!existsSync(bin)) {
      return fail(`${kind} CLI 不存在：${bin}。用 PILOTV_${kind.toUpperCase()}_BIN 覆盖路径，或先安装对应桌面版。`);
    }

    // 第一次：不带 model，用工具自己的默认模型。
    const firstArgv = buildArgs(kind, args, { model: undefined });
    const first = await runCliImpl(bin, firstArgv, opts);
    const firstEval = evaluateResult(kind, first);
    const attempts = [{
      model: '(executor default)',
      argv: firstArgv,
      code: first.code,
      timedOut: first.timedOut,
      reasons: firstEval.reasons,
      stdout: first.stdout.slice(0, 8000),
      stderr: first.stderr.slice(0, 4000),
    }];

    if (firstEval.usable) {
      const cleanOutput = kind === 'opencode' ? extractOpencodeText(first.stdout) : first.stdout.trim();
      return text({
        ok: true,
        executor: kind,
        model: '(executor default)',
        fallbackUsed: false,
        attempts: 1,
        output: cleanOutput,
        diagnostics: { binary: bin, reasons: [] },
      });
    }

    if (noFallback) {
      return {
        ...text({
          ok: false,
          executor: kind,
          model: '(executor default)',
          fallbackUsed: false,
          attempts: 1,
          output: first.stdout.trim(),
          diagnostics: { binary: bin, reasons: firstEval.reasons, note: 'fallback disabled by env' },
        }),
        isError: true,
      };
    }

    // 第二次：带 PilotV 配置的模型（显式 fallbackModel 优先，否则读 pilotdeck.yaml）。
    const pilotVModel = args.fallbackModel || readPilotVModel(env);
    const mapped = mapModel(kind, pilotVModel);
    if (!mapped) {
      return {
        ...text({
          ok: false,
          executor: kind,
          model: '(executor default)',
          fallbackUsed: false,
          attempts: 1,
          output: first.stdout.trim(),
          diagnostics: {
            binary: bin,
            reasons: firstEval.reasons,
            note: `first attempt failed; no model mapping for PilotV model "${pilotVModel || '(none)'}" on ${kind}, so no retry was made.`,
            pilotVModel: pilotVModel || null,
          },
        }),
        isError: true,
      };
    }
    const secondArgv = buildArgs(kind, args, { model: mapped });
    const second = await runCliImpl(bin, secondArgv, opts);
    const secondEval = evaluateResult(kind, second);
    attempts.push({
      model: mapped,
      argv: secondArgv,
      code: second.code,
      timedOut: second.timedOut,
      reasons: secondEval.reasons,
      stdout: second.stdout.slice(0, 8000),
      stderr: second.stderr.slice(0, 4000),
    });

    const ok = secondEval.usable;
    const rawOutput = (ok ? second.stdout : first.stdout).trim();
    const cleanOutput = kind === 'opencode' ? extractOpencodeText(rawOutput) : rawOutput;
    const payload = {
      ok,
      executor: kind,
      model: ok ? mapped : undefined,
      fallbackUsed: true,
      fallbackModel: { pilotV: pilotVModel || null, cli: mapped },
      attempts: 2,
      output: cleanOutput,
      diagnostics: {
        binary: bin,
        firstReasons: firstEval.reasons,
        secondReasons: secondEval.reasons,
        note: ok ? 'first attempt failed, retried once with PilotV-configured model' : 'both attempts failed; inspect attempts[]',
      },
      attempts_detail: attempts,
    };
    return ok ? text(payload) : { ...text(payload), isError: true };
  }

  return {
    async delegate_task(args = {}) {
      if (!args.prompt || !String(args.prompt).trim()) return fail('delegate_task 需要 prompt');
      const cfg = getRoutes();
      const { route, score, matched } = pickRoute(cfg, args.prompt);
      const kind = args.toolHint === 'opencode' || args.toolHint === 'workbuddy'
        ? args.toolHint
        : route.tool;
      // 路由里配的 model 作为该工作类型的回退模型；未配则用 pilotdeck.yaml 的全局默认。
      const fallbackModel = route.model || args.fallbackModel || undefined;
      const result = await execute(kind, { ...args, fallbackModel });
      // execute() 返回的是 MCP content；把 routing 决策注入进 payload 让 agent 看得见。
      try {
        const payload = JSON.parse(result.content[0].text);
        payload.routing = {
          workType: route.id,
          label: route.label || route.id,
          matched,
          score,
          tool: kind,
          model: route.model || '(executor default, fallback: pilotV config)',
        };
        return { ...text(payload), ...(result.isError ? { isError: true } : {}) };
      } catch {
        return result;
      }
    },
    async opencode_execute(args) { return execute('opencode', args); },
    async workbuddy_execute(args) { return execute('workbuddy', args); },
    async executor_status() {
      const opencodeBin = resolveBin('opencode', env);
      const workbuddyBin = resolveBin('workbuddy', env);
      const cfg = getRoutes();
      const sidecar = await desktopSidecarStatus(env);
      const runtimes = sidecar.reachable ? await discoverWorkBuddyRuntimes(env) : [];
      const effective = await getWorkBuddyEffectiveModel(env);
      return text({
        opencode: { installed: existsSync(opencodeBin), bin: opencodeBin },
        workbuddy: {
          installed: existsSync(workbuddyBin),
          bin: workbuddyBin,
          transport: 'desktop-acp',
          sidecar,
          runtimes: runtimes.map((r) => ({
            endpoint: r.endpoint,
            sessionId: r.sessionId,
            busy: r.busy,
            writerOccupied: r.writerOccupied,
          })),
          effectiveModel: effective.modelId || null,
          effectiveModelSource: effective.source || null,
        },
        pilotVFallbackModel: readPilotVModel(env) || null,
        fallbackDisabled: env.PILOTV_EXECUTOR_NO_FALLBACK === '1',
        workTypeRouting: {
          enabled: cfg.enabled,
          default: cfg.default,
          routes: cfg.routes.map((r) => ({ id: r.id, label: r.label, tool: r.tool, model: r.model || null, match: r.match })),
        },
      });
    },
  };
}

/* ------------------------------------------------------------------ 协议 */

function send(message) { process.stdout.write(`${JSON.stringify(message)}\n`); }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function replyError(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

export function createServer({ env = process.env, runCliImpl } = {}) {
  const handlers = createHandlers({ env, runCliImpl });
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
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          'External executors for PilotV. PREFER delegate_task: it reads the work-type routing config from Settings and '
          + 'automatically selects the right executor (coding -> OpenCode, research -> WorkBuddy) and model for you. '
          + 'Only call opencode_execute / workbuddy_execute directly when the user explicitly names a tool. '
          + 'Each attempt first uses the executor\'s own default model; on failure it retries once with the configured model. '
          + 'Publish the result with publish_artifact to enter the review loop.',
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
        reply(id, fail(`executor tool crashed: ${error?.message || error}`));
      }
      return;
    }
    if (method === 'resources/list') { reply(id, { resources: [] }); return; }
    if (method === 'prompts/list') { reply(id, { prompts: [] }); return; }
    replyError(id, -32601, `method not found: ${method}`);
  };
}

export function serve({ input = process.stdin, env = process.env, runCliImpl } = {}) {
  const handleMessage = createServer({ env, runCliImpl });
  let buffer = '';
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
      try { message = JSON.parse(line); }
      catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); continue; }
      chain = chain.then(() => handleMessage(message)).catch((error) => {
        process.stderr.write(`[pilotv-executor] handler error: ${error?.stack || error}\n`);
      });
    }
  });
  input.on('end', () => { chain.then(() => process.exit(0), () => process.exit(0)); });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  process.stderr.write('[pilotv-executor] stdio MCP ready\n');
  serve();
}

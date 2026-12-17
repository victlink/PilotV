/**
 * Direct executor bridge — lets the composer pick an external CLI agent
 * (opencode / workbuddy) as if it were a model, and run it WITHOUT any LLM
 * call in the PilotDeck kernel.
 *
 * Wiring: a synthetic provider `local-executor` is registered in
 * pilotdeck.yaml with models `opencode` and `workbuddy`. When
 * createModelRuntime sees that provider, it delegates stream()/complete()
 * here. The agent loop still runs, but it never talks to an LLM: it feeds
 * the user's text to the CLI and receives a single assistant text message
 * back (finishReason stop, no tool calls), so the turn ends naturally.
 *
 * Why here: ModelRuntime is the narrowest seam that both the streaming and
 * non-streaming paths funnel through. Intercepting here keeps the agent
 * loop, session store and artifact review loop untouched.
 *
 * Model policy (from executorRoutes.modelPolicy in pilotdeck.yaml, written
 * by Settings > Work types):
 *   - "pilotv" (default): pass --model with the PilotV-routed model mapped
 *     to the CLI's native id.
 *   - "default": do not pass --model, let the CLI use its own default.
 * It also honours a per-route `model` for the selected work type, falling
 * back to the global policy. This mirrors cli/executor-mcp.mjs semantics.
 */

import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseDocument } from "yaml";
import { getWorkBuddyEffectiveModel, runWorkBuddyPrompt } from "./workbuddyDesktop.js";
import type {
  CanonicalModelEvent,
  CanonicalModelRequest,
  CanonicalModelResponse,
} from "../protocol/canonical.js";

const DIRECT_PROVIDER = "local-executor";

const DEFAULT_BINS: Record<string, string> = {
  opencode: "C:/Users/music/AppData/Local/Programs/ai.opencode.desktop/resources/opencode-cli.exe",
  workbuddy: "C:/Program Files/WorkBuddy/resources/app.asar.unpacked/cli/bin/codebuddy",
  doubao: "", // API-based executor, no CLI binary needed
};

export type ExecutorKind = "opencode" | "workbuddy" | "doubao";

/**
 * The UI can encode a specific underlying model as `opencode::<nativeId>`,
 * `workbuddy::<nativeId>` or `doubao::<modelId>`. Plain executor names keep
 * the existing policy-based model selection.
 */
export function parseExecutorModel(model: string): { kind: ExecutorKind; forcedModel?: string } {
  const raw = String(model || "");
  const sep = raw.indexOf("::");
  const base = sep >= 0 ? raw.slice(0, sep) : raw;
  const kind: ExecutorKind = base === "workbuddy" ? "workbuddy" : base === "doubao" ? "doubao" : "opencode";
  const forced = sep >= 0 ? raw.slice(sep + 2).trim() : "";
  return { kind, forcedModel: forced || undefined };
}

// PilotV-side model id -> CLI native id. Kept in sync with executor-mcp.mjs.
const MODEL_MAP: Record<string, Record<string, string>> = {
  workbuddy: {
    "MiniMax/MiniMax-M3.1-Flash": "minimax-m3.1-flash",
    "oMlx/Qwen3.8-27B": "custom-local:Qwen3.8-27B",
    // Keep in sync with executor-mcp.mjs: pilotdeck.yaml 当前默认 oMlx/Qwen4（oMLX 服务实测在列）。
    "oMlx/Qwen4": "custom-local:Qwen4",
    "omlx/Qwen4": "custom-local:Qwen4",
    "custom-local:Qwen4": "custom-local:Qwen4",
    "custom-local:MiniMax-M3.1-Flash": "custom-local:MiniMax-M3.1-Flash",
    "minimax-m3.1-flash": "minimax-m3.1-flash",
  },
  opencode: {
    "MiniMax/MiniMax-M3.1-Flash": "minimax-cn/MiniMax-M3.1-Flash",
    "minimax-cn/MiniMax-M3.1-Flash": "minimax-cn/MiniMax-M3.1-Flash",
    "oMlx/Qwen3.8-27B": "omlx/Qwen3.8-27B",
    "omlx/Qwen3.8-27B": "omlx/Qwen3.8-27B",
    // Keep in sync with executor-mcp.mjs: pilotdeck.yaml 当前默认 oMlx/Qwen4（oMLX 服务实测在列）。
    "oMlx/Qwen4": "omlx/Qwen4",
    "omlx/Qwen4": "omlx/Qwen4",
  },
  doubao: {
    "doubao-1.5-pro-256k": "doubao-1.5-pro-256k",
    "doubao-1.5-pro": "doubao-1.5-pro",
    "doubao-1.5-lite-128k": "doubao-1.5-lite-128k",
    "doubao-1.5-lite": "doubao-1.5-lite",
    "volc_ark/doubao-1.5-pro-256k": "doubao-1.5-pro-256k",
    "volc_ark/doubao-1.5-pro": "doubao-1.5-pro",
    "volc_ark/doubao-1.5-lite-128k": "doubao-1.5-lite-128k",
    "volc_ark/doubao-1.5-lite": "doubao-1.5-lite",
  },
};

export function isDirectExecutor(provider: string): boolean {
  return provider === DIRECT_PROVIDER;
}

// WorkBuddy 桌面版自动更新把 CLI 装进版本化目录（versions/<ver>/...），
// 无版本段的默认路径在升级后不存在。env 覆盖存在时优先，否则扫 versions/* 取最高版本。
// Kept in sync with executor-mcp.mjs.
function discoverWorkBuddyBin(): string | null {
  const root = "C:/Program Files/WorkBuddy/versions";
  let names: string[];
  try { names = readdirSync(root); } catch { return null; }
  let best: string | null = null;
  for (const name of names) {
    const candidate = `${root}/${name}/resources/app.asar.unpacked/cli/bin/codebuddy`;
    if (!existsSync(candidate)) continue;
    if (!best || name.localeCompare(best, undefined, { numeric: true }) > 0) best = name;
  }
  return best ? `${root}/${best}/resources/app.asar.unpacked/cli/bin/codebuddy` : null;
}

function resolveBin(kind: string, env: NodeJS.ProcessEnv): string {
  const override = kind === "opencode" ? env.PILOTV_OPENCODE_BIN : env.PILOTV_WORKBUDDY_BIN;
  if (override && existsSync(override)) return override;
  if (kind === "workbuddy") {
    const discovered = discoverWorkBuddyBin();
    if (discovered) return discovered;
  }
  return override || DEFAULT_BINS[kind] || "";
}

function mapModel(kind: string, pilotVModel?: string): string | undefined {
  if (!pilotVModel) return undefined;
  return (MODEL_MAP[kind] || {})[pilotVModel];
}

function pilotConfigFilePath(env: NodeJS.ProcessEnv): string {
  const configured = env.PILOTDECK_CONFIG_PATH?.trim();
  if (configured) return configured;
  const home = env.PILOTDECK_HOME || env.PILOT_HOME || path.join(os.homedir(), ".pilotdeck");
  return path.join(home, "pilotdeck.yaml");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export type DoubaoProviderConfig = { apiKey: string; baseUrl: string; defaultModel: string };

/**
 * Resolve Doubao/Volcengine Ark credentials from the same pilotdeck.yaml
 * provider that the Settings model editor writes, with environment-variable
 * fallbacks. Reading the yaml on each call lets a key saved in Settings take
 * effect without restarting the long-lived gateway process.
 */
export function resolveDoubaoProviderConfig(env: NodeJS.ProcessEnv = process.env): DoubaoProviderConfig {
  let root: Record<string, unknown> | undefined;
  const cfg = pilotConfigFilePath(env);
  if (existsSync(cfg)) {
    try {
      const doc = parseDocument(readFileSync(cfg, "utf8"));
      if (doc.errors.length === 0) root = asRecord(doc.toJS());
    } catch { /* fall through to env */ }
  }
  const providers = asRecord(asRecord(root?.model)?.providers);
  const provider = asRecord(providers?.volc_ark);
  const customEnv = asRecord(root?.customEnv);
  const lookup = (name: string): string => {
    const custom = customEnv?.[name];
    if (typeof custom === "string" && custom.trim()) return custom.trim();
    const direct = env[name];
    return typeof direct === "string" ? direct.trim() : "";
  };
  const expand = (value: string): string => {
    const trimmed = value.trim();
    const match = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(trimmed);
    return match ? lookup(match[1]) : trimmed;
  };
  const rawKey = typeof provider?.apiKey === "string" ? expand(provider.apiKey) : "";
  const apiKey = rawKey || lookup("VOLC_ARK_API_KEY") || lookup("DOUBAO_API_KEY");
  const rawUrl = typeof provider?.url === "string" ? provider.url.trim() : "";
  const baseUrl = (
    rawUrl ||
    lookup("VOLC_ARK_BASE_URL") ||
    "https://ark.cn-beijing.volces.com/api/v3"
  ).replace(/\/+$/, "");
  const models = asRecord(provider?.models);
  const defaultModel = (models && Object.keys(models)[0]) || "doubao-1.5-pro";
  return { apiKey, baseUrl, defaultModel };
}

/** Minimal indentation reader for the executorRoutes block in pilotdeck.yaml. */
function readExecutorRoutes(env: NodeJS.ProcessEnv): { modelPolicy?: string; routes: Array<{ tool?: string; match?: string[]; model?: string }> } {
  const cfg = pilotConfigFilePath(env);
  const empty = { modelPolicy: undefined as string | undefined, routes: [] as Array<{ tool?: string; match?: string[]; model?: string }> };
  if (!existsSync(cfg)) return empty;
  try {
    const lines = readFileSync(cfg, "utf8").split(/\r?\n/);
    let inBlock = false;
    let policy: string | undefined;
    const routes: Array<{ tool?: string; match?: string[]; model?: string }> = [];
    let current: { tool?: string; match?: string[]; model?: string } | null = null;
    let parsingMatch = false;
    const strip = (v: string) => v.trim().replace(/^["']|["']$/g, "");
    for (const raw of lines) {
      const line = raw.replace(/#.*$/, "").replace(/\s+$/, "");
      if (!line.trim()) continue;
      const indent = line.length - line.trimStart().length;
      const trimmed = line.trim();
      if (/^executorRoutes\s*:/.test(trimmed)) { inBlock = true; continue; }
      if (!inBlock) continue;
      if (indent === 0) break;
      const itemLine = trimmed.match(/^-\s+(.*)$/);
      if (itemLine) {
        const inline = itemLine[1];
        if (/^[A-Za-z_][\w-]*\s*:/.test(inline)) {
          if (current) routes.push(current);
          current = {};
          parsingMatch = false;
          const m = inline.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
          if (m && m[1] === "match") {
            const val = m[2].trim();
            current.match = val.startsWith("[") ? val.replace(/^\[|\]$/g, "").split(",").map(strip).filter(Boolean) : [];
            parsingMatch = !val;
          } else if (m) (current as Record<string, unknown>)[m[1]] = strip(m[2]);
        } else if (current && parsingMatch) {
          current.match = current.match || [];
          current.match.push(strip(inline));
        }
        continue;
      }
      if (parsingMatch && current && /^\s+-\s/.test(raw)) {
        current.match = current.match || [];
        current.match.push(strip(trimmed.replace(/^-\s*/, "")));
        continue;
      }
      const field = trimmed.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
      if (!field) { parsingMatch = false; continue; }
      const key = field[1];
      const value = field[2];
      if (key === "modelPolicy") { policy = strip(value); parsingMatch = false; }
      else if (key === "match") {
        if (!current) current = {};
        const val = value.trim();
        current.match = val.startsWith("[") ? val.replace(/^\[|\]$/g, "").split(",").map(strip).filter(Boolean) : [];
        parsingMatch = !val;
      } else if (current && indent >= 4) {
        (current as Record<string, unknown>)[key] = strip(value);
        parsingMatch = false;
      }
    }
    if (current) routes.push(current);
    return { modelPolicy: policy, routes };
  } catch {
    return empty;
  }
}

/** Read the global PilotV fallback model (router.scenarios.default). */
function readPilotVModel(env: NodeJS.ProcessEnv): string | undefined {
  const cfg = pilotConfigFilePath(env);
  if (!existsSync(cfg)) return undefined;
  try {
    const lines = readFileSync(cfg, "utf8").split(/\r?\n/);
    let inRouter = false;
    let inScenarios = false;
    for (const raw of lines) {
      const line = raw.replace(/#.*$/, "").replace(/\s+$/, "");
      if (!line.trim()) continue;
      const indent = line.length - line.trimStart().length;
      if (/^router\s*:/.test(line.trim())) { inRouter = true; inScenarios = false; continue; }
      if (inRouter && indent === 0 && !/^router\s*:/.test(line.trim())) break;
      if (inRouter && /^scenarios\s*:/.test(line.trim())) { inScenarios = true; continue; }
      if (inRouter && inScenarios) {
        const m = line.trim().match(/^default\s*:\s*(.+)$/);
        if (m) return m[1].trim().replace(/^["']|["']$/g, "");
      }
    }
  } catch { /* ignore */ }
  return undefined;
}

function pickWorkTypeModel(kind: string, prompt: string, env: NodeJS.ProcessEnv): string | undefined {
  const cfg = readExecutorRoutes(env);
  const text = String(prompt || "").toLowerCase();
  let best: { tool?: string; model?: string } | null = null;
  let bestScore = 0;
  for (const route of cfg.routes) {
    if (route.tool !== kind) continue;
    let score = 0;
    for (const kw of route.match || []) {
      const k = String(kw || "").toLowerCase().trim();
      if (!k) continue;
      if (text.includes(k) || (/^[a-z0-9 ._-]+$/.test(k) && new RegExp(`(^|[^a-z0-9])${k}([^a-z0-9]|$)`, "i").test(text))) score += 1;
    }
    if (score > bestScore) { bestScore = score; best = route; }
  }
  // Per-route model wins; else global policy decides.
  if (best?.model) return mapModel(kind, best.model) || best.model;
  if (cfg.modelPolicy === "default") return undefined;
  return mapModel(kind, readPilotVModel(env));
}

function lastUserText(request: CanonicalModelRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    const msg = request.messages[i];
    if (msg.role !== "user") continue;
    const parts: string[] = [];
    for (const block of msg.content) {
      if ((block as { type?: string }).type === "text") parts.push(String((block as { text?: string }).text || ""));
    }
    const joined = parts.join("\n").trim();
    if (joined) return joined;
  }
  return "";
}

function buildArgs(kind: string, prompt: string, model?: string): string[] {
  if (kind === "opencode") {
    const a = ["run", "--format", "json", "--auto"];
    if (model) a.push("--model", model);
    a.push(prompt);
    return a;
  }
  const a = ["-p", "--output-format", "json", "-y"];
  if (model) a.push("--model", model);
  a.push(prompt);
  return a;
}

/** Extract readable assistant text from a CLI's stdout (JSONL or plain). */
export function extractText(stdout: string): string {
  const raw = stdout.trim();
  if (!raw) return "";
  const chunks: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t) as Record<string, unknown>;
      // Only these keys carry assistant prose. Other keys (type, cost,
      // modelID, sessionID, time, tokens...) are metadata and are skipped.
      const TEXT_KEYS = new Set(["text", "content", "output", "result", "delta", "message", "part", "reasoningContent"]);
      const SKIP_KEYS = new Set(["type", "error", "modelID", "providerID", "sessionID", "callID", "id", "time", "cost"]);
      const collect = (value: unknown): void => {
        if (typeof value === "string") { chunks.push(value); return; }
        if (Array.isArray(value)) { value.forEach(collect); return; }
        if (value && typeof value === "object") {
          const r = value as Record<string, unknown>;
          // Prefer explicit text keys in declaration order.
          let descended = false;
          for (const key of Object.keys(r)) {
            if (SKIP_KEYS.has(key)) continue;
            if (TEXT_KEYS.has(key) || typeof r[key] === "object") {
              collect(r[key]);
              descended = true;
            }
          }
          if (!descended) return;
        }
      };
      if (obj.type === "error" || obj.isError === true) {
        chunks.push(String(obj.error ?? obj.message ?? t));
        continue;
      }
      // If this event is a text delta, grab just its text; otherwise walk all
      // non-metadata keys so nested assistant/message/content shapes work.
      if (typeof obj.text === "string") chunks.push(obj.text);
      else collect(obj);
    } catch {
      chunks.push(t);
    }
  }
  return chunks.join("").trim();
}

/**
 * Resolve a CLI binary into an executable + argv pair.
 * On Windows, Node scripts that are shipped without an extension and carry a
 * `#!/usr/bin/env node` shebang (e.g. WorkBuddy's `codebuddy`) cannot be
 * launched by CreateProcess with shell:false — spawn() fails with ENOENT even
 * though the file exists. Detect that case (no/win-non-exec extension) and run
 * the script explicitly through the current node.exe instead. Real .exe/.cmd
 * binaries (opencode) are spawned directly as before.
 */
function spawnSpec(bin: string, argv: string[]): { cmd: string; args: string[] } {
  const ext = path.extname(bin).toLowerCase();
  const winExecutable = [".exe", ".com", ".cmd", ".bat"].includes(ext);
  if (process.platform === "win32" && !winExecutable) {
    return { cmd: process.execPath, args: [bin.replace(/\//g, "\\"), ...argv] };
  }
  return { cmd: bin, args: argv };
}

/**
 * WorkBuddy's `bin/codebuddy` is an entry shim: without an explicit route it
 * does `require('../dist/codebuddy')` (the TUI bundle), but the desktop app
 * only ships `codebuddy-lite-wb.mjs` in dist/. That mismatch surfaces as
 * `Cannot find module '../dist/codebuddy'`, which hides the real problem.
 *
 * Pin the lite-wb route so the shim loads the bundle that actually exists.
 * A standalone CLI still cannot decrypt the desktop login state and will
 * report "Authentication required" — that is expected; the working path is
 * the desktop ACP runtime in runWorkBuddyViaDesktop(). This fallback only
 * makes sure the failure is accurate and diagnosable.
 */
function cliEnvFor(bin: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const name = path.basename(bin).toLowerCase();
  if (name === "codebuddy" || name.startsWith("codebuddy")) {
    return { ...env, CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1" };
  }
  return env;
}

async function runCli(bin: string, argv: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    let child;
    try {
      const { cmd, args } = spawnSpec(bin, argv);
      child = spawn(cmd, args, { cwd: env.PILOTV_EXECUTOR_CWD || undefined, env: cliEnvFor(bin, env), windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ stdout: "", stderr: String((error as Error)?.message || error), code: -1 });
      return;
    }
    let stdout = "";
    let stderr = "";
    const cap = 2_000_000;
    child.stdout.on("data", (c) => { if (stdout.length < cap) stdout += c.toString("utf8"); });
    child.stderr.on("data", (c) => { if (stderr.length < cap) stderr += c.toString("utf8"); });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", (error) => { clearTimeout(timer); resolve({ stdout, stderr: `${stderr}\n${error.message}`, code: -1 }); });
    child.on("close", (exitCode) => { clearTimeout(timer); resolve({ stdout, stderr, code: exitCode ?? -1 }); });
  });
}

type DirectResult = { text: string; model: string; error?: string };

/**
 * Execute Doubao through the Volcengine Ark OpenAI-compatible API. Credentials
 * come from the `volc_ark` provider in pilotdeck.yaml, with VOLC_ARK_API_KEY /
 * DOUBAO_API_KEY environment fallbacks.
 */
async function executeDoubaoViaApi(
  prompt: string,
  model: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<DirectResult> {
  const config = resolveDoubaoProviderConfig(env);
  const modelId = model || config.defaultModel;
  if (!config.apiKey) {
    return {
      text: "",
      model: modelId,
      error: "Doubao API key is not configured. Set model.providers.volc_ark.apiKey in ~/.pilotdeck/pilotdeck.yaml (or VOLC_ARK_API_KEY / DOUBAO_API_KEY). Get a key from https://console.volcengine.com/ark",
    };
  }

  try {
    const response = await fetch(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: "user", content: prompt }],
        stream: false,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      return {
        text: "",
        model: modelId,
        error: `Doubao API error ${response.status}: ${errorText}`,
      };
    }

    const data = await response.json() as {
      choices?: Array<{ message?: { content?: string } }>;
      error?: { message?: string };
    };

    if (data.error) {
      return {
        text: "",
        model: modelId,
        error: `Doubao API error: ${data.error.message || "Unknown error"}`,
      };
    }

    const text = data.choices?.[0]?.message?.content || "";
    if (!text) {
      return {
        text: "",
        model: modelId,
        error: "Doubao API returned empty response",
      };
    }

    return { text, model: modelId };
  } catch (error) {
    return {
      text: "",
      model: modelId,
      error: `Doubao API request failed: ${(error as Error)?.message || String(error)}`,
    };
  }
}

/** Run the external CLI and return the assistant text plus a diagnostic tag. */
export async function executeDirect(request: CanonicalModelRequest, env: NodeJS.ProcessEnv = process.env): Promise<DirectResult> {
  const { kind, forcedModel } = parseExecutorModel(request.model);
  const prompt = lastUserText(request);
  if (!prompt) return { text: "", model: kind, error: "No user message to send to the executor." };
  const picked = pickWorkTypeModel(kind, prompt, env);
  // Explicit model from the chat picker wins over route/policy selection.
  const model = forcedModel ? (mapModel(kind, forcedModel) || forcedModel) : picked;

  // Doubao uses API-based execution (no CLI binary needed).
  if (kind === "doubao") {
    return executeDoubaoViaApi(prompt, model, env);
  }

  // WorkBuddy first goes through the desktop app's already-authenticated CLI.
  // A standalone CLI cannot decrypt the desktop login state, so running it
  // directly would fail with "Authentication required"; the desktop runtime is
  // already signed in and can serve the turn.
  if (kind === "workbuddy") {
    const desktop = forcedModel
      ? await runWorkBuddyViaDesktopForced(prompt, model, env)
      : await runWorkBuddyViaDesktop(prompt, model, env);
    if (desktop) return desktop;
  }

  const bin = resolveBin(kind, env);
  if (!bin || !existsSync(bin)) {
    return { text: "", model: kind, error: `${kind} CLI not found at ${bin || "(unset)"}. Set PILOTV_${kind.toUpperCase()}_BIN.` };
  }
  const argv = buildArgs(kind, prompt, model);
  const result = await runCli(bin, argv, env, 300_000);
  const text = extractText(result.stdout);
  if (result.code !== 0 || !text) {
    const detail = [result.stderr, result.stdout].map((s) => s.trim()).filter(Boolean).join("\n").slice(0, 4000);
    return { text: text || detail, model: model || "(executor default)", error: detail ? `CLI exit ${result.code}: ${detail}` : `CLI exit ${result.code} with no output` };
  }
  return { text, model: model || "(executor default)" };
}

/**
 * Run a turn on the WorkBuddy desktop runtime with an explicitly selected model.
 * Used when the user picks a specific model from the chat picker.
 */
async function runWorkBuddyViaDesktopForced(
  prompt: string,
  model: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<{ text: string; model: string; error?: string } | null> {
  const probe = await getWorkBuddyEffectiveModel(env);
  if (!probe.modelId) return null;
  const result = await runWorkBuddyPrompt(prompt, { timeoutMs: 300_000, modelId: model }, env);
  if (!result.error && result.text) {
    return { text: result.text, model: result.model || model || probe.modelId };
  }
  return {
    text: result.text,
    model: model || probe.modelId,
    error: `WorkBuddy desktop run failed: ${result.error || "no output"}${result.modelNote ? ` (${result.modelNote})` : ""}`,
  };
}

/**
 * Run a turn on the WorkBuddy desktop runtime.
 *
 * The turn goes over ACP into a dedicated session, so it never lands in the
 * user's own conversation. The model is pinned per session, which is what
 * actually makes the requested model take effect.
 *
 * The executor's own default model is used first; only when that fails do we
 * retry with the PilotV-configured model.
 *
 * Returns null when no authenticated desktop session is available, so the
 * caller can fall back to the standalone CLI.
 */
async function runWorkBuddyViaDesktop(
  prompt: string,
  model: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<{ text: string; model: string; error?: string } | null> {
  const probe = await getWorkBuddyEffectiveModel(env);
  if (!probe.modelId) return null; // no desktop runtime reachable

  const first = await runWorkBuddyPrompt(prompt, { timeoutMs: 300_000 }, env);
  if (!first.error && first.text) {
    return { text: first.text, model: first.model || probe.modelId };
  }

  // Fallback: retry once with the PilotV-configured model.
  if (model) {
    const second = await runWorkBuddyPrompt(prompt, { timeoutMs: 300_000, modelId: model }, env);
    if (!second.error && second.text) {
      return { text: second.text, model: second.model || model };
    }
  }

  return {
    text: first.text,
    model: model || probe.modelId,
    error: `WorkBuddy desktop run failed: ${first.error || "no output"}`,
  };
}

export async function* streamDirect(request: CanonicalModelRequest, env: NodeJS.ProcessEnv = process.env): AsyncGenerator<CanonicalModelEvent> {
  yield { type: "request_started", provider: request.provider, model: request.model };
  yield { type: "message_start", role: "assistant" };
  const result = await executeDirect(request, env);
  const text = result.error ? `[执行器错误] ${result.error}\n\n${result.text}` : result.text;
  if (text) yield { type: "text_delta", text };
  yield { type: "message_end", finishReason: "stop" };
}

export async function completeDirect(request: CanonicalModelRequest, env: NodeJS.ProcessEnv = process.env): Promise<CanonicalModelResponse> {
  const result = await executeDirect(request, env);
  const text = result.error ? `[执行器错误] ${result.error}\n\n${result.text}` : result.text;
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    finishReason: "stop",
  };
}

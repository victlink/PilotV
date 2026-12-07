/**
 * WorkBuddy desktop-session bridge.
 *
 * The standalone WorkBuddy CLI cannot decrypt the desktop app's login state on
 * its own: the access/refresh tokens in
 * `auth/workbuddy-desktop.info` are wrapped in an at-rest envelope that is only
 * unsealable with the Electron safeStorage master key, which lives in the
 * desktop process. Running the CLI by hand therefore fails with
 * "Authentication required. Please use /login command".
 *
 * The desktop app solves this with a sidecar: `main/sidecar-entry.js` hosts a
 * JSON-RPC control pipe, spawns CLI runtimes and pushes the credential
 * material to them over a named pipe. Any CLI it spawns is authenticated.
 *
 * This module talks to that same sidecar over its control pipe, reuses the
 * already-authenticated CLI runtimes it owns, and drives them over ACP (Agent
 * Client Protocol). Result: the PilotV executor can run real WorkBuddy turns
 * with the desktop login, no `/login` needed and no credential ever touches
 * this process.
 *
 * Why ACP and not the HTTP `/api/v1/runs` shortcut:
 *   - `/api/v1/runs` reuses whatever session the CLI instance currently has
 *     active, which pollutes the user's own conversation.
 *   - `/api/v1/runs` ignores the requested model, so the turn goes to a cloud
 *     model and gets rejected by the account quota (HTTP 429).
 *   - ACP gives us `session/new` (a private session) and `session/set_model`
 *     (pins the model for that session), and `session/prompt` streams the
 *     answer back as `agent_message_chunk` notifications.
 *
 * Protocol notes (verified against WorkBuddy 5.11.3 / CLI 2.176.0):
 *   - control pipe: \\.\pipe\workbuddy-<instanceToken>-sidecar-control-<uuid>
 *   - frames are newline terminated JSON-RPC 2.0 (requests and responses alike)
 *   - `session.list` -> [{sessionId, socketPath, acpEndpoint, pid, ...}]
 *   - `session.capture` -> {text} with the CLI's startup banner, which carries
 *     the gateway password
 *   - the CLI gateway requires `Authorization: Bearer <password>`
 *   - POST /api/v1/acp/connect -> {connectionId, sessionToken}
 *   - POST /api/v1/acp -> JSON-RPC; replies arrive as SSE `data:` frames
 */

import net from "node:net";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

const SIDECAR_VERSION = 6;

/** Resolve the sidecar runtime dir the same way the desktop app does. */
function instanceToken(configDir: string): string {
  return createHash("sha1").update(configDir).digest("hex").slice(0, 12);
}

function sidecarRuntimeDir(env: NodeJS.ProcessEnv): string {
  const configDir =
    env.WORKBUDDY_CONFIG_DIR ||
    env.CODEBUDDY_CONFIG_DIR ||
    path.join(os.homedir(), ".workbuddy");
  const token = instanceToken(configDir);
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (process.platform === "linux") {
    const xdg = process.env.XDG_RUNTIME_DIR?.trim();
    if (xdg) return path.join(xdg, "workbuddy", token);
    if (uid !== undefined) return `/run/user/${uid}/workbuddy/${token}`;
  }
  const name = uid === undefined ? "wb" : `wb-${createHash("sha1").update(String(uid)).digest("hex").slice(0, 6)}`;
  return path.join(os.tmpdir(), name, token);
}

function controlPipePath(env: NodeJS.ProcessEnv, pipeUuid: string): string {
  return `\\\\.\\pipe\\workbuddy-${instanceToken(
    env.WORKBUDDY_CONFIG_DIR || env.CODEBUDDY_CONFIG_DIR || path.join(os.homedir(), ".workbuddy"),
  )}-sidecar-control-${pipeUuid}`;
}

/** One JSON-RPC call over the sidecar control pipe. */
function sidecarRpc<T>(
  pipePath: string,
  method: string,
  params: Record<string, unknown> | undefined,
  timeoutMs = 20_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(pipePath);
    let buf = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`sidecar RPC timeout: ${method}`));
    }, timeoutMs);
    const finish = (err: Error | null, value?: T) => {
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve(value as T);
    };
    sock.on("error", (e) => finish(e));
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const frame = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!frame) continue;
        let msg: { id?: number; result?: unknown; error?: { code: number; message: string } };
        try {
          msg = JSON.parse(frame);
        } catch {
          continue;
        }
        if (msg.id !== 1) continue; // notification (e.g. session.exited)
        if (msg.error) finish(new Error(`sidecar ${method} failed: ${msg.error.code} ${msg.error.message}`));
        else finish(null, msg.result as T);
      }
    });
    sock.on("connect", () => {
      sock.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n");
    });
  });
}

interface SidecarSession {
  sessionId: string;
  socketPath: string;
  acpEndpoint: string;
  pid: number;
}

interface SidecarPidFile {
  pid: number;
  token: string;
  version: number;
  controlPipeUuid?: string;
}

/** Read the sidecar pid file to learn the control pipe uuid. */
function readPidFile(env: NodeJS.ProcessEnv): SidecarPidFile | null {
  const file = path.join(sidecarRuntimeDir(env), "sidecar.pid");
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as SidecarPidFile;
    if (!parsed?.controlPipeUuid) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** A live WorkBuddy CLI gateway owned by the desktop app. */
export interface WorkBuddyRuntime {
  endpoint: string;
  password: string;
  sessionId: string;
  pid: number;
  busy: boolean;
  writerOccupied: boolean;
}

let cachedRuntimes: WorkBuddyRuntime[] | null = null;
let cachedAt = 0;
const RUNTIME_TTL_MS = 20_000;

/**
 * WorkBuddy 5.11.x keeps the signed-in CLI gateway inside the desktop process
 * (in-main daemon / prewarm pool), so `session.list` can legitimately be empty
 * while a logged-in gateway is live. Discover that gateway from the
 * credentials the desktop app exports to child processes, plus an optional
 * published snapshot for gateways started outside this process tree.
 */
async function discoverDirectGateways(env: NodeJS.ProcessEnv): Promise<WorkBuddyRuntime[]> {
  const password = env.CODEBUDDY_GATEWAY_PASSWORD || env.WORKBUDDY_GATEWAY_PASSWORD || "";
  const candidates: { endpoint: string; password: string }[] = [];
  const addFromUrl = (value?: string) => {
    if (!value) return;
    try {
      const u = new URL(value);
      if (u.hostname === "127.0.0.1" || u.hostname === "localhost") {
        candidates.push({ endpoint: `http://127.0.0.1:${u.port || 80}`, password });
      }
    } catch {
      /* malformed url - ignore */
    }
  };

  if (password) {
    addFromUrl(env.CODEBUDDY_GATEWAY_URL || env.WORKBUDDY_GATEWAY_URL);
    addFromUrl(env.CODEBUDDY_SERVICE_PROXY_URL);
  }

  const cfgDir = env.PILOTDECK_HOME || path.join(os.homedir(), ".pilotdeck");
  const snapshot = path.join(cfgDir, "workbuddy-gateway.json");
  if (existsSync(snapshot)) {
    try {
      const info = JSON.parse(readFileSync(snapshot, "utf8")) as { endpoint?: string; password?: string };
      const pw = info.password || password;
      if (info.endpoint && pw) {
        candidates.push({ endpoint: String(info.endpoint).replace(/\/$/, ""), password: pw });
      }
    } catch {
      /* stale or malformed snapshot - ignore */
    }
  }

  const found: WorkBuddyRuntime[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    if (!c.endpoint || !c.password || seen.has(c.endpoint)) continue;
    seen.add(c.endpoint);
    try {
      const res = await fetch(`${c.endpoint}/api/v1/auth/status`, {
        headers: { Authorization: `Bearer ${c.password}` },
        signal: AbortSignal.timeout(4000),
      });
      const body = (await res.json()) as { authenticated?: boolean };
      if (!body?.authenticated) continue;
      found.push({
        endpoint: c.endpoint,
        password: c.password,
        sessionId: "(in-process)",
        pid: 0,
        busy: false,
        writerOccupied: false,
      });
    } catch {
      /* gateway went away - ignore */
    }
  }
  return found;
}

/**
 * Discover running WorkBuddy CLI gateways owned by the desktop app.
 * Ordered by preference: instances whose ACP writer is free come first, so we
 * never fight the desktop app for a session.
 */
export async function discoverWorkBuddyRuntimes(
  env: NodeJS.ProcessEnv = process.env,
): Promise<WorkBuddyRuntime[]> {
  if (cachedRuntimes && Date.now() - cachedAt < RUNTIME_TTL_MS) return cachedRuntimes;

  const direct = await discoverDirectGateways(env);
  const finish = (runtimes: WorkBuddyRuntime[]) => {
    cachedRuntimes = runtimes;
    cachedAt = Date.now();
    return runtimes;
  };

  const pidFile = readPidFile(env);
  if (!pidFile) return finish(direct);
  const pipe = controlPipePath(env, pidFile.controlPipeUuid!);

  let sessions: SidecarSession[] = [];
  try {
    sessions = await sidecarRpc<SidecarSession[]>(pipe, "session.list", undefined, 10_000);
  } catch {
    return finish(direct);
  }

  const found: WorkBuddyRuntime[] = direct.slice();
  if (!Array.isArray(sessions)) return finish(found);
  for (const session of sessions) {
    const base = session.acpEndpoint.replace(/\/api\/v1\/acp\/?$/, "");
    if (!base) continue;
    let password = "";
    try {
      const captured = await sidecarRpc<{ text?: string }>(
        pipe,
        "session.capture",
        { sessionId: session.sessionId, lines: 200 },
        10_000,
      );
      const match = /Password\s+(\S+)/.exec(captured?.text || "");
      if (match) password = match[1];
    } catch {
      continue;
    }
    if (!password) continue;

    let busy = false;
    let writerOccupied = false;
    try {
      const res = await fetch(`${base}/api/v1/status`, {
        headers: { Authorization: `Bearer ${password}` },
        signal: AbortSignal.timeout(5000),
      });
      const body = (await res.json()) as { data?: { busy?: boolean } };
      busy = Boolean(body?.data?.busy);
    } catch {
      /* keep defaults */
    }
    try {
      const res = await fetch(`${base}/api/v1/sessions/live`, {
        headers: { Authorization: `Bearer ${password}` },
        signal: AbortSignal.timeout(5000),
      });
      const body = (await res.json()) as { data?: { writerOccupied?: boolean } };
      writerOccupied = Boolean(body?.data?.writerOccupied);
    } catch {
      /* keep defaults */
    }

    found.push({
      endpoint: base,
      password,
      sessionId: session.sessionId,
      pid: session.pid,
      busy,
      writerOccupied,
    });
  }

  found.sort((a, b) => {
    const score = (r: WorkBuddyRuntime) => (r.busy ? 2 : 0) + (r.writerOccupied ? 1 : 0);
    return score(a) - score(b);
  });
  cachedRuntimes = found;
  cachedAt = Date.now();
  return found;
}

/**
 * Discover a running, authenticated WorkBuddy CLI owned by the desktop app.
 * Returns null when the desktop app is not running or no session is alive.
 */
export async function discoverWorkBuddyRuntime(
  env: NodeJS.ProcessEnv = process.env,
): Promise<WorkBuddyRuntime | null> {
  const runtimes = await discoverWorkBuddyRuntimes(env);
  for (const rt of runtimes) {
    try {
      const res = await fetch(`${rt.endpoint}/api/v1/auth/status`, {
        headers: { Authorization: `Bearer ${rt.password}` },
        signal: AbortSignal.timeout(5000),
      });
      const body = (await res.json()) as { authenticated?: boolean };
      if (!body?.authenticated) continue;
    } catch {
      continue;
    }
    return rt;
  }
  return null;
}

/* ------------------------------------------------------------------ ACP client */

function parseAcpFrames(text: string): Record<string, any>[] {
  const out: Record<string, any>[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const raw = line.slice(5).trim();
    if (!raw) continue;
    try {
      out.push(JSON.parse(raw));
    } catch {
      /* ignore malformed frame */
    }
  }
  return out;
}

/** A live ACP connection to one CLI gateway. */
class AcpConnection {
  private nextId = 1;

  constructor(private readonly runtime: WorkBuddyRuntime) {}

  private connectionId = "";
  private sessionToken = "";

  async connect(): Promise<this> {
    const res = await fetch(`${this.runtime.endpoint}/api/v1/acp/connect`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.runtime.password}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`ACP connect failed (HTTP ${res.status})`);
    const body = (await res.json()) as { connectionId?: string; sessionToken?: string };
    this.connectionId = body?.connectionId || "";
    this.sessionToken = body?.sessionToken || "";
    if (!this.connectionId) throw new Error("ACP connect returned no connectionId");
    return this;
  }

  /** Send one JSON-RPC request and collect the frames that come back. */
  async call(
    method: string,
    params: Record<string, unknown>,
    { timeoutMs = 300_000 }: { timeoutMs?: number } = {},
  ): Promise<{ result?: Record<string, any>; frames: Record<string, any>[] }> {
    const id = this.nextId++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.runtime.endpoint}/api/v1/acp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.runtime.password}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "acp-connection-id": this.connectionId,
          "acp-session-token": this.sessionToken,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: controller.signal,
      });
      const text = await res.text();
      const frames = parseAcpFrames(text);
      const reply = frames.find((f) => f.id === id);
      if (reply?.error) {
        const err = new Error(reply.error.message || `ACP ${method} failed`) as Error & {
          code?: number;
          data?: unknown;
        };
        err.code = reply.error.code;
        err.data = reply.error.data;
        throw err;
      }
      return { result: reply?.result, frames };
    } finally {
      clearTimeout(timer);
    }
  }

  async initialize(): Promise<this> {
    await this.call(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        clientInfo: { name: "pilotv-executor", version: "1.0.0" },
      },
      { timeoutMs: 30000 },
    );
    return this;
  }
}

/* ------------------------------------------------------------------ model helpers */

/** Read the model the CLI is currently using. */
export async function getWorkBuddyEffectiveModel(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ modelId?: string; source?: string }> {
  const runtime = await discoverWorkBuddyRuntime(env);
  if (!runtime) return {};
  try {
    const res = await fetch(`${runtime.endpoint}/api/v1/model-variants/lite`, {
      headers: { Authorization: `Bearer ${runtime.password}` },
      signal: AbortSignal.timeout(8000),
    });
    const body = (await res.json()) as { data?: { effectiveModelId?: string; source?: string } };
    return { modelId: body?.data?.effectiveModelId, source: body?.data?.source };
  } catch {
    return {};
  }
}

/**
 * Point the CLI at a specific model.
 *
 * The gateway exposes the effective model through `variantModels.lite`; writing
 * it lands in the project-level settings scope (`source: settings-project`),
 * so the desktop app's own global default is left alone.
 */
export async function setWorkBuddyModel(
  modelId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ ok: boolean; error?: string }> {
  const runtime = await discoverWorkBuddyRuntime(env);
  if (!runtime) return { ok: false, error: "WorkBuddy desktop session not found." };
  try {
    const res = await fetch(`${runtime.endpoint}/api/v1/settings/variantModels`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${runtime.password}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ value: { lite: modelId } }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      return { ok: false, error: body?.error?.message || `HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: (error as Error)?.message || String(error) };
  }
}

/* ------------------------------------------------------------------ run a turn */

export interface WorkBuddyRunResult {
  text: string;
  error?: string;
  sessionId?: string;
  model?: string;
  endpoint?: string;
}

/**
 * Run one prompt on an authenticated WorkBuddy CLI and collect the reply.
 *
 * The turn runs in a dedicated ACP session (`session/new`) so it never lands
 * in the user's own conversation, and the model is pinned per session via
 * `session/set_model` so the requested model is actually the one used.
 */
export async function runWorkBuddyPrompt(
  prompt: string,
  options: { timeoutMs?: number; cwd?: string; modelId?: string } = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<WorkBuddyRunResult> {
  const timeoutMs = options.timeoutMs ?? 300_000;
  const cwd = options.cwd || process.cwd();
  const modelId = options.modelId || undefined;

  const runtimes = await discoverWorkBuddyRuntimes(env);
  if (runtimes.length === 0) {
    return {
      text: "",
      error:
        "WorkBuddy desktop session not found. Start the WorkBuddy desktop app (it owns the logged-in CLI runtime) and retry.",
    };
  }

  const failures: string[] = [];
  for (const runtime of runtimes) {
    try {
      const conn = await new AcpConnection(runtime).connect();
      await conn.initialize();

      const created = await conn.call("session/new", { cwd, mcpServers: [] }, { timeoutMs: 60000 });
      const sessionId = created.result?.sessionId as string | undefined;
      if (!sessionId) throw new Error("ACP session/new returned no sessionId");

      let effectiveModel = created.result?.models?.currentModelId as string | undefined;
      if (modelId) {
        const set = await conn.call("session/set_model", { sessionId, modelId }, { timeoutMs: 30000 });
        effectiveModel = (set.result?.modelId as string | undefined) || modelId;
      }

      const prompted = await conn.call(
        "session/prompt",
        { sessionId, prompt: [{ type: "text", text: prompt }] },
        { timeoutMs },
      );

      let text = "";
      for (const frame of prompted.frames) {
        const update = frame.params?.update;
        if (update?.sessionUpdate === "agent_message_chunk" && update.content?.text) {
          text += update.content.text;
        }
      }

      const stopReason = prompted.result?.stopReason as string | undefined;
      const meta = (prompted.result?._meta || {}) as Record<string, string>;
      const errMeta = meta["codebuddy.ai/errorMessage"];
      if (stopReason === "refusal" || errMeta) {
        let message = errMeta;
        try {
          message = (JSON.parse(errMeta)?.message as string) || errMeta;
        } catch {
          /* keep raw */
        }
        failures.push(`${runtime.endpoint}: ${message}`);
        continue;
      }

      return {
        text: text.trim(),
        sessionId,
        model: effectiveModel,
        endpoint: runtime.endpoint,
      };
    } catch (error) {
      failures.push(`${runtime.endpoint}: ${(error as Error)?.message || error}`);
    }
  }

  return {
    text: "",
    error: failures.length ? failures.join(" | ") : "WorkBuddy desktop run produced no result.",
  };
}

/** Exposed for diagnostics: is the desktop sidecar reachable at all? */
export async function desktopSidecarStatus(env: NodeJS.ProcessEnv = process.env): Promise<{
  reachable: boolean;
  sessions: number;
  detail?: string;
}> {
  const pidFile = readPidFile(env);
  if (!pidFile) return { reachable: false, sessions: 0, detail: "sidecar pid file not found" };
  if (pidFile.version !== SIDECAR_VERSION) {
    return { reachable: false, sessions: 0, detail: `sidecar protocol v${pidFile.version} != v${SIDECAR_VERSION}` };
  }
  try {
    const sessions = await sidecarRpc<SidecarSession[]>(
      controlPipePath(env, pidFile.controlPipeUuid!),
      "session.list",
      undefined,
      8000,
    );
    return { reachable: true, sessions: Array.isArray(sessions) ? sessions.length : 0 };
  } catch (error) {
    return { reachable: false, sessions: 0, detail: (error as Error)?.message || String(error) };
  }
}

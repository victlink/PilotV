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
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

const SIDECAR_VERSION = 6;

/** WorkBuddy 5.13+ 自建会话前缀（用于清理我们留下的孤儿会话）。 */
const PROVISION_PREFIX = "pilotv-";
/** 自建运行时的复用窗口；超时后重新探活，仍活着就继续用。 */
const PROVISION_TTL_MS = 10 * 60 * 1000;
let provisioned: { runtime: WorkBuddyRuntime; at: number } | null = null;

function configDirOf(env: NodeJS.ProcessEnv): string {
  return env.WORKBUDDY_CONFIG_DIR || env.CODEBUDDY_CONFIG_DIR || path.join(os.homedir(), ".workbuddy");
}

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
  /** true = 我们自己通过 sidecar `session.create` 拉起来的运行时。 */
  provisioned?: boolean;
}

let cachedRuntimes: WorkBuddyRuntime[] | null = null;
let cachedAt = 0;
const RUNTIME_TTL_MS = 20_000;

/* ------------------------------------------------------------------ 自建运行时（5.13+） */

/**
 * WorkBuddy 5.13 把 agent 收进桌面主进程（`CODEBUDDY_HOST=workbuddy-desktop`），
 * 不再经 sidecar 的 `session.list` 暴露已登录的 CLI 运行时；prewarm 池里的网关
 * 又拿不到口令。`session.list` 于是恒为空，旧发现逻辑只能退回独立 CLI，而独立
 * CLI 解不开桌面版的登录态，必然 "Authentication required"。
 *
 * 唯一仍可用的通道是 sidecar 的 `session.create`：sidecar 用自己的凭据注入通道
 * （credential bootstrap）拉起 CLI 运行时，所以它拉起的进程是已登录的。我们自己
 * 建一个 `port: 0` 的会话，等 sidecar 通过 `session.ready` 回报端口，再从 banner
 * 里读出网关口令，就能像以前一样走 ACP。
 *
 * Kept in sync with cli/workbuddy-acp.mjs.
 */
function resolveWorkBuddyCliShim(env: NodeJS.ProcessEnv): string | null {
  const override = env.PILOTV_WORKBUDDY_BIN;
  if (override && existsSync(override)) return override;
  const root = "C:/Program Files/WorkBuddy/versions";
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    names = [];
  }
  let best: string | null = null;
  for (const name of names) {
    const candidate = `${root}/${name}/resources/app.asar.unpacked/cli/bin/codebuddy`;
    if (!existsSync(candidate)) continue;
    if (!best || name.localeCompare(best, undefined, { numeric: true }) > 0) best = name;
  }
  if (best) return `${root}/${best}/resources/app.asar.unpacked/cli/bin/codebuddy`;
  const legacy = "C:/Program Files/WorkBuddy/resources/app.asar.unpacked/cli/bin/codebuddy";
  return existsSync(legacy) ? legacy : null;
}

/** 控制管道路径；sidecar 不在或协议版本对不上时返回 null。 */
function sidecarPipe(env: NodeJS.ProcessEnv): string | null {
  const pidFile = readPidFile(env);
  if (!pidFile) return null;
  if (pidFile.version !== SIDECAR_VERSION) return null;
  return controlPipePath(env, pidFile.controlPipeUuid!);
}

/** 清掉我们以前留下的孤儿会话，避免每次重启都多一个常驻 CLI 进程。 */
async function killStaleProvisioned(pipe: string, keepId: string | null): Promise<void> {
  try {
    const sessions = await sidecarRpc<SidecarSession[]>(pipe, "session.list", undefined, 8000);
    if (!Array.isArray(sessions)) return;
    for (const session of sessions) {
      const id = String(session?.sessionId || "");
      if (!id.startsWith(PROVISION_PREFIX) || id === keepId) continue;
      try {
        await sidecarRpc(pipe, "session.kill", { sessionId: id }, 15000);
      } catch {
        /* 已经没了 */
      }
    }
  } catch {
    /* 列不出来就不清理 */
  }
}

async function provisionRuntime(env: NodeJS.ProcessEnv): Promise<WorkBuddyRuntime | null> {
  if (env.PILOTV_EXECUTOR_NO_PROVISION === "1") return null;
  const pipe = sidecarPipe(env);
  if (!pipe) return null;
  const shim = resolveWorkBuddyCliShim(env);
  if (!shim) return null;

  // 复用还活着的自建运行时（探活失败就丢弃重建）。
  if (provisioned && Date.now() - provisioned.at < PROVISION_TTL_MS) {
    const rt = provisioned.runtime;
    try {
      const res = await fetch(`${rt.endpoint}/api/v1/auth/status`, {
        headers: { Authorization: `Bearer ${rt.password}`, "x-codebuddy-request": "1" },
        signal: AbortSignal.timeout(4000),
      });
      const body = (await res.json()) as { authenticated?: boolean };
      if (body?.authenticated) return rt;
    } catch {
      /* 掉了，重建 */
    }
    provisioned = null;
  }

  await killStaleProvisioned(pipe, null);

  const sessionId = `${PROVISION_PREFIX}${randomUUID()}`;
  const cwd = path.join(os.tmpdir(), "pilotv-workbuddy-runtime");
  try {
    mkdirSync(cwd, { recursive: true });
  } catch {
    /* 用系统临时目录，失败就交给 spawn 报错 */
  }

  const kill = async () => {
    try {
      await sidecarRpc(pipe, "session.kill", { sessionId }, 15000);
    } catch {
      /* ignore */
    }
  };

  let created: SidecarSession | null = null;
  try {
    created = await sidecarRpc<SidecarSession>(
      pipe,
      "session.create",
      {
        sessionId,
        // 桌面版自己就是这么起的：node <cli/bin/codebuddy> --serve --session-id <id>
        // （sidecar 会再补 --port）。扩展名缺失的 shim 在 Windows 上必须经 node 启动。
        command: process.execPath,
        args: [shim, "--serve", "--session-id", sessionId],
        cwd,
        port: 0,
        cols: 120,
        rows: 40,
        env: {
          CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1",
          CODEBUDDY_FORCE_HEADLESS_BUNDLE: "1",
          WORKBUDDY_CONFIG_DIR: configDirOf(env),
        },
      },
      90000,
    );
  } catch {
    await kill();
    return null;
  }

  const base = String(created?.acpEndpoint || "").replace(/\/api\/v1\/acp\/?$/, "");
  if (!base) {
    await kill();
    return null;
  }

  let password = "";
  for (let attempt = 0; attempt < 5 && !password; attempt += 1) {
    try {
      const captured = await sidecarRpc<{ text?: string }>(
        pipe,
        "session.capture",
        { sessionId, lines: 300 },
        15000,
      );
      const match = /Password\s+(\S+)/.exec(captured?.text || "");
      if (match) password = match[1];
    } catch {
      /* 再试一次 */
    }
    if (!password) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!password) {
    await kill();
    return null;
  }

  try {
    const res = await fetch(`${base}/api/v1/auth/status`, {
      headers: { Authorization: `Bearer ${password}`, "x-codebuddy-request": "1" },
      signal: AbortSignal.timeout(5000),
    });
    const body = (await res.json()) as { authenticated?: boolean };
    if (!body?.authenticated) {
      await kill();
      return null;
    }
  } catch {
    await kill();
    return null;
  }

  const runtime: WorkBuddyRuntime = {
    endpoint: base,
    password,
    sessionId,
    pid: created?.pid ?? 0,
    busy: false,
    writerOccupied: false,
    provisioned: true,
  };
  provisioned = { runtime, at: Date.now() };
  return runtime;
}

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
        headers: { Authorization: `Bearer ${c.password}`, "x-codebuddy-request": "1" },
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
 * 已经存在的运行时（sidecar 会话 + 进程内/快照网关）。不做缓存、不自建。
 */
async function discoverExistingRuntimes(env: NodeJS.ProcessEnv): Promise<WorkBuddyRuntime[]> {
  const direct = await discoverDirectGateways(env);

  const pidFile = readPidFile(env);
  if (!pidFile) return direct;
  const pipe = controlPipePath(env, pidFile.controlPipeUuid!);

  let sessions: SidecarSession[] = [];
  try {
    sessions = await sidecarRpc<SidecarSession[]>(pipe, "session.list", undefined, 10_000);
  } catch {
    return direct;
  }

  const found: WorkBuddyRuntime[] = direct.slice();
  if (!Array.isArray(sessions)) return found;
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
        // 5.13 的网关要求这个头，缺了直接 403（旧的探测会静默吞掉这个错误）。
        headers: { Authorization: `Bearer ${password}`, "x-codebuddy-request": "1" },
        signal: AbortSignal.timeout(5000),
      });
      const body = (await res.json()) as { data?: { busy?: boolean } };
      busy = Boolean(body?.data?.busy);
    } catch {
      /* keep defaults */
    }
    try {
      const res = await fetch(`${base}/api/v1/sessions/live`, {
        headers: { Authorization: `Bearer ${password}`, "x-codebuddy-request": "1" },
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
  return found;
}

/**
 * Discover running WorkBuddy CLI gateways owned by the desktop app.
 * Ordered by preference: instances whose ACP writer is free come first, so we
 * never fight the desktop app for a session.
 *
 * 5.13+ 下 `session.list` 恒为空，这时让 sidecar 给我们自建一个已登录运行时
 * （见 provisionRuntime），而不是退回拿不到登录态的独立 CLI。
 */
export async function discoverWorkBuddyRuntimes(
  env: NodeJS.ProcessEnv = process.env,
): Promise<WorkBuddyRuntime[]> {
  if (cachedRuntimes && Date.now() - cachedAt < RUNTIME_TTL_MS) return cachedRuntimes;

  let found = await discoverExistingRuntimes(env);
  if (found.length === 0) {
    const runtime = await provisionRuntime(env);
    if (runtime) found = [runtime];
  }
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
        headers: { Authorization: `Bearer ${rt.password}`, "x-codebuddy-request": "1" },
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
        "x-codebuddy-request": "1",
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
          "x-codebuddy-request": "1",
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
      headers: { Authorization: `Bearer ${runtime.password}`, "x-codebuddy-request": "1" },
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
        "x-codebuddy-request": "1",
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
  /** 请求的模型没设上时的说明（退回运行时默认）。 */
  modelNote?: string;
  /** true = 这一轮跑在我们自建的运行时上。 */
  provisioned?: boolean;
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
        "WorkBuddy desktop session not found. Start the WorkBuddy desktop app (it owns the sidecar that spawns logged-in CLI runtimes) and retry.",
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
      let modelNote: string | undefined;
      if (modelId) {
        // 请求的模型这个运行时不一定提供（例如 PilotV 侧自定义模型在新版桌面版里没了）。
        // 硬设会把整轮拖死，所以先看清单，不在清单里就退回运行时默认并记一笔。
        const available = created.result?.models?.availableModels as { modelId?: string }[] | undefined;
        const offered =
          !Array.isArray(available) ||
          available.length === 0 ||
          available.some((m) => m?.modelId === modelId);
        if (offered) {
          try {
            const set = await conn.call("session/set_model", { sessionId, modelId }, { timeoutMs: 30000 });
            effectiveModel = (set.result?.modelId as string | undefined) || modelId;
          } catch (error) {
            modelNote = `set_model(${modelId}) failed: ${(error as Error)?.message || error}; kept ${
              effectiveModel || "runtime default"
            }`;
          }
        } else {
          modelNote = `model "${modelId}" is not offered by this runtime; kept ${
            effectiveModel || "runtime default"
          }`;
        }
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
        modelNote,
        provisioned: Boolean(runtime.provisioned),
      };
    } catch (error) {
      failures.push(`${runtime.endpoint}: ${(error as Error)?.message || error}`);
      // 自建运行时挂了就作废缓存，下次调用重新让 sidecar 拉一个。
      if (runtime.provisioned) {
        provisioned = null;
        cachedRuntimes = null;
      }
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

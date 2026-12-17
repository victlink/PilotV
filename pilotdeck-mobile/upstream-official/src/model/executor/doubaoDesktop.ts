/**
 * Doubao desktop-chat bridge.
 *
 * Drives the Doubao desktop app's own conversation window over the app's
 * Chromium DevTools Protocol (CDP) endpoint instead of calling the Volcengine
 * Ark HTTP API. The user must have the app's remote-debugging toggle enabled
 * (`doubao://inspect/#remote-debugging` -> "Allow remote debugging for this
 * browser instance"); Doubao writes the local port + browser ws path to
 * `<User Data>/DevToolsActivePort`.
 *
 * Protocol notes (verified against Doubao 2.40.18 / Chromium 147):
 *   - when the inspect window is not open, the browser ws handshake answers
 *     403 "Connection rejected"; the official Doubao CLI opens the inspect
 *     page (`doubao://inspect/#remote-debugging`) and retries, which makes the
 *     app show a "要允许远程调试吗？" dialog; after the user clicks 允许 the
 *     pending handshake completes
 *   - one persistent browser WebSocket is kept for the gateway process and
 *     reused across turns
 *   - page target: `doubao://doubao-chat/chat` (location is
 *     `chrome://doubao-chat/chat...`), attached with flatten:true
 *   - composer: `[contenteditable="true"].tiptap.ProseMirror`
 *   - send button: `[data-testid="chat_input_send_button"]`
 *   - model mode picker: `[data-testid="chat_input_action_model"]` with
 *     menuitem labels 快速 / 专家
 *   - assistant messages: `[data-testid="receive_message"]`, answer text in
 *     `[data-testid="message_text_content"]`, streaming marker
 *     `[data-streaming="true"]`
 */

import { spawn, execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

const INSPECT_URL = "doubao://inspect/#remote-debugging";
const DEFAULT_TURN_TIMEOUT_MS = 180_000;
const DEFAULT_APPROVAL_TIMEOUT_MS = 60_000;
const POLL_INTERVAL_MS = 300;
const STABLE_MS = 900;

export interface DoubaoDesktopRunOptions {
  timeoutMs?: number;
  approvalTimeoutMs?: number;
  modelId?: string;
}

export interface DoubaoDesktopRunResult {
  text: string;
  model?: string;
  error?: string;
  mode?: string;
  url?: string;
  modelNote?: string;
}

export interface DoubaoEndpoint {
  port: number;
  wsPath: string;
  url: string;
}

type CdpError = Error & {
  code?: string;
  statusCode?: number;
  cdpCode?: number;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function doubaoUserDataDirs(env: NodeJS.ProcessEnv): string[] {
  const override = env.PILOTV_DOUBAO_USER_DATA_DIR?.trim();
  if (override) return [override];
  const local = env.LOCALAPPDATA?.trim() || path.join(os.homedir(), "AppData", "Local");
  const roaming = env.APPDATA?.trim() || path.join(os.homedir(), "AppData", "Roaming");
  return [
    path.join(local, "Doubao", "User Data"),
    path.join(local, "Doubao"),
    path.join(roaming, "Doubao", "User Data"),
    path.join(roaming, "Doubao"),
  ];
}

/** Locate the local CDP browser endpoint Doubao advertises in DevToolsActivePort. */
export function findDoubaoEndpoint(env: NodeJS.ProcessEnv = process.env): DoubaoEndpoint | null {
  for (const dir of doubaoUserDataDirs(env)) {
    const file = path.join(dir, "DevToolsActivePort");
    if (!existsSync(file)) continue;
    let raw: string;
    try {
      raw = readFileSync(file, "utf8").trim();
    } catch {
      continue;
    }
    const [portText = "", rawPath = ""] = raw.split(/\r?\n/);
    const port = Number(portText.trim());
    const wsPath = rawPath.trim();
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (!/^\/devtools\/browser\/[A-Za-z0-9-]+$/.test(wsPath)) continue;
    return { port, wsPath, url: `ws://127.0.0.1:${port}${wsPath}` };
  }
  return null;
}

/** Map a UI model id ("doubao::fast" / "doubao::expert") to the desktop mode label. */
export function resolveDoubaoDesktopMode(modelId?: string): string | null {
  if (!modelId) return null;
  const normalized = modelId.trim().toLowerCase();
  if (normalized === "fast" || normalized === "快速") return "快速";
  if (normalized === "expert" || normalized === "专家") return "专家";
  return null;
}

function endpointMissingError(): CdpError {
  const err = new Error(
    `未检测到豆包桌面版调试端口。请打开豆包桌面版，进入 ${INSPECT_URL}，` +
      `勾选“Allow remote debugging for this browser instance”，并在弹出“要允许远程调试吗？”时点击“允许”。`,
  ) as CdpError;
  err.code = "DOUBAO_DESKTOP_DISABLED";
  return err;
}

function friendlyConnectError(error: CdpError, ep: DoubaoEndpoint): CdpError {
  const code = error.code || "";
  if (code === "DOUBAO_CDP_REJECTED") {
    return Object.assign(
      new Error(
        `豆包桌面版拒绝了调试连接（HTTP 403 Connection rejected）。请打开 ${INSPECT_URL} ` +
          `并勾选“Allow remote debugging for this browser instance”，在豆包弹出“要允许远程调试吗？”时点击“允许”。`,
      ),
      { code: "DOUBAO_DESKTOP_APPROVAL_REQUIRED", cause: error },
    ) as CdpError;
  }
  if (code === "DOUBAO_CDP_APPROVAL_TIMEOUT") {
    return Object.assign(
      new Error(
        `等待豆包桌面版授权超时：请在豆包弹出“要允许远程调试吗？”对话框时点击“允许”。` +
          `若没有弹框，请打开 ${INSPECT_URL} 并确认已勾选“Allow remote debugging for this browser instance”。`,
      ),
      { code: "DOUBAO_DESKTOP_APPROVAL_TIMEOUT", cause: error },
    ) as CdpError;
  }
  return Object.assign(
    new Error(
      `无法连接豆包桌面版调试端口 127.0.0.1:${ep.port}（${error.message}）。` +
        `请确认豆包桌面版正在运行且已打开对话窗口；如刚重启豆包，请到 ${INSPECT_URL} ` +
        `确认已勾选“Allow remote debugging for this browser instance”。`,
    ),
    { code: "DOUBAO_DESKTOP_UNREACHABLE", cause: error },
  ) as CdpError;
}

function openInspectPage(): void {
  try {
    if (process.platform === "win32") {
      const child = spawn("cmd.exe", ["/d", "/s", "/c", `start "" "${INSPECT_URL}"`], {
        windowsHide: true,
        stdio: "ignore",
        detached: true,
      });
      child.on("error", () => {});
      child.unref();
    } else if (process.platform === "darwin") {
      const child = execFile("open", [INSPECT_URL]);
      child.on("error", () => {});
    }
  } catch {
    /* best effort - the caller surfaces actionable approval guidance */
  }
}

type PendingCall = {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

class CdpConnection {
  private nextId = 0;
  private pending = new Map<number, PendingCall>();
  private closed = false;
  private closeHandlers: Array<() => void> = [];

  private constructor(private readonly ws: WebSocket) {
    ws.on("message", (data) => this.handleMessage(data));
    ws.on("close", () => this.handleClose());
    ws.on("error", () => this.handleClose());
  }

  static connect(url: string, handshakeTimeoutMs: number): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(url, { handshakeTimeout: handshakeTimeoutMs, perMessageDeflate: false });
      const fail = (error: CdpError): void => {
        if (settled) return;
        settled = true;
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        reject(error);
      };
      ws.once("open", () => {
        if (settled) {
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          return;
        }
        settled = true;
        resolve(new CdpConnection(ws));
      });
      ws.once("unexpected-response", (req, res) => {
        const status = res.statusCode || 0;
        res.resume();
        const err = Object.assign(
          new Error(`豆包 CDP 握手被拒绝：HTTP ${status}${res.statusMessage ? ` ${res.statusMessage}` : ""}`),
          {
            statusCode: status,
            code: status === 403 ? "DOUBAO_CDP_REJECTED" : "DOUBAO_CDP_HTTP",
          },
        ) as CdpError;
        try {
          req.destroy();
        } catch {
          /* ignore */
        }
        fail(err);
      });
      ws.once("error", (err) => {
        const message = String((err as Error)?.message || err);
        const timeout = /handshake|timeout/i.test(message);
        fail(
          Object.assign(new Error(`豆包 CDP 连接失败：${message}`), {
            code: timeout ? "DOUBAO_CDP_APPROVAL_TIMEOUT" : "DOUBAO_CDP_SOCKET",
          }) as CdpError,
        );
      });
      ws.once("close", () => {
        fail(Object.assign(new Error("豆包 CDP 握手期间连接被关闭"), { code: "DOUBAO_CDP_CLOSED" }) as CdpError);
      });
    });
  }

  get alive(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  onClose(handler: () => void): void {
    this.closeHandlers.push(handler);
  }

  call(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30_000): Promise<unknown> {
    if (!this.alive) {
      return Promise.reject(Object.assign(new Error("豆包 CDP 连接已断开"), { code: "DOUBAO_CDP_CLOSED" }));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`豆包页面响应超时：${method}`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      const payload: Record<string, unknown> = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error as Error);
      }
    });
  }

  close(): void {
    try {
      this.ws.terminate();
    } catch {
      /* ignore */
    }
    this.handleClose();
  }

  private handleMessage(raw: WebSocket.RawData): void {
    let message: { id?: number; result?: unknown; error?: { code?: number; message?: string } };
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      const error = Object.assign(
        new Error(`${pending.method}: ${message.error.message || "CDP error"}`),
        { cdpCode: message.error.code },
      ) as CdpError;
      pending.reject(error);
    } else {
      pending.resolve(message.result);
    }
  }

  private handleClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(Object.assign(new Error("豆包 CDP 连接已断开"), { code: "DOUBAO_CDP_CLOSED" }));
    }
    this.pending.clear();
    for (const handler of this.closeHandlers.splice(0)) {
      try {
        handler();
      } catch {
        /* ignore */
      }
    }
  }
}

let sharedConnection: CdpConnection | null = null;

async function getSharedConnection(env: NodeJS.ProcessEnv, approvalTimeoutMs: number): Promise<CdpConnection> {
  if (sharedConnection?.alive) return sharedConnection;
  sharedConnection = null;

  const endpoint = findDoubaoEndpoint(env);
  if (!endpoint) throw endpointMissingError();

  const attempt = async (): Promise<CdpConnection> => {
    try {
      return await CdpConnection.connect(endpoint.url, approvalTimeoutMs);
    } catch (error) {
      throw friendlyConnectError(error as CdpError, endpoint);
    }
  };

  let connection: CdpConnection;
  try {
    connection = await attempt();
  } catch (error) {
    const code = (error as CdpError).code;
    // Same flow as the official Doubao CLI: a rejected handshake usually means
    // the inspect window that hosts the approval dialog is not open. Open it
    // and retry while Doubao waits for the user to click 允许.
    if (code === "DOUBAO_DESKTOP_APPROVAL_REQUIRED" && env.PILOTV_DOUBAO_NO_OPEN_INSPECT !== "1") {
      openInspectPage();
      await sleep(1200);
      connection = await attempt();
    } else {
      throw error;
    }
  }

  sharedConnection = connection;
  connection.onClose(() => {
    if (sharedConnection === connection) sharedConnection = null;
  });
  return connection;
}

interface PageTargetInfo {
  targetId?: string;
  type?: string;
  url?: string;
  title?: string;
}

class DoubaoPageSession {
  private sessionId: string | null = null;

  constructor(private readonly connection: CdpConnection) {}

  async ensure(): Promise<string> {
    if (this.sessionId) return this.sessionId;
    const targets = (await this.connection.call("Target.getTargets", {}, undefined, 15_000)) as {
      targetInfos?: PageTargetInfo[];
    };
    const list = Array.isArray(targets?.targetInfos) ? targets.targetInfos : [];
    const page =
      list.find((t) => t.type === "page" && /doubao-chat\/chat/.test(String(t.url || ""))) ||
      list.find((t) => t.type === "page" && /doubao-chat/.test(String(t.url || "")));
    if (!page?.targetId) {
      throw new Error("未找到豆包桌面版对话页面（doubao-chat）。请打开豆包桌面版并停留在对话界面。");
    }
    const attached = (await this.connection.call(
      "Target.attachToTarget",
      { targetId: page.targetId, flatten: true },
      undefined,
      15_000,
    )) as { sessionId?: string };
    if (!attached?.sessionId) throw new Error("无法附加到豆包对话页面（Target.attachToTarget 未返回 sessionId）。");
    this.sessionId = attached.sessionId;
    return this.sessionId;
  }

  async evaluate<T>(expression: string, timeoutMs = 30_000): Promise<T> {
    const runOnce = async (): Promise<{ result?: { value?: unknown }; exceptionDetails?: unknown }> => {
      const sessionId = await this.ensure();
      return (await this.connection.call(
        "Runtime.evaluate",
        { expression, returnByValue: true, awaitPromise: true },
        sessionId,
        timeoutMs,
      )) as { result?: { value?: unknown }; exceptionDetails?: unknown };
    };

    let response;
    try {
      response = await runOnce();
    } catch (error) {
      const message = String((error as Error)?.message || error);
      if (/No session with given id|Session closed|Target closed/i.test(message)) {
        this.sessionId = null;
        response = await runOnce();
      } else {
        throw error;
      }
    }

    if (response?.exceptionDetails) {
      const details = response.exceptionDetails as { text?: string; exception?: { description?: string } };
      const description = details.exception?.description || details.text || "页面脚本异常";
      throw new Error(`豆包页面脚本执行失败：${String(description).slice(0, 500)}`);
    }
    return response?.result?.value as T;
  }

  async evaluateJson<T>(expression: string, timeoutMs = 30_000): Promise<T> {
    const raw = await this.evaluate<string>(expression, timeoutMs);
    return JSON.parse(String(raw)) as T;
  }

  async insertText(text: string): Promise<void> {
    const sessionId = await this.ensure();
    await this.connection.call("Input.insertText", { text }, sessionId, 15_000);
  }
}

interface PageSnapshot {
  url: string;
  rmCount: number;
  hasFresh: boolean;
  text: string;
  lastInnerText: string;
  streaming: number;
  anyStreaming: number;
  sendPresent: boolean;
  sendDisabled: boolean | null;
  editorText: string | null;
  model: string | null;
}

const TAG_OLD_MESSAGES_JS = `(() => {
  const messages = [...document.querySelectorAll('[data-testid="receive_message"]')];
  for (const message of messages) message.setAttribute("data-pilotv-old", "1");
  return JSON.stringify({ rmCount: messages.length });
})()`;

const FOCUS_EDITOR_JS = `(() => {
  const editor = document.querySelector('[contenteditable="true"]');
  if (!editor) return JSON.stringify({ ok: false, reason: "未找到豆包输入框" });
  editor.focus();
  const range = document.createRange();
  range.selectNodeContents(editor);
  const selection = window.getSelection();
  if (selection) {
    selection.removeAllRanges();
    selection.addRange(range);
  }
  return JSON.stringify({ ok: document.activeElement === editor, reason: document.activeElement === editor ? "" : "输入框未获得焦点" });
})()`;

const CLICK_SEND_JS = `(() => {
  const button = document.querySelector('[data-testid="chat_input_send_button"]');
  if (!button) return JSON.stringify({ ok: false, reason: "未找到发送按钮" });
  if (button.getAttribute("aria-disabled") === "true" || button.disabled === true) {
    return JSON.stringify({ ok: false, reason: "发送按钮不可用" });
  }
  button.click();
  return JSON.stringify({ ok: true });
})()`;

function snapshotExpression(baseCount: number): string {
  return `(() => {
  const messages = [...document.querySelectorAll('[data-testid="receive_message"]')];
  const fresh = messages.filter((message) => message.getAttribute("data-pilotv-old") !== "1");
  let latest = fresh[fresh.length - 1] || null;
  if (!latest && messages.length > ${Math.max(1, baseCount)}) latest = messages[messages.length - 1];
  let text = "";
  let streaming = 0;
  let lastInnerText = "";
  if (latest) {
    text = [...latest.querySelectorAll('[data-testid="message_text_content"]')]
      .map((node) => (node.innerText || "").trim())
      .filter(Boolean)
      .join("\\n\\n");
    streaming = latest.querySelectorAll('[data-streaming="true"]').length;
    lastInnerText = (latest.innerText || "").trim().slice(0, 600);
  }
  const send = document.querySelector('[data-testid="chat_input_send_button"]');
  const editor = document.querySelector('[contenteditable="true"]');
  const model = document.querySelector('[data-testid="chat_input_action_model"]');
  return JSON.stringify({
    url: location.href,
    rmCount: messages.length,
    hasFresh: !!latest,
    text,
    lastInnerText,
    streaming,
    anyStreaming: document.querySelectorAll('[data-streaming="true"]').length,
    sendPresent: !!send,
    sendDisabled: send ? (send.getAttribute("aria-disabled") === "true" || send.disabled === true) : null,
    editorText: editor ? (editor.innerText || "").trim() : null,
    model: model ? (model.innerText || "").trim() : null,
  });
})()`;
}

const OPEN_MODEL_MENU_JS = `(() => {
  const button = document.querySelector('[data-testid="chat_input_action_model"]');
  if (!button) return JSON.stringify({ ok: false, reason: "未找到模型选择按钮" });
  const rect = button.getBoundingClientRect();
  const options = {
    bubbles: true,
    cancelable: true,
    clientX: rect.x + rect.width / 2,
    clientY: rect.y + rect.height / 2,
    button: 0,
    buttons: 1,
    pointerId: 1,
    pointerType: "mouse",
    isPrimary: true,
  };
  button.dispatchEvent(new PointerEvent("pointerdown", options));
  button.dispatchEvent(new MouseEvent("mousedown", options));
  button.dispatchEvent(new PointerEvent("pointerup", options));
  button.dispatchEvent(new MouseEvent("mouseup", options));
  button.dispatchEvent(new MouseEvent("click", options));
  return JSON.stringify({ ok: true });
})()`;

function modelItemsExpression(label: string, click: boolean): string {
  return `(() => {
  const label = ${JSON.stringify(label)};
  const items = [...document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"]')];
  const visible = items.filter((item) => {
    const rect = item.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && (item.innerText || "").trim() === label;
  });
  if (${click ? "true" : "false"} && visible.length > 0) {
    const target = visible[0];
    const rect = target.getBoundingClientRect();
    const options = {
      bubbles: true,
      cancelable: true,
      clientX: rect.x + rect.width / 2,
      clientY: rect.y + rect.height / 2,
      button: 0,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
    };
    target.dispatchEvent(new PointerEvent("pointerdown", options));
    target.dispatchEvent(new MouseEvent("mousedown", options));
    target.dispatchEvent(new PointerEvent("pointerup", options));
    target.dispatchEvent(new MouseEvent("mouseup", options));
    target.click();
  }
  return JSON.stringify({ labels: items.map((item) => (item.innerText || "").trim()).filter(Boolean), clicked: ${click ? "true" : "false"} && visible.length > 0 });
})()`;
}

async function readSnapshot(session: DoubaoPageSession, baseCount: number, timeoutMs = 15_000): Promise<PageSnapshot> {
  return session.evaluateJson<PageSnapshot>(snapshotExpression(baseCount), timeoutMs);
}

async function waitForIdle(session: DoubaoPageSession, maxWaitMs: number): Promise<boolean> {
  const until = Date.now() + maxWaitMs;
  while (Date.now() < until) {
    const snapshot = await readSnapshot(session, 0);
    if (snapshot.anyStreaming === 0) return true;
    await sleep(POLL_INTERVAL_MS);
  }
  return false;
}

async function applyModelMode(
  session: DoubaoPageSession,
  label: string,
): Promise<{ ok: boolean; current: string | null; reason?: string }> {
  const before = await readSnapshot(session, 0);
  if (!before.model) return { ok: false, current: null, reason: "未找到模型选择按钮" };
  if (before.model === label) return { ok: true, current: before.model };

  const opened = await session.evaluateJson<{ ok: boolean; reason?: string }>(OPEN_MODEL_MENU_JS);
  if (!opened.ok) return { ok: false, current: before.model, reason: opened.reason || "无法打开模型菜单" };

  let appeared = false;
  for (let i = 0; i < 25; i += 1) {
    await sleep(120);
    const probe = await session.evaluateJson<{ labels: string[] }>(modelItemsExpression(label, false));
    if (probe.labels.includes(label)) {
      appeared = true;
      break;
    }
  }
  if (!appeared) {
    // Close the menu if it opened with different labels.
    await session
      .evaluate(
        `(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); document.body.click(); return "ok"; })()`,
        5000,
      )
      .catch(() => {});
    return { ok: false, current: before.model, reason: `模型菜单中没有“${label}”选项` };
  }

  await session.evaluateJson<{ clicked: boolean }>(modelItemsExpression(label, true));
  for (let i = 0; i < 25; i += 1) {
    await sleep(120);
    const after = await readSnapshot(session, 0);
    if (after.model === label) return { ok: true, current: after.model };
  }
  const after = await readSnapshot(session, 0);
  return { ok: false, current: after.model, reason: `切换到“${label}”后模型标签仍为“${after.model || "未知"}”` };
}

function formatModel(mode: string | null): string {
  return mode ? `doubao-desktop:${mode}` : "doubao-desktop";
}

let turnChain: Promise<unknown> = Promise.resolve();

/**
 * Send one prompt to the currently open Doubao desktop conversation and wait
 * for the assistant reply. Turns are serialized because the UI has a single
 * composer.
 */
export function runDoubaoDesktopPrompt(
  prompt: string,
  options: DoubaoDesktopRunOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<DoubaoDesktopRunResult> {
  if (testRunner) return testRunner(prompt, options, env);
  const run = turnChain.then(
    () => runTurn(prompt, options, env),
    () => runTurn(prompt, options, env),
  );
  turnChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

type DoubaoPromptRunner = (
  prompt: string,
  options: DoubaoDesktopRunOptions,
  env: NodeJS.ProcessEnv,
) => Promise<DoubaoDesktopRunResult>;

let testRunner: DoubaoPromptRunner | null = null;

/** Replace the CDP transport for unit tests; pass null to restore. */
export function setDoubaoDesktopRunnerForTests(runner: DoubaoPromptRunner | null): void {
  testRunner = runner;
}

async function runTurn(
  prompt: string,
  options: DoubaoDesktopRunOptions,
  env: NodeJS.ProcessEnv,
): Promise<DoubaoDesktopRunResult> {
  const text = String(prompt || "").trim();
  if (!text) return { text: "", model: "doubao-desktop", error: "没有可发送给豆包桌面版的内容。" };

  const envTimeout = Number(env.PILOTV_DOUBAO_TIMEOUT_MS);
  const timeoutMs =
    options.timeoutMs ?? (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_TURN_TIMEOUT_MS);
  const envApproval = Number(env.PILOTV_DOUBAO_APPROVAL_TIMEOUT_MS);
  const approvalTimeoutMs =
    options.approvalTimeoutMs ??
    (Number.isFinite(envApproval) && envApproval > 0 ? envApproval : DEFAULT_APPROVAL_TIMEOUT_MS);
  const deadline = Date.now() + timeoutMs;

  let mode: string | null = null;
  let modelNote: string | undefined;
  try {
    const connection = await getSharedConnection(env, approvalTimeoutMs);
    const session = new DoubaoPageSession(connection);
    await session.ensure();

    if (!(await waitForIdle(session, Math.min(30_000, timeoutMs)))) {
      return {
        text: "",
        model: formatModel(null),
        error: "豆包桌面版当前仍在生成上一条回复，请等待生成结束后重试。",
      };
    }

    const desiredMode = resolveDoubaoDesktopMode(options.modelId);
    mode = (await readSnapshot(session, 0)).model;
    if (desiredMode) {
      const switched = await applyModelMode(session, desiredMode);
      if (switched.ok) mode = switched.current || desiredMode;
      else {
        mode = switched.current;
        modelNote = `无法切换豆包桌面模式到“${desiredMode}”：${switched.reason || "未知原因"}；保持“${mode || "当前模式"}”`;
      }
    }

    const baseline = await session.evaluateJson<{ rmCount: number }>(TAG_OLD_MESSAGES_JS);
    const focused = await session.evaluateJson<{ ok: boolean; reason?: string }>(FOCUS_EDITOR_JS);
    if (!focused.ok) {
      return {
        text: "",
        model: formatModel(mode),
        modelNote,
        error: `无法将焦点放到豆包桌面版输入框（${focused.reason || "未知原因"}）。请确认豆包已登录并停留在对话页面。`,
      };
    }

    await session.insertText(text);

    let ready = false;
    while (Date.now() < deadline) {
      const state = await readSnapshot(session, baseline.rmCount);
      if (state.sendPresent && state.sendDisabled !== true && state.editorText) {
        ready = true;
        break;
      }
      await sleep(120);
    }
    if (!ready) {
      return {
        text: "",
        model: formatModel(mode),
        modelNote,
        error: "豆包桌面版输入框未就绪（发送按钮不可用或文本未写入输入框）。",
      };
    }

    const clicked = await session.evaluateJson<{ ok: boolean; reason?: string }>(CLICK_SEND_JS);
    if (!clicked.ok) {
      return {
        text: "",
        model: formatModel(mode),
        modelNote,
        error: `无法点击豆包桌面版发送按钮（${clicked.reason || "未知原因"}）。`,
      };
    }

    let latest: PageSnapshot | null = null;
    let lastText = "";
    let stableSince = 0;
    while (Date.now() < deadline) {
      await sleep(POLL_INTERVAL_MS);
      let state: PageSnapshot;
      try {
        state = await readSnapshot(session, baseline.rmCount);
      } catch {
        continue; // page navigation / transient detach while generating
      }
      latest = state;
      if (!state.hasFresh) {
        stableSince = 0;
        continue;
      }
      if (state.streaming > 0) {
        stableSince = 0;
      }
      if (state.text) {
        if (state.text !== lastText) {
          lastText = state.text;
          stableSince = 0;
        } else if (state.streaming === 0) {
          if (!stableSince) stableSince = Date.now();
          if (Date.now() - stableSince >= STABLE_MS) {
            return {
              text: state.text,
              model: formatModel(mode),
              mode: mode || undefined,
              url: state.url,
              modelNote,
            };
          }
        } else {
          stableSince = 0;
        }
      }
    }

    const detail = latest
      ? `最后状态：streaming=${latest.streaming}，textLen=${latest.text.length}，url=${latest.url}` +
        (latest.lastInnerText ? `，预览=${JSON.stringify(latest.lastInnerText.slice(0, 160))}` : "")
      : "未取得页面状态";
    return {
      text: latest?.text || "",
      model: formatModel(mode),
      mode: mode || undefined,
      url: latest?.url,
      modelNote,
      error: `等待豆包桌面版回复超时（${Math.round(timeoutMs / 1000)} 秒）。${detail}`,
    };
  } catch (error) {
    return {
      text: "",
      model: formatModel(mode),
      mode: mode || undefined,
      modelNote,
      error: (error as Error)?.message || String(error),
    };
  }
}

/** Exposed for diagnostics/tests: reset the cached transport. */
export function closeDoubaoDesktopConnection(): void {
  if (sharedConnection) {
    sharedConnection.close();
    sharedConnection = null;
  }
}

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Download, Monitor, RefreshCw, RotateCcw, Smartphone } from "lucide-react";
import { authenticatedFetch } from "../../../../utils/api";
import {
  nativeAppUpdateAvailable,
  showNativeAppUpdate,
} from "../../../app-shell/pilotvNative";
import { SettingsCard } from "../../shared/view";

type UpdateMode = "manual" | "auto";

type UpdateTarget = {
  tagName?: string;
  sourceSha?: string;
  [key: string]: unknown;
};

type UpdateCheckResult = {
  source?: string;
  mode?: string;
  hasUpdate?: boolean;
  canUpdate?: boolean;
  checkUnavailable?: boolean;
  reason?: string | null;
  current?: { tagName?: string; sourceSha?: string } | null;
  latest?: UpdateTarget | null;
  localHead?: string;
  remoteHead?: string;
};

type UpdateStatus = {
  updateInProgress?: boolean;
  currentUpdateId?: string | null;
  lastUpdateResult?: {
    success?: boolean;
    needsRestart?: boolean;
    error?: string;
    reason?: string;
    target?: UpdateTarget;
  } | null;
};

type ApplyMessage = {
  stage?: string;
  status?: string;
  message?: string;
  reason?: string;
};

const UPDATE_MODE_URL = "/api/pilotv/update-mode";
const UPDATE_INFO_URL = "/api/update/info";
const UPDATE_CHECK_URL = "/api/update/check";
const UPDATE_APPLY_URL = "/api/update/apply";
const UPDATE_STATUS_URL = "/api/update/status";
const UPDATE_RESTART_URL = "/api/update/restart";

async function readPayload(response: Response): Promise<Record<string, unknown>> {
  const payload = await response.json().catch(() => null) as
    | (Record<string, unknown> & { error?: string; message?: string })
    | null;
  if (!response.ok) {
    const error = new Error(payload?.message || payload?.error || `HTTP ${response.status}`);
    (error as Error & { reason?: string }).reason =
      typeof payload?.reason === "string" ? payload.reason : undefined;
    throw error;
  }
  if (!payload || typeof payload !== "object") throw new Error("响应格式错误");
  return payload;
}

function createUpdateId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch { /* 非安全上下文可能没有 randomUUID */ }
  return `web-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function errorReason(error: unknown): string {
  if (error && typeof error === "object" && "reason" in error) {
    const value = (error as { reason?: unknown }).reason;
    if (typeof value === "string" && value) return value;
  }
  return "";
}

async function consumeApplyStream(
  response: Response,
  onProgress: (message: string) => void,
): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    let failure: (Error & { reason?: string }) | null = null;
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let message: ApplyMessage | null = null;
      try { message = JSON.parse(trimmed) as ApplyMessage; } catch { continue; }
      if (message.stage === "progress" && message.message) onProgress(message.message);
      if (message.stage === "error" || message.status === "error") {
        failure = Object.assign(new Error(message.message || message.reason || "applyFailed"), {
          reason: message.reason,
        });
      }
    }
    if (failure) throw failure;
    return;
  }

  const decoder = new TextDecoder();
  let buffer = "";
  let failure: (Error & { reason?: string }) | null = null;
  const handleLine = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    let message: ApplyMessage | null = null;
    try { message = JSON.parse(trimmed) as ApplyMessage; } catch { return; }
    if (message.stage === "progress" && message.message) onProgress(message.message);
    if (message.stage === "error" || message.status === "error") {
      failure = Object.assign(new Error(message.message || message.reason || "applyFailed"), {
        reason: message.reason,
      });
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        handleLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
      if (done) break;
    }
    handleLine(buffer);
  } finally {
    reader.releaseLock?.();
  }
  if (failure) throw failure;
}

/**
 * 「关于」里的更新卡片：
 *  - App 端：在安卓 WebView 壳里通过 window.PilotVApp.showAppUpdate() 打开原生更新对话框，
 *    手动/自动升级模式在原生弹窗中切换并保存在手机端。
 *  - 电脑端：直接调用宿主的 /api/update/* 接口检查/应用/重启，并通过
 *    /api/pilotv/update-mode 切换手动/自动升级模式（后端持久化并驱动后台自动更新）。
 */
export default function PilotVUpdateCard() {
  const { t } = useTranslation("settings");
  const key = (name: string) => `settingsPage.about.updateCard.${name}`;
  const [nativeAvailable, setNativeAvailable] = useState(false);
  const [mode, setMode] = useState<UpdateMode | null>(null);
  const [modeSaving, setModeSaving] = useState(false);
  const [modeError, setModeError] = useState("");
  const [modeUnavailable, setModeUnavailable] = useState(false);
  const [current, setCurrent] = useState<{ tagName?: string; sourceSha?: string } | null>(null);
  const [currentLoaded, setCurrentLoaded] = useState(false);
  const [checkResult, setCheckResult] = useState<UpdateCheckResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [progressMessage, setProgressMessage] = useState("");
  const [restartRequired, setRestartRequired] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [backgroundUpdateInProgress, setBackgroundUpdateInProgress] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    setNativeAvailable(nativeAppUpdateAvailable());

    const load = async () => {
      const [modeResult, infoResult, statusResult] = await Promise.allSettled([
        authenticatedFetch(UPDATE_MODE_URL, { suppressServerErrorToast: true }),
        authenticatedFetch(UPDATE_INFO_URL, { suppressServerErrorToast: true }),
        authenticatedFetch(UPDATE_STATUS_URL, { suppressServerErrorToast: true }),
      ]);
      if (!active) return;

      if (modeResult.status === "fulfilled" && modeResult.value.ok) {
        const payload = await modeResult.value.json().catch(() => null) as { mode?: string } | null;
        if (!active) return;
        if (payload?.mode === "auto" || payload?.mode === "manual") {
          setMode(payload.mode);
          setModeUnavailable(false);
        } else {
          setModeUnavailable(true);
        }
      } else if (active) {
        setModeUnavailable(true);
      }

      if (infoResult.status === "fulfilled" && infoResult.value.ok) {
        const payload = await infoResult.value.json().catch(() => null) as
          | { current?: { tagName?: string; sourceSha?: string } | null }
          | null;
        if (active) {
          setCurrent(payload?.current ?? null);
          setCurrentLoaded(true);
        }
      }

      if (statusResult.status === "fulfilled" && statusResult.value.ok) {
        const status = await statusResult.value.json().catch(() => null) as UpdateStatus | null;
        if (active) {
          if (status?.updateInProgress) setBackgroundUpdateInProgress(true);
          if (status?.lastUpdateResult?.needsRestart) setRestartRequired(true);
        }
      }
    };

    void load();
    return () => { active = false; };
  }, []);

  const reasonText = (reason?: string | null): string => {
    if (!reason) return "";
    const translationKey = `settingsPage.about.webUpdateReasons.${reason}`;
    const text = t(translationKey);
    return text === translationKey ? reason : text;
  };

  const describeError = (caught: unknown): string => {
    const reason = errorReason(caught);
    if (reason) return reasonText(reason);
    return caught instanceof Error ? caught.message : String(caught);
  };

  const changeMode = async (next: UpdateMode) => {
    if (modeSaving || next === mode) return;
    setModeSaving(true);
    setModeError("");
    try {
      const response = await authenticatedFetch(UPDATE_MODE_URL, {
        method: "PUT",
        body: JSON.stringify({ mode: next }),
        suppressServerErrorToast: true,
      });
      const payload = await readPayload(response);
      setMode(payload.mode === "auto" ? "auto" : "manual");
    } catch (caught) {
      setModeError(describeError(caught));
    } finally {
      setModeSaving(false);
    }
  };

  const check = async () => {
    if (checking || applying) return;
    setChecking(true);
    setError("");
    try {
      const response = await authenticatedFetch(UPDATE_CHECK_URL, {
        method: "POST",
        suppressServerErrorToast: true,
      });
      const payload = await readPayload(response) as UpdateCheckResult;
      setCheckResult(payload);
      if (payload.current) setCurrent(payload.current);
      setCurrentLoaded(true);
    } catch (caught) {
      setError(describeError(caught));
    } finally {
      setChecking(false);
    }
  };

  const applyUpdate = async () => {
    const target = checkResult?.latest;
    if (!target || applying) return;
    setApplying(true);
    setProgressMessage("");
    setError("");
    try {
      const response = await authenticatedFetch(UPDATE_APPLY_URL, {
        method: "POST",
        body: JSON.stringify({ target, updateId: createUpdateId() }),
        suppressServerErrorToast: true,
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as
          | { reason?: string; message?: string }
          | null;
        throw Object.assign(new Error(payload?.message || payload?.reason || `HTTP ${response.status}`), {
          reason: payload?.reason,
        });
      }
      await consumeApplyStream(response, (message) => setProgressMessage(message));
      setRestartRequired(true);
      setProgressMessage("");
    } catch (caught) {
      setError(describeError(caught));
    } finally {
      setApplying(false);
    }
  };

  const restart = async () => {
    if (restarting) return;
    setRestarting(true);
    setError("");
    try {
      const response = await authenticatedFetch(UPDATE_RESTART_URL, {
        method: "POST",
        suppressServerErrorToast: true,
      });
      await readPayload(response);
      window.setTimeout(() => { window.location.reload(); }, 3000);
    } catch (caught) {
      setError(describeError(caught));
      setRestarting(false);
    }
  };

  const latestVersion = checkResult?.latest?.tagName
    || (checkResult?.latest?.sourceSha ? String(checkResult.latest.sourceSha).slice(0, 8) : "");
  const currentVersion = current?.tagName || (current?.sourceSha ? current.sourceSha.slice(0, 8) : "");
  const canApply = Boolean(checkResult?.hasUpdate && checkResult?.canUpdate && checkResult?.latest) && !restartRequired;
  const busy = checking || applying || restarting || backgroundUpdateInProgress;

  return (
    <SettingsCard className="pilotv-update-card">
      <header className="pilotv-update-header">
        <span className="pilotv-update-header-icon" aria-hidden="true"><RefreshCw size={19} /></span>
        <div>
          <h2>{t(key("title"))}</h2>
          <p>{t(key("summary"))}</p>
        </div>
      </header>

      <div className="pilotv-update-sections">
        {nativeAvailable ? (
          <section className="pilotv-update-section">
            <div className="pilotv-update-section-head">
              <span className="pilotv-update-icon" aria-hidden="true"><Smartphone size={17} /></span>
              <div>
                <h3>{t(key("app.title"))}</h3>
                <p>{t(key("app.summary"))}</p>
              </div>
            </div>
            <div className="app-client-actions">
              <button
                type="button"
                className="app-client-link primary pilotv-update-button"
                onClick={() => { showNativeAppUpdate(); }}
              >
                <Download size={15} aria-hidden="true" />{t(key("app.open"))}
              </button>
            </div>
            <p className="app-client-footnote">{t(key("app.footnote"))}</p>
          </section>
        ) : null}

        <section className="pilotv-update-section">
          <div className="pilotv-update-section-head">
            <span className="pilotv-update-icon" aria-hidden="true"><Monitor size={17} /></span>
            <div>
              <h3>{t(key("pc.title"))}</h3>
              <p>{t(key("pc.summary"))}</p>
            </div>
          </div>

          <div className="pilotv-update-row">
            <span className="pilotv-update-label">{t(key("pc.currentVersion"))}</span>
            <strong>{currentVersion || (currentLoaded ? t(key("pc.unknownVersion")) : "—")}</strong>
          </div>

          <div className="pilotv-update-mode-block">
            <span className="pilotv-update-label">{t(key("pc.modeLabel"))}</span>
            {mode !== null ? (
              <>
                <div className="pilotv-update-mode" role="group" aria-label={t(key("pc.modeLabel"))}>
                  <button
                    type="button"
                    className={mode === "manual" ? "selected" : ""}
                    aria-pressed={mode === "manual"}
                    disabled={modeSaving}
                    onClick={() => void changeMode("manual")}
                  >
                    {t(key("pc.modeManual"))}
                  </button>
                  <button
                    type="button"
                    className={mode === "auto" ? "selected" : ""}
                    aria-pressed={mode === "auto"}
                    disabled={modeSaving}
                    onClick={() => void changeMode("auto")}
                  >
                    {t(key("pc.modeAuto"))}
                  </button>
                </div>
                <p className="pilotv-update-hint">
                  {t(key(mode === "auto" ? "pc.autoHint" : "pc.manualHint"))}
                </p>
              </>
            ) : (
              <p className="pilotv-update-hint">
                {modeUnavailable ? t(key("pc.modeUnavailable")) : "…"}
              </p>
            )}
            {modeError ? (
              <p className="pilotv-update-error" role="alert">
                {t(key("pc.modeSaveFailed"))} {modeError}
              </p>
            ) : null}
          </div>

          <div className="app-client-actions">
            <button
              type="button"
              className="app-client-link pilotv-update-button"
              disabled={busy}
              onClick={() => void check()}
            >
              <RefreshCw size={15} aria-hidden="true" />
              {t(key(checking ? "pc.checking" : "pc.check"))}
            </button>
            {canApply ? (
              <button
                type="button"
                className="app-client-link primary pilotv-update-button"
                disabled={busy}
                onClick={() => void applyUpdate()}
              >
                <Download size={15} aria-hidden="true" />
                {t(key(applying ? "pc.applying" : "pc.apply"))}
              </button>
            ) : null}
            {restartRequired ? (
              <button
                type="button"
                className="app-client-link primary pilotv-update-button"
                disabled={applying || restarting}
                onClick={() => void restart()}
              >
                <RotateCcw size={15} aria-hidden="true" />
                {t(key(restarting ? "pc.restarting" : "pc.restart"))}
              </button>
            ) : null}
          </div>

          {applying && progressMessage ? (
            <p className="pilotv-update-progress" role="status">{progressMessage}</p>
          ) : null}
          {backgroundUpdateInProgress && !applying ? (
            <p className="pilotv-update-progress" role="status">{t(key("pc.updateInProgress"))}</p>
          ) : null}
          {restartRequired ? (
            <p className="pilotv-update-hint">{t(key("pc.restartHint"))}</p>
          ) : null}
          {checkResult ? (
            <p className="pilotv-update-result" role="status">
              {checkResult.hasUpdate && latestVersion ? (
                <>
                  {t(key("pc.updateAvailable"))} <strong>{latestVersion}</strong>
                  {checkResult.canUpdate ? null : ` · ${reasonText(checkResult.reason || "checkFailed")}`}
                </>
              ) : (
                reasonText(checkResult.reason || "upToDate")
              )}
            </p>
          ) : null}
          {error ? (
            <p className="pilotv-update-error" role="alert">{error}</p>
          ) : null}
        </section>
      </div>
    </SettingsCard>
  );
}

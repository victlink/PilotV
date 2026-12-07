import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Plus, Trash2 } from "lucide-react";
import SettingsCard from "../../../shared/view/SettingsCard";
import { patch } from "../../modelPool/utils/patch";
import { buildModelRefOptions } from "../../modelPool/utils/modelRefs";
import type { PilotDeckConfig } from "../../modelPool/types";

type WorkType = {
  id: string;
  label: string;
  tool: "opencode" | "workbuddy";
  model: string;
  match: string[];
};

type ExecutorRoutes = {
  enabled?: boolean;
  default?: string;
  modelPolicy?: "pilotv" | "default";
  routes?: WorkType[];
};

type Props = {
  config: PilotDeckConfig;
  onChange: (next: PilotDeckConfig) => void;
};

const DEFAULT_ROUTES: ExecutorRoutes = {
  enabled: true,
  default: "opencode",
  routes: [],
};

function readRoutes(config: PilotDeckConfig): ExecutorRoutes {
  const raw = (config as Record<string, unknown>).executorRoutes;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return DEFAULT_ROUTES;
  const value = raw as ExecutorRoutes;
  return {
    enabled: value.enabled !== false,
    default: value.default === "workbuddy" ? "workbuddy" : "opencode",
    modelPolicy: value.modelPolicy === "default" ? "default" : "pilotv",
    routes: Array.isArray(value.routes) ? value.routes : [],
  };
}

function writeRoutes(config: PilotDeckConfig, next: ExecutorRoutes): PilotDeckConfig {
  return patch(config, ["executorRoutes"], next);
}

const inputClass =
  "h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-primary";
const labelClass = "mb-1 block text-[11px] text-muted-foreground";

export default function WorkTypeRouteSection({ config, onChange }: Props) {
  const { t } = useTranslation("settings");
  const routes = readRoutes(config);
  const modelOpts = useMemo(() => buildModelRefOptions(config), [config]);

  const update = (next: ExecutorRoutes) => onChange(writeRoutes(config, next));

  const setRoute = (index: number, key: keyof WorkType, value: string | string[]) => {
    const nextRoutes = (routes.routes || []).map((route, i) =>
      i === index
        ? ({ ...route, [key]: key === "tool" ? (value === "workbuddy" ? "workbuddy" : "opencode") : value } as WorkType)
        : route,
    );
    update({ ...routes, routes: nextRoutes });
  };

  const addRoute = () => {
    const id = `worktype-${Date.now().toString(36)}`;
    const next: WorkType = { id, label: "", tool: "opencode", model: "", match: [] };
    update({ ...routes, routes: [...(routes.routes || []), next] });
  };

  const removeRoute = (index: number) => {
    update({ ...routes, routes: (routes.routes || []).filter((_, i) => i !== index) });
  };

  return (
    <div className="route-page-content space-y-4">
      <SettingsCard className="p-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-sm font-medium text-foreground">
              {t("settingsPage.workTypeRoute.enableTitle")}
            </h2>
            <p className="mt-1 max-w-xl text-xs leading-relaxed text-muted-foreground">
              {t("settingsPage.workTypeRoute.enableDesc")}
            </p>
          </div>
          <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs text-foreground">
            <input
              type="checkbox"
              checked={routes.enabled !== false}
              onChange={(event) => update({ ...routes, enabled: event.target.checked })}
              className="h-4 w-4 accent-[var(--pd-accent)]"
            />
            {t("settingsPage.workTypeRoute.enabled")}
          </label>
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <div>
            <label className={labelClass}>{t("settingsPage.workTypeRoute.defaultTool")}</label>
            <select
              className={inputClass}
              value={routes.default || "opencode"}
              onChange={(event) => update({ ...routes, default: event.target.value })}
            >
              <option value="opencode">OpenCode（编码）</option>
              <option value="workbuddy">WorkBuddy（调研）</option>
            </select>
          </div>
        </div>
      </SettingsCard>

      <SettingsCard className="p-4">
        <h2 className="text-sm font-medium text-foreground">
          {t("settingsPage.workTypeRoute.directTitle")}
        </h2>
        <p className="mt-1 max-w-xl text-xs leading-relaxed text-muted-foreground">
          {t("settingsPage.workTypeRoute.directDesc")}
        </p>
        <div className="mt-4 max-w-md">
          <label className={labelClass}>{t("settingsPage.workTypeRoute.modelPolicy")}</label>
          <select
            className={inputClass}
            value={routes.modelPolicy || "pilotv"}
            onChange={(event) => update({ ...routes, modelPolicy: event.target.value as "pilotv" | "default" })}
          >
            <option value="pilotv">{t("settingsPage.workTypeRoute.policyPilotv")}</option>
            <option value="default">{t("settingsPage.workTypeRoute.policyDefault")}</option>
          </select>
          <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
            {t("settingsPage.workTypeRoute.policyHint")}
          </p>
        </div>
      </SettingsCard>

      <SettingsCard className="divide-y divide-border">
        {(routes.routes || []).map((route, index) => (
          <div key={route.id || index} className="p-4">
            <div className="mb-3 flex items-center justify-between">
              <span className="text-xs font-medium text-foreground">
                {t("settingsPage.workTypeRoute.workType")} {index + 1}
              </span>
              <button
                type="button"
                onClick={() => removeRoute(index)}
                title={t("settingsPage.workTypeRoute.remove")}
                className="rounded-md p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
              >
                <Trash2 size={14} />
              </button>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelClass}>{t("settingsPage.workTypeRoute.label")}</label>
                <input
                  className={inputClass}
                  value={route.label || ""}
                  placeholder="编码"
                  onChange={(event) => setRoute(index, "label", event.target.value)}
                />
              </div>
              <div>
                <label className={labelClass}>{t("settingsPage.workTypeRoute.id")}</label>
                <input
                  className={inputClass}
                  value={route.id || ""}
                  onChange={(event) => setRoute(index, "id", event.target.value)}
                />
              </div>
              <div>
                <label className={labelClass}>{t("settingsPage.workTypeRoute.tool")}</label>
                <select
                  className={inputClass}
                  value={route.tool || "opencode"}
                  onChange={(event) => setRoute(index, "tool", event.target.value)}
                >
                  <option value="opencode">OpenCode（编码）</option>
                  <option value="workbuddy">WorkBuddy（调研）</option>
                </select>
              </div>
              <div>
                <label className={labelClass}>{t("settingsPage.workTypeRoute.model")}</label>
                <select
                  className={inputClass}
                  value={route.model || ""}
                  onChange={(event) => setRoute(index, "model", event.target.value)}
                >
                  <option value="">{t("settingsPage.workTypeRoute.modelDefault")}</option>
                  {modelOpts.map((option) => (
                    <option key={option.value} value={option.value}>{option.label}</option>
                  ))}
                </select>
              </div>
              <div className="sm:col-span-2">
                <label className={labelClass}>{t("settingsPage.workTypeRoute.match")}</label>
                <input
                  className={inputClass}
                  value={(route.match || []).join(", ")}
                  placeholder="编码, 写代码, 重构, bug"
                  onChange={(event) =>
                    setRoute(
                      index,
                      "match",
                      event.target.value.split(",").map((item) => item.trim()).filter(Boolean),
                    )
                  }
                />
                <p className="mt-1 text-[11px] text-muted-foreground">
                  {t("settingsPage.workTypeRoute.matchHint")}
                </p>
              </div>
            </div>
          </div>
        ))}
        <div className="p-4">
          <button
            type="button"
            onClick={addRoute}
            className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs text-foreground hover:bg-muted"
          >
            <Plus size={14} />
            {t("settingsPage.workTypeRoute.add")}
          </button>
        </div>
      </SettingsCard>

      <p className="text-[11px] leading-relaxed text-muted-foreground">
        {t("settingsPage.workTypeRoute.footer")}
      </p>
    </div>
  );
}

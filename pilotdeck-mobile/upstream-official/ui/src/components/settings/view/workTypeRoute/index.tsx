import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { usePilotDeckConfig } from "../../../../hooks/usePilotDeckConfig";
import { configToYamlString, safeParseYaml } from "../modelPool/utils/configYaml";
import type { PilotDeckConfig } from "../modelPool/types";
import { ConfigSaveError } from "../../shared/view";
import WorkTypeRouteSection from "./components/WorkTypeRouteSection";

type WorkTypeRouteSectionsProps = {
  title: string;
};

export default function WorkTypeRouteSections({ title: _title }: WorkTypeRouteSectionsProps) {
  const { t } = useTranslation("settings");
  const { raw, commitRaw, loading, error } = usePilotDeckConfig();
  const parsedConfig = useMemo(() => safeParseYaml(raw), [raw]);

  const onFormChange = async (next: PilotDeckConfig) => {
    try {
      await commitRaw(configToYamlString(next));
    } catch (caught) {
      console.error("Failed to serialise work-type route config patch", caught);
    }
  };

  if (loading) {
    return (
      <div className="route-page-content">
        <div className="py-6 text-xs text-muted-foreground">
          {t("pilotDeckConfig.loading")}
        </div>
      </div>
    );
  }

  if (!parsedConfig) {
    return (
      <div className="route-page-content">
        <div className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-[var(--pd-danger-ink)]">
          {t("settingsPage.invalidYaml.workTypeRoute")}
        </div>
      </div>
    );
  }

  return (
    <>
      <ConfigSaveError error={error} />
      <WorkTypeRouteSection config={parsedConfig} onChange={onFormChange} />
    </>
  );
}

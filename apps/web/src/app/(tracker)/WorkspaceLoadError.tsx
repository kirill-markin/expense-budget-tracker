"use client";

import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";

import alertStyles from "@/ui/Alert.module.css";
import controlsStyles from "@/ui/Controls.module.css";
import { useFilteredMode } from "@/ui/FilteredModeProvider";

export const WorkspaceLoadError = (): ReactElement => {
  const { t } = useTranslation();
  const { modeTransitionPending, requestModeTransition } = useFilteredMode();

  return (
    <main className="container">
      <section className="panel" data-testid="workspace-load-error">
        <div className={alertStyles.alert} role="alert">
          <strong>{t("pageError.loadFailed")}</strong>
        </div>
        <div className={controlsStyles.segmented}>
          <button className={controlsStyles.segment} type="button" onClick={() => window.location.reload()}>
            {t("pageError.retry")}
          </button>
          <button
            className={controlsStyles.segment}
            type="button"
            data-testid="workspace-load-error-demo"
            disabled={modeTransitionPending}
            onClick={() => { void requestModeTransition("demo"); }}
          >
            {t("mode.demo")}
          </button>
        </div>
      </section>
    </main>
  );
};

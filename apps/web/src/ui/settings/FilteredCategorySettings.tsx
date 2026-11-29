"use client";

import { useState, useTransition, type ReactElement } from "react";
import { useRouter } from "next/navigation";
import { useTranslation } from "react-i18next";

import { fetchWithCsrf } from "@/lib/csrf";
import { cn } from "@/lib/cn";
import type { FilteredCategoryChanges, FilteredModeSettings } from "@/server/filteredModeSettings";
import controlStyles from "@/ui/Controls.module.css";
import { useCategoryLabel } from "@/ui/hooks/useCategoryLabel";

import settingsStyles from "./SettingsForm.module.css";

type Props = FilteredModeSettings & Readonly<{
  workspaceId: string;
  allCategories: ReadonlyArray<string>;
}>;

const CATEGORY_WHITESPACE = /[\p{White_Space}\uFEFF]/gu;

const formatWhitespaceCategory = (category: string): string =>
  JSON.stringify(category).replace(CATEGORY_WHITESPACE, (character) =>
    "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));

export const FilteredCategorySettings = (props: Props): ReactElement => {
  const { workspaceId, filteredModeEnabled, filteredCategories, allCategories } = props;
  const { t } = useTranslation();
  const router = useRouter();
  const categoryLabel = useCategoryLabel();
  const [draftEnabled, setDraftEnabled] = useState<boolean | undefined>();
  const [categoryEdits, setCategoryEdits] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [saving, setSaving] = useState<boolean>(false);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<boolean>(false);

  const savedSelection = new Set(filteredCategories);
  const enabled = draftEnabled ?? filteredModeEnabled;
  const selected = new Set(savedSelection);
  const add: Array<string> = [];
  const remove: Array<string> = [];
  for (const [category, checked] of categoryEdits) {
    if (savedSelection.has(category) === checked) continue;
    if (checked) {
      selected.add(category);
      add.push(category);
    } else {
      selected.delete(category);
      remove.push(category);
    }
  }
  const enabledChanged = enabled !== filteredModeEnabled;
  const selectionChanged = enabled && (add.length > 0 || remove.length > 0);
  const busy = saving || refreshing;

  const updateSelection = (edits: Iterable<readonly [string, boolean]>): void => {
    setCategoryEdits((previous) => {
      const next = new Map(previous);
      for (const [category, checked] of edits) {
        if (savedSelection.has(category) === checked) {
          next.delete(category);
        } else {
          next.set(category, checked);
        }
      }
      return next;
    });
    setSaved(false);
  };

  const selectAll = (): void => {
    const edits = new Map<string, boolean>();
    for (const category of selected) edits.set(category, false);
    for (const category of allCategories) edits.set(category, true);
    updateSelection(edits);
  };

  const handleSave = async (): Promise<void> => {
    setSaving(true);
    setError(null);
    setSaved(false);
    const patch: Readonly<{
      filteredModeEnabled?: boolean;
      filteredCategoryChanges?: FilteredCategoryChanges;
    }> = {
      ...(enabledChanged && { filteredModeEnabled: enabled }),
      ...(selectionChanged && { filteredCategoryChanges: { add, remove } }),
    };

    try {
      const response = await fetchWithCsrf("/api/workspace-settings", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "X-Expected-Workspace-Id": workspaceId,
        },
        body: JSON.stringify(patch),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${await response.text()}`);
      }
      startRefresh(() => {
        router.refresh();
        setDraftEnabled(undefined);
        setCategoryEdits(new Map());
        setSaved(true);
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={settingsStyles.form}>
      <div className={cn(settingsStyles.row, settingsStyles.rowWide)}>
        <label className={settingsStyles.checkboxLabel}>
          <input
            type="checkbox"
            role="switch"
            className={settingsStyles.filteredModeSwitch}
            data-testid="filtered-mode-enabled"
            aria-describedby="filtered-mode-sharing"
            checked={enabled}
            disabled={busy}
            onChange={(event) => {
              const checked = event.target.checked;
              setDraftEnabled(checked !== filteredModeEnabled ? checked : undefined);
              setSaved(false);
            }}
          />
          {t("settings.filteredModeEnabled")}
        </label>
        <p id="filtered-mode-sharing" className={settingsStyles.accessText}>
          {t("settings.filteredModeSharing")}
        </p>
        {enabled && (
          <fieldset className={settingsStyles.filteredCategoryGroup} disabled={busy} aria-describedby="filtered-mode-categories-hint">
            <legend className={settingsStyles.label}>{t("settings.filteredCategoriesLabel")}</legend>
            <p id="filtered-mode-categories-hint" className={settingsStyles.accessText}>
              {t("settings.filteredCategoriesHint")}
            </p>
            <div className={settingsStyles.filteredActions}>
              <button type="button" className={controlStyles.segment} data-testid="filtered-mode-select-all" onClick={selectAll}>{t("settings.selectAll")}</button>
              <button type="button" className={controlStyles.segment} data-testid="filtered-mode-clear" onClick={() => updateSelection(Array.from(selected, (category) => [category, false] as const))}>{t("settings.clear")}</button>
            </div>
            <div className={settingsStyles.filteredList}>
              {allCategories.map((category) => (
                <label key={category} className={settingsStyles.filteredItem}>
                  <input
                    type="checkbox"
                    data-testid={`filtered-mode-category-${category}`}
                    checked={selected.has(category)}
                    onChange={(event) => updateSelection([[category, event.target.checked]])}
                  />
                  {category.replace(CATEGORY_WHITESPACE, "").length === 0 ? (
                    <span>{t("txn.filterUncategorized")} <bdi dir="ltr">({formatWhitespaceCategory(category)})</bdi></span>
                  ) : categoryLabel(category)}
                </label>
              ))}
              {allCategories.length === 0 && (
                <span className={settingsStyles.label}>{t("settings.noCategories")}</span>
              )}
            </div>
          </fieldset>
        )}
        <div className={settingsStyles.control}>
          <button
            className={settingsStyles.save}
            type="button"
            data-testid="filtered-mode-save"
            onClick={handleSave}
            disabled={busy || (!enabledChanged && !selectionChanged)}
          >
            {busy ? t("common.saving") : t("common.save")}
          </button>
        </div>
        {error !== null && (
          <div className={settingsStyles.error} role="alert"><strong>{t("common.saveFailed")}</strong> {error}</div>
        )}
        {saved && <div className={settingsStyles.saved} role="status">{t("common.saved")}</div>}
      </div>
    </div>
  );
};

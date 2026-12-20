"use client";

import { type ReactElement, useCallback, useState } from "react";
import { useTranslation } from "react-i18next";

import { fetchWithCsrf } from "@/lib/csrf";

import styles from "./SettingsForm.module.css";

type Props = Readonly<{
  reportingCurrency: string;
  availableCurrencies: ReadonlyArray<string>;
  firstDayOfWeek: number;
  timezone: string;
  /**
   * Built on the server so hydration sees the same list the server rendered.
   * Browser and server ICU builds list different zone identifiers.
   */
  timezoneOptions: ReadonlyArray<string>;
}>;

const DAY_KEYS: ReadonlyArray<string> = [
  "days.monday", "days.tuesday", "days.wednesday", "days.thursday",
  "days.friday", "days.saturday", "days.sunday",
];

export const WorkspaceSettings = (props: Props): ReactElement => {
  const { reportingCurrency, availableCurrencies } = props;
  const { t } = useTranslation();
  const [selected, setSelected] = useState<string>(reportingCurrency);
  const [firstDayOfWeek, setFirstDayOfWeek] = useState<number>(props.firstDayOfWeek);
  const [timezone, setTimezone] = useState<string>(props.timezone);
  const [saving, setSaving] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<boolean>(false);

  const dirty = selected !== reportingCurrency || firstDayOfWeek !== props.firstDayOfWeek || timezone !== props.timezone;

  const handleSave = useCallback(async (): Promise<void> => {
    setSaving(true);
    setError(null);
    setSaved(false);

    const body: Record<string, unknown> = {};
    if (selected !== reportingCurrency) body.reportingCurrency = selected;
    if (firstDayOfWeek !== props.firstDayOfWeek) body.firstDayOfWeek = firstDayOfWeek;
    if (timezone !== props.timezone) body.timezone = timezone;

    const response = await fetchWithCsrf("/api/workspace-settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const text = await response.text();
      setError(text);
      setSaving(false);
      return;
    }

    if (selected !== reportingCurrency) {
      window.location.reload();
      return;
    }

    setSaving(false);
    setSaved(true);
  }, [selected, firstDayOfWeek, timezone, reportingCurrency, props.firstDayOfWeek, props.timezone]);

  return (
    <div className={styles.form}>
      <div className={styles.row}>
        <label className={styles.label} htmlFor="reporting-currency">
          {t("settings.reportingCurrency")}
        </label>
        <div className={styles.control}>
          <select id="reporting-currency" className={styles.select} value={selected}
            onChange={(e) => { setSelected(e.target.value); setSaved(false); }}>
            {availableCurrencies.map((c) => (<option key={c} value={c}>{c}</option>))}
          </select>
        </div>
      </div>

      <div className={styles.row}>
        <label className={styles.label} htmlFor="first-day-of-week">
          {t("settings.firstDayOfWeek")}
        </label>
        <div className={styles.control}>
          <select id="first-day-of-week" className={styles.select} value={firstDayOfWeek}
            onChange={(e) => { setFirstDayOfWeek(Number(e.target.value)); setSaved(false); }}>
            {DAY_KEYS.map((key, i) => (
              <option key={i + 1} value={i + 1}>{t(key)}</option>
            ))}
          </select>
        </div>
      </div>

      <div className={styles.row}>
        <label className={styles.label} htmlFor="timezone">
          {t("settings.timezone")}
        </label>
        <div className={styles.control}>
          <select id="timezone" className={styles.select} value={timezone}
            onChange={(e) => { setTimezone(e.target.value); setSaved(false); }}>
            {props.timezoneOptions.map((tz) => (<option key={tz} value={tz}>{tz}</option>))}
          </select>
        </div>
      </div>

      <div className={styles.row}>
        <div className={styles.control}>
          <button className={styles.save} type="button" onClick={handleSave} disabled={saving || !dirty}>
            {saving ? t("common.saving") : t("common.save")}
          </button>
        </div>
        {error !== null && (
          <div className={styles.error} role="alert"><strong>{t("common.saveFailed")}</strong> {error}</div>
        )}
        {saved && <div className={styles.saved}>{t("common.saved")}</div>}
      </div>
    </div>
  );
};

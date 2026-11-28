"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import {
  ACCOUNT_DELETION_PATH,
  ACCOUNT_DELETION_QUERY_PARAM,
  ACCOUNT_DELETION_RECEIPT_PATH,
  ACCOUNT_DELETION_RETURN_PATH,
} from "@/lib/accountDeletion";
import { readBrowserLogoutRedirect } from "@/lib/browserLogout";
import { cn } from "@/lib/cn";
import { fetchWithCsrf, hasCsrfToken } from "@/lib/csrf";
import { invalidateTrackerSession } from "@/lib/trackerHistory";
import settingsStyles from "@/ui/settings/SettingsForm.module.css";

type DeletionError = "accountDeletion.requestFailed" | "accountDeletion.workspaceReview";
type AccountDeletionProps = Readonly<{ subject: string; email: string; recentlySignedIn: boolean; expanded: boolean }>;

const showReceipt = (): void => {
  invalidateTrackerSession();
  window.location.replace(ACCOUNT_DELETION_RECEIPT_PATH);
};

export function AccountDeletion({ subject, email, recentlySignedIn, expanded }: AccountDeletionProps) {
  const { t } = useTranslation();
  const [confirmEmail, setConfirmEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [needsSignIn, setNeedsSignIn] = useState(!recentlySignedIn);
  const [error, setError] = useState<DeletionError | null>(null);
  const summary = useRef<HTMLElement>(null);
  const signInButton = useRef<HTMLButtonElement>(null);
  const focusSignIn = useRef(false);

  useEffect(() => {
    if (expanded) summary.current?.focus();
  }, [expanded]);

  useEffect(() => {
    if (needsSignIn && !busy && focusSignIn.current) {
      signInButton.current?.focus();
      focusSignIn.current = false;
    }
  }, [busy, needsSignIn]);

  const reloadSettingsWithoutCsrf = (): boolean => {
    if (hasCsrfToken()) return false;
    invalidateTrackerSession();
    window.location.replace(ACCOUNT_DELETION_RETURN_PATH);
    return true;
  };

  const signInAgain = async (): Promise<void> => {
    if (reloadSettingsWithoutCsrf()) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetchWithCsrf(`/api/auth/logout?${ACCOUNT_DELETION_QUERY_PARAM}=1`, {
        method: "POST",
        redirect: "error",
      });
      if (response.status === 403 && reloadSettingsWithoutCsrf()) return;
      if (response.status === 410) {
        showReceipt();
        return;
      }
      if (!response.ok) throw new Error("Account deletion reauthentication could not sign out");
      const redirectTo = await readBrowserLogoutRedirect(response, ACCOUNT_DELETION_RETURN_PATH);
      invalidateTrackerSession();
      window.location.replace(redirectTo);
    } catch {
      setError("accountDeletion.requestFailed");
      setBusy(false);
    }
  };

  const confirmed = confirmEmail.trim().toLowerCase() === email.toLowerCase();

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy || !confirmed || needsSignIn || reloadSettingsWithoutCsrf()) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetchWithCsrf(ACCOUNT_DELETION_PATH, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmEmail, confirmSubject: subject }),
      });
      if (response.status === 403 && reloadSettingsWithoutCsrf()) return;
      if (response.status === 202 || response.status === 410) {
        showReceipt();
        return;
      }
      if (response.status === 428 || response.status === 401) {
        focusSignIn.current = true;
        setNeedsSignIn(true);
        setConfirmEmail("");
      } else {
        setError(response.status === 422 ? "accountDeletion.workspaceReview" : "accountDeletion.requestFailed");
      }
    } catch {
      setError("accountDeletion.requestFailed");
    }
    setBusy(false);
  };

  return (
    <details id="delete-account" open={expanded}>
      <summary ref={summary} className={settingsStyles.accountDeletionSummary}>{t("accountDeletion.title")}</summary>
      <form className={settingsStyles.form} onSubmit={submit} data-testid="account-deletion-form">
        <p className={settingsStyles.accessText}>{t("accountDeletion.consequences")}</p>
        <p className={settingsStyles.accessText}>{t("accountDeletion.sharedAndBackups")}</p>
        {needsSignIn ? (
          <div className={settingsStyles.row}>
            <p className={settingsStyles.accessText}>{t("accountDeletion.reauthHint")}</p>
            <button ref={signInButton} type="button" className={settingsStyles.save} disabled={busy} onClick={signInAgain}>
              {t("accountDeletion.signInAgain")}
            </button>
          </div>
        ) : (
          <div className={settingsStyles.row}>
            <label className={settingsStyles.label} htmlFor="account-delete-confirm-email">
              {t("accountDeletion.confirmEmail")} <bdi className={settingsStyles.accountDeletionEmail}>{email}</bdi>
            </label>
            <input
              id="account-delete-confirm-email"
              className={settingsStyles.input}
              type="email"
              dir="ltr"
              autoComplete="off"
              required
              disabled={busy}
              value={confirmEmail}
              onChange={(event) => setConfirmEmail(event.target.value)}
            />
            <button type="submit" className={cn(settingsStyles.save, settingsStyles.saveDanger)} disabled={!confirmed || busy}>
              {t(busy ? "accountDeletion.requesting" : "accountDeletion.title")}
            </button>
          </div>
        )}
        {error !== null && <p className={settingsStyles.error} role="alert">{t(error)}</p>}
      </form>
    </details>
  );
}

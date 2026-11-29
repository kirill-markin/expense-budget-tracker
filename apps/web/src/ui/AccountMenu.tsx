"use client";

import { type FormEvent, type ReactElement, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BROWSER_LOGOUT_RETURN_PATH } from "@expense-budget-tracker/agent-shared";

import { fetchWithCsrf } from "@/lib/csrf";
import { readBrowserLogoutRedirect } from "@/lib/browserLogout";
import { cn } from "@/lib/cn";
import { resolveBrowserTimezone } from "@/lib/timezone";
import { invalidateTrackerSession } from "@/lib/trackerHistory";
import { clearChatDrafts } from "@/ui/chat/shell/layout/chatDraftStorage";
import { clearChatSelectionState } from "@/ui/chat/workspace/chatSelectionStorage";

import styles from "./AccountMenu.module.css";

type WorkspaceSummary = Readonly<{
  workspaceId: string;
  name: string;
}>;

type Props = Readonly<{
  authEnabled: boolean;
  accountEmail: string;
  workspaces: ReadonlyArray<WorkspaceSummary>;
  currentWorkspaceId: string;
}>;

export const AccountMenu = (props: Props): ReactElement | null => {
  const { authEnabled, accountEmail, workspaces, currentWorkspaceId } = props;
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState<boolean>(false);
  const [isCreating, setIsCreating] = useState<boolean>(false);
  const [newName, setNewName] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [submitting, setSubmitting] = useState<boolean>(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const toggle = useCallback((): void => {
    setIsOpen((prev) => !prev);
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const handleMouseDown = (e: MouseEvent): void => {
      const target = e.target as Node;
      if (
        menuRef.current !== null && !menuRef.current.contains(target) &&
        buttonRef.current !== null && !buttonRef.current.contains(target)
      ) {
        setIsOpen(false);
        setIsCreating(false);
        setNewName("");
        setError("");
      }
    };
    document.addEventListener("mousedown", handleMouseDown);
    return () => document.removeEventListener("mousedown", handleMouseDown);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        setIsOpen(false);
        setIsCreating(false);
        setNewName("");
        setError("");
        buttonRef.current?.focus();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [isOpen]);

  useEffect(() => {
    if (isCreating && inputRef.current !== null) {
      inputRef.current.focus();
    }
  }, [isCreating]);

  useEffect(() => {
    if (!authEnabled || currentWorkspaceId === "") return;
    const match = document.cookie.match(/(?:^|;\s*)workspace=([^;]*)/);
    const cookieValue = match ? decodeURIComponent(match[1]) : "";
    if (cookieValue !== "" && cookieValue !== currentWorkspaceId) {
      document.cookie = `workspace=${currentWorkspaceId};path=/;max-age=31536000;samesite=lax;secure`;
    }
  }, [authEnabled, currentWorkspaceId]);

  const handleSwitch = useCallback((workspaceId: string): void => {
    document.cookie = `workspace=${workspaceId};path=/;max-age=31536000;samesite=lax;secure`;
    window.location.reload();
  }, []);

  const handleLogout = useCallback(async (): Promise<void> => {
    setSubmitting(true);
    setError("");
    try {
      clearChatDrafts(window.sessionStorage);
      clearChatSelectionState(window.sessionStorage);
      const response = await fetchWithCsrf("/api/auth/logout", { method: "POST", redirect: "error" });
      if (!response.ok) throw new Error(`Sign-out failed (HTTP ${response.status})`);
      const redirectTo = await readBrowserLogoutRedirect(response, BROWSER_LOGOUT_RETURN_PATH);
      invalidateTrackerSession();
      window.location.replace(redirectTo);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  }, []);

  const handleCreate = useCallback(async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (trimmed.length === 0) return;

    setSubmitting(true);
    setError("");

    try {
      const timezone = resolveBrowserTimezone();
      const response = await fetchWithCsrf("/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: trimmed, timezone }),
      });

      if (!response.ok) {
        const text = await response.text();
        setError(text);
        return;
      }

      const data = await response.json() as { workspaceId: string };
      document.cookie = `workspace=${data.workspaceId};path=/;max-age=31536000;samesite=lax;secure`;
      window.location.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }, [newName]);

  if (!authEnabled) return null;

  return (
    <div className={styles.wrap}>
      <button
        ref={buttonRef}
        className={styles.button}
        type="button"
        data-testid="account-menu-toggle"
        onClick={toggle}
        aria-label={t("account.menu")}
        aria-expanded={isOpen}
        aria-haspopup="true"
      >
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="8" r="4" /><path d="M20 21a8 8 0 0 0-16 0" /></svg>
      </button>
      {isOpen && (
        <div ref={menuRef} className={styles.dropdown}>
          {accountEmail !== "" && <div className={styles.accountEmail}>{accountEmail}</div>}
          {workspaces.length > 0 && (
            <>
              <div className={styles.sectionLabel}>{t("account.workspaces")}</div>
              {workspaces.map((ws) => (
                <button
                  key={ws.workspaceId}
                  className={cn(styles.item, ws.workspaceId === currentWorkspaceId ? styles.itemActive : "")}
                  type="button"
                  data-testid={`account-workspace-${ws.workspaceId}`}
                  onClick={() => handleSwitch(ws.workspaceId)}
                >
                  {ws.name}
                </button>
              ))}
            </>
          )}
          {!isCreating && (
            <button
              className={cn(styles.item, styles.itemCreate)}
              type="button"
              onClick={() => setIsCreating(true)}
            >
              {t("account.newWorkspace")}
            </button>
          )}
          {isCreating && (
            <form className={styles.createForm} onSubmit={handleCreate}>
              <input
                ref={inputRef}
                className={styles.createInput}
                type="text"
                placeholder={t("account.workspaceName")}
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                disabled={submitting}
              />
            </form>
          )}
          {error !== "" && <div className={styles.error} role="alert">{error}</div>}
          <div className={styles.separator} />
          <button
            className={styles.item}
            type="button"
            onClick={handleLogout}
            disabled={submitting}
          >
            {t("account.logout")}
          </button>
        </div>
      )}
    </div>
  );
};

import { isSentryUserId } from "@expense-budget-tracker/sentry-policy";
import { headers } from "next/headers";
import { redirect, unstable_rethrow } from "next/navigation";

import { readChatCookies } from "@/lib/chatCookies";
import { CSRF_COOKIE_NAME } from "@/lib/csrf";
import { isDemoMode } from "@/lib/demoMode";
import { DEFAULT_USER_SETTINGS, LOCALE_REGISTRY, type SupportedLocale } from "@/lib/locale";
import { getLowercaseCookie } from "@/lib/lowercaseCookie";
import { getInitialLocale, getLocaleCookie, readAppLocaleCookie } from "@/lib/localeCookie";
import { SYSTEM_THEME_INIT_SCRIPT, type ThemePreference } from "@/lib/theme";
import { getThemeCookie } from "@/lib/themeCookie";
import { TRACKER_HISTORY_SCRIPT } from "@/lib/trackerHistory";
import { I18nProvider } from "@/i18n/I18nProvider";
import { getMessages, t } from "@/i18n/serverT";
import { BROWSER_SIGN_IN_MARKER_HEADER } from "@/server/cookies";
import { buildRequestIdentity } from "@/server/db/requestIdentity";
import type { FilteredModeSettings } from "@/server/filteredModeSettings";
import { logWorkspaceLoadFailure, logWorkspacePreferencesWarning } from "@/server/logger";
import { listWorkspaces, type WorkspaceSummary } from "@/server/workspaces";
import { getReportCurrency } from "@/server/reportCurrency";
import { getUserSettings } from "@/server/userSettings";
import {
  extractUserEmailFromHeaders,
  extractUserIdFromHeaders,
  extractWorkspaceIdFromHeaders,
} from "@/server/userId";
import { resolveWorkspaceForCurrentRequestIdentity } from "@/server/workspaceBootstrap";
import { AccountMenu } from "@/ui/AccountMenu";
import { ChatLayoutProvider, ChatLayoutShell } from "@/ui/chat";
import type { ChatDraftScope } from "@/ui/chat/shell/layout/chatDraftStorage";
import { CurrencySelector } from "@/ui/CurrencySelector";
import { FilteredBanner } from "@/ui/FilteredBanner";
import { FilteredModeProvider } from "@/ui/FilteredModeProvider";
import { FormatProvider } from "@/ui/FormatProvider";
import { LowercaseProvider } from "@/ui/LowercaseProvider";
import { ModeToggle } from "@/ui/ModeToggle";
import { Navigation } from "@/ui/Navigation";
import { TableEditorActivationProvider } from "@/ui/tables/shared/TableEditorActivationProvider";
import { ThemeProvider } from "@/ui/ThemeProvider";

import { loadTrackerFilteredModeSettings, unavailableFilteredModeSettings } from "./trackerFilteredModeSettings";
import { WorkspaceLoadError } from "./WorkspaceLoadError";
import "../globals.css";

export { metadata, viewport } from "../documentMetadata";

// The address is only an account hint inside the opened account menu, so a
// request that reached the layout without the mirrored header still renders.
const readAccountEmail = (headersList: Headers): string => {
  try {
    return extractUserEmailFromHeaders(headersList);
  } catch (err) {
    unstable_rethrow(err);
    return "";
  }
};

export default async function RootLayout(props: Readonly<{ children: React.ReactNode }>) {
  const { children } = props;
  const headersList = await headers();
  const nonce = headersList.get("x-nonce") ?? undefined;
  const requestPath = headersList.get("x-request-path") ?? "";
  const demo = await isDemoMode();
  const { chatOpen, chatWidth } = await readChatCookies();
  const currentUserId = extractUserIdFromHeaders(headersList);

  // Every authenticated mode carries a real per-user identity, so the active
  // workspace must be resolved against it. AUTH_MODE=none has a single fixed one.
  const authMode = process.env.AUTH_MODE;
  const authEnabled = authMode !== "none";
  const sentryUserId = process.env.NEXT_PUBLIC_SENTRY_DSN
    && (authMode === "cognito" || authMode === "proxy_jwt") && isSentryUserId(currentUserId)
    ? currentUserId
    : undefined;
  // Demo mode serves shared sample data and AUTH_MODE=none has no real account,
  // so neither names an address worth showing.
  const accountEmail = authEnabled && !demo ? readAccountEmail(headersList) : "";
  let reportingCurrency = "USD";
  let workspaces: ReadonlyArray<WorkspaceSummary> = [];
  const currentWorkspaceId = demo ? "" : extractWorkspaceIdFromHeaders(headersList);
  let filteredModeSettings: FilteredModeSettings | null = demo ? unavailableFilteredModeSettings : null;
  let locale: SupportedLocale = "en";
  let numberFormat = DEFAULT_USER_SETTINGS.numberFormat;
  let dateFormat = DEFAULT_USER_SETTINGS.dateFormat;
  let autoFilterDelayMinutes = DEFAULT_USER_SETTINGS.autoFilterDelayMinutes;
  let lowercase = DEFAULT_USER_SETTINGS.lowercase;
  let theme: ThemePreference = DEFAULT_USER_SETTINGS.theme;
  // The one-time localStorage adoption, and the cleanup of a stale legacy key,
  // may only run when the rendered preference came from `user_settings`. The
  // demo and DB-unavailable paths below read it from the cookie instead, where
  // no PUT can confirm that the account holds a preference.
  let themeFromAccount = false;

  if (!demo) {
    try {
      const workspaceId = currentWorkspaceId;
      const initialLocale = getInitialLocale(headersList, requestPath);
      const workspaceBootstrapPath = `/api/workspaces/bootstrap?returnTo=${encodeURIComponent(requestPath || "/")}`;
      if (authEnabled) {
        const resolvedWorkspace = await resolveWorkspaceForCurrentRequestIdentity(
          buildRequestIdentity(headersList),
          workspaceId,
          initialLocale,
        );
        if (resolvedWorkspace.workspaceId !== workspaceId) {
          redirect(workspaceBootstrapPath);
        }
      }
      filteredModeSettings = await loadTrackerFilteredModeSettings();
      if (filteredModeSettings !== null) {
        reportingCurrency = await getReportCurrency(currentUserId, workspaceId);
        if (authEnabled) {
          workspaces = await listWorkspaces(currentUserId, workspaceId);
        }
        const userSettings = await getUserSettings(currentUserId, workspaceId, initialLocale);
        locale = userSettings.locale;
        if (authEnabled && readAppLocaleCookie(headersList) !== locale) {
          redirect(workspaceBootstrapPath);
        }
        numberFormat = userSettings.numberFormat;
        dateFormat = userSettings.dateFormat;
        autoFilterDelayMinutes = userSettings.autoFilterDelayMinutes;
        theme = userSettings.theme;
        lowercase = userSettings.lowercase;
        themeFromAccount = true;
      }
    } catch (err) {
      unstable_rethrow(err);
      const logFailure = filteredModeSettings === null ? logWorkspaceLoadFailure : logWorkspacePreferencesWarning;
      logFailure({
        workspaceId: currentWorkspaceId,
        message: err instanceof Error ? err.message : String(err),
        error: err instanceof Error ? err : null,
      });
    }
  }
  if (!themeFromAccount) {
    locale = await getLocaleCookie();
    theme = await getThemeCookie();
    lowercase = await getLowercaseCookie();
  }

  const chatDraftScope: ChatDraftScope = demo
    ? { mode: "demo", userId: currentUserId }
    : { mode: "workspace", userId: currentUserId, workspaceId: currentWorkspaceId };

  return (
    <html
      lang={LOCALE_REGISTRY[locale].tag}
      dir={LOCALE_REGISTRY[locale].direction}
      data-lowercase={String(lowercase)}
      data-sentry-user-id={sentryUserId}
      data-theme={theme === "system" ? undefined : theme}
      suppressHydrationWarning
    >
      <head>
        {authMode === "cognito" && (
          <script
            nonce={nonce}
            data-csrf-cookie={CSRF_COOKIE_NAME}
            data-sign-in-marker={headersList.get(BROWSER_SIGN_IN_MARKER_HEADER) ?? ""}
            dangerouslySetInnerHTML={{ __html: TRACKER_HISTORY_SCRIPT }}
          />
        )}
        {theme === "system" && (
          <script nonce={nonce} dangerouslySetInnerHTML={{ __html: SYSTEM_THEME_INIT_SCRIPT }} />
        )}
      </head>
      <body>
        <ThemeProvider initialPreference={theme} canPersist={true} canAdopt={themeFromAccount}>
          <LowercaseProvider initialLowercase={lowercase}>
            <I18nProvider locale={locale} messages={getMessages(locale)}>
              <FormatProvider numberFormat={numberFormat} dateFormat={dateFormat}>
                <TableEditorActivationProvider>
                  <FilteredModeProvider
                    isDemoMode={demo}
                    autoFilterDelayMinutes={autoFilterDelayMinutes}
                    filteredModeSettings={filteredModeSettings ?? unavailableFilteredModeSettings}
                  >
                    {filteredModeSettings === null ? <WorkspaceLoadError /> : (
                      <ChatLayoutProvider
                        initialChatOpen={chatOpen}
                        initialChatWidth={chatWidth}
                        draftScope={chatDraftScope}
                      >
                        <div className="header-sticky">
                          {demo && (
                            <div className="demo-banner">
                              {t(locale, "demo.banner")}<span className="demo-banner-detail"> {t(locale, "demo.bannerDetail")}</span>
                            </div>
                          )}
                          <FilteredBanner />
                          <header className="topbar">
                            <a href="https://nentaf.com/" className="topbar-brand" lang="en" dir="ltr">
                              <span className="brand-full">Nentaf: Expense budget tracker</span>
                              <span className="brand-short">Nentaf</span>
                            </a>
                            <div className="topbar-controls">
                              <ModeToggle isDemoMode={demo} />
                              <div className="topbar-actions topbar-end">
                                <CurrencySelector initialCurrency={reportingCurrency} titleText={t(locale, "currency.title")} />
                                <AccountMenu
                                  authEnabled={authEnabled}
                                  accountEmail={accountEmail}
                                  workspaces={workspaces}
                                  currentWorkspaceId={currentWorkspaceId}
                                />
                              </div>
                            </div>
                          </header>
                          <Navigation />
                        </div>
                        <ChatLayoutShell workspaceId={currentWorkspaceId}>
                          {children}
                        </ChatLayoutShell>
                      </ChatLayoutProvider>
                    )}
                  </FilteredModeProvider>
                </TableEditorActivationProvider>
              </FormatProvider>
            </I18nProvider>
          </LowercaseProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}

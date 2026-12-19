import { Suspense } from "react";
import { headers } from "next/headers";

import { cn } from "@/lib/cn";
import {
  ACCOUNT_DELETION_QUERY_PARAM,
  ACCOUNT_DELETION_READY_HEADER,
  AUTH_TIME_HEADER,
  hasRecentSignIn,
} from "@/lib/accountDeletion";
import { isDemoMode } from "@/lib/demoMode";
import { DEFAULT_USER_SETTINGS, type SupportedLocale } from "@/lib/locale";
import { getDemoLocalePreference, getLocaleCookie } from "@/lib/localeCookie";
import { listTimezoneOptions } from "@/lib/timezone";
import { t } from "@/i18n/serverT";
import { getFilteredModeCategories, getFilteredModeSettings } from "@/server/filteredModeSettings";
import { getAvailableCurrencies } from "@/server/getAvailableCurrencies";
import { getConfiguredAuthMode } from "@/server/authMode";
import { getReportCurrency } from "@/server/reportCurrency";
import { extractUserEmailFromHeaders, extractUserIdFromHeaders, extractWorkspaceIdFromHeaders } from "@/server/userId";
import { getUserSettings } from "@/server/userSettings";
import { queryAs } from "@/server/db";
import { listAgentConnections } from "@/server/agent/connections";
import { getSettingsAgentDiscoveryUrl } from "@/server/agent/discovery";
import { AgentConnectionsManager } from "@/ui/settings/AgentConnectionsManager";
import { AccountDeletion } from "@/ui/settings/AccountDeletion";
import { FilteredCategorySettings } from "@/ui/settings/FilteredCategorySettings";
import { PublicMonthlyShareSettings } from "@/ui/settings/PublicMonthlyShareSettings";
import { UserSettingsForm } from "@/ui/settings/UserSettingsForm";
import { WorkspaceSettings } from "@/ui/settings/WorkspaceSettings";
import { LoadingIndicator } from "@/ui/LoadingIndicator";
import settingsStyles from "@/ui/settings/SettingsForm.module.css";

import { loadTrackerFilteredModeSettings } from "../trackerFilteredModeSettings";
import { WorkspaceLoadError } from "../WorkspaceLoadError";

export const dynamic = "force-dynamic";

async function UserSettingsData({ effectiveLocale }: Readonly<{ effectiveLocale: SupportedLocale }>) {
  const demo = await isDemoMode();

  if (demo) {
    const localePreference = getDemoLocalePreference(await headers());
    return (
      <UserSettingsForm
        locale={localePreference}
        effectiveLocale={effectiveLocale}
        numberFormat={DEFAULT_USER_SETTINGS.numberFormat}
        dateFormat={DEFAULT_USER_SETTINGS.dateFormat}
        autoFilterDelayMinutes={DEFAULT_USER_SETTINGS.autoFilterDelayMinutes}
      />
    );
  }

  const headersList = await headers();
  const userId = extractUserIdFromHeaders(headersList);
  const workspaceId = extractWorkspaceIdFromHeaders(headersList);
  const initialLocale = await getLocaleCookie();
  const settings = await getUserSettings(userId, workspaceId, initialLocale);

  return (
    <UserSettingsForm
      locale={settings.locale}
      effectiveLocale={settings.locale}
      numberFormat={settings.numberFormat}
      dateFormat={settings.dateFormat}
      autoFilterDelayMinutes={settings.autoFilterDelayMinutes}
    />
  );
}

async function SettingsData() {
  const demo = await isDemoMode();

  if (demo) {
    return <WorkspaceSettings reportingCurrency="USD" availableCurrencies={["EUR", "GBP", "USD"]} firstDayOfWeek={1} timezone="UTC" timezoneOptions={listTimezoneOptions("UTC")} />;
  }

  const headersList = await headers();
  const userId = extractUserIdFromHeaders(headersList);
  const workspaceId = extractWorkspaceIdFromHeaders(headersList);

  const [reportingCurrency, availableCurrencies] = await Promise.all([
    getReportCurrency(userId, workspaceId),
    getAvailableCurrencies(),
  ]);

  const currencies = availableCurrencies.includes(reportingCurrency)
    ? availableCurrencies
    : [...availableCurrencies, reportingCurrency].toSorted();

  let firstDayOfWeek = 1;
  let timezone = "UTC";
  try {
    const result = await queryAs(
      userId, workspaceId,
      "SELECT first_day_of_week, timezone FROM workspace_settings WHERE workspace_id = $1",
      [workspaceId],
    );
    if (result.rows.length > 0) {
      const row = result.rows[0] as { first_day_of_week: number; timezone: string };
      firstDayOfWeek = row.first_day_of_week;
      timezone = row.timezone;
    }
  } catch {
    // use defaults
  }

  return <WorkspaceSettings reportingCurrency={reportingCurrency} availableCurrencies={currencies} firstDayOfWeek={firstDayOfWeek} timezone={timezone} timezoneOptions={listTimezoneOptions(timezone)} />;
}

async function FilteredCategoriesData() {
  const headersList = await headers();
  const userId = extractUserIdFromHeaders(headersList);
  const workspaceId = extractWorkspaceIdFromHeaders(headersList);

  const [filteredModeSettings, allCategories] = await Promise.all([
    getFilteredModeSettings(userId, workspaceId),
    getFilteredModeCategories(userId, workspaceId),
  ]);

  return <FilteredCategorySettings key={workspaceId} workspaceId={workspaceId} {...filteredModeSettings} allCategories={allCategories} />;
}

async function AgentConnectionsData() {
  const demo = await isDemoMode();
  const discoveryUrl = getSettingsAgentDiscoveryUrl();

  if (demo) {
    return <AgentConnectionsManager initialConnections={[]} canCreateApiKey={false} discoveryUrl={discoveryUrl} />;
  }

  const headersList = await headers();
  const userId = extractUserIdFromHeaders(headersList);
  const workspaceId = extractWorkspaceIdFromHeaders(headersList);
  const connections = await listAgentConnections(userId, workspaceId);

  return (
    <AgentConnectionsManager
      initialConnections={connections}
      canCreateApiKey={getConfiguredAuthMode(process.env) === "proxy_jwt"}
      discoveryUrl={discoveryUrl}
    />
  );
}

export default async function SettingsPage({
  searchParams,
}: Readonly<{ searchParams: Promise<{ [ACCOUNT_DELETION_QUERY_PARAM]?: string | string[] }> }>) {
  if (await loadTrackerFilteredModeSettings() === null) return <WorkspaceLoadError />;

  const headersList = await headers();
  const demo = await isDemoMode();
  const params = await searchParams;
  const accountDeletionSubject = !demo && headersList.get(ACCOUNT_DELETION_READY_HEADER) === "true"
    && headersList.get("x-user-email-verified") === "true" ? extractUserIdFromHeaders(headersList) : null;
  let locale = DEFAULT_USER_SETTINGS.locale;
  if (demo) {
    locale = await getLocaleCookie();
  } else {
    try {
      const userId = extractUserIdFromHeaders(headersList);
      const workspaceId = extractWorkspaceIdFromHeaders(headersList);
      const initialLocale = await getLocaleCookie();
      const settings = await getUserSettings(userId, workspaceId, initialLocale);
      locale = settings.locale;
    } catch {
      locale = await getLocaleCookie();
    }
  }

  return (
    <main className={cn("container", settingsStyles.page)}>
      <section className="panel">
        <h1 className="title">{t(locale, "settings.userSettings")}</h1>
        <Suspense fallback={<LoadingIndicator />}>
          <UserSettingsData effectiveLocale={locale} />
        </Suspense>
      </section>

      <section className="panel">
        <h1 className="title">{t(locale, "settings.workspaceSettings")}</h1>
        <Suspense fallback={<LoadingIndicator />}>
          <SettingsData />
        </Suspense>
      </section>

      {!demo && (
        <section className="panel" data-testid="filtered-mode-settings">
          <h1 className="title">{t(locale, "settings.filteredMode")}</h1>
          <Suspense fallback={<LoadingIndicator />}>
            <FilteredCategoriesData />
          </Suspense>
        </section>
      )}

      <section className={cn("panel", settingsStyles.dangerPanel)}>
        <p className={settingsStyles.dangerKicker}>{t(locale, "publicShare.dangerZone")}</p>
        <h1 className={cn("title", settingsStyles.dangerTitle)}>{t(locale, "publicShare.title")}</h1>
        <PublicMonthlyShareSettings demoMode={demo} />
      </section>

      <section className="panel">
        <h1 className="title">{t(locale, "settings.agentProgramAccess")}</h1>
        <Suspense fallback={<LoadingIndicator />}>
          <AgentConnectionsData />
        </Suspense>
      </section>

      {accountDeletionSubject !== null && (
        <section className={cn("panel", settingsStyles.dangerPanel)}>
          <AccountDeletion
            key={accountDeletionSubject}
            subject={accountDeletionSubject}
            email={extractUserEmailFromHeaders(headersList)}
            recentlySignedIn={hasRecentSignIn(headersList.get(AUTH_TIME_HEADER), Date.now())}
            expanded={params[ACCOUNT_DELETION_QUERY_PARAM] === "1"}
          />
        </section>
      )}
    </main>
  );
}

import { Suspense } from "react";
import { cookies, headers } from "next/headers";

import { DEMO_BUDGET_ADJUSTMENTS_COOKIE } from "@/lib/demoCookies";
import { offsetMonth, getCurrentMonth } from "@/lib/monthUtils";
import { isDemoMode } from "@/lib/demoMode";
import { DEFAULT_USER_SETTINGS } from "@/lib/locale";
import { getLocaleCookie } from "@/lib/localeCookie";
import { t } from "@/i18n/serverT";
import { getBudgetGrid } from "@/server/budget/getBudgetGrid";
import { getReportCurrency } from "@/server/reportCurrency";
import { extractUserIdFromHeaders, extractWorkspaceIdFromHeaders } from "@/server/userId";
import { getUserSettings } from "@/server/userSettings";
import { getDemoBudgetAdjustmentsForSession, parseDemoBudgetAdjustmentSessionCookie } from "@/server/demo/budgetAdjustments";
import { getDemoBudgetGrid } from "@/server/demo/data";
import { BudgetStreamDashboard } from "@/ui/charts/BudgetStreamDashboard";
import { LoadingIndicator } from "@/ui/LoadingIndicator";

import { loadTrackerFilteredModeSettings } from "../trackerFilteredModeSettings";
import { WorkspaceLoadError } from "../WorkspaceLoadError";

export const dynamic = "force-dynamic";

const INITIAL_PAST_MONTHS = 12;

async function BudgetStreamData() {
  const demo = await isDemoMode();
  // A route refresh regenerates this token so dashboard widgets can refetch
  // live data in place while preserving the user's chosen month range.
  const refreshToken = crypto.randomUUID();
  const currentMonth = getCurrentMonth();
  const monthFrom = offsetMonth(currentMonth, -INITIAL_PAST_MONTHS);
  const monthTo = currentMonth;

  if (demo) {
    const cookieStore = await cookies();
    const adjustments = getDemoBudgetAdjustmentsForSession(
      parseDemoBudgetAdjustmentSessionCookie(
        cookieStore.get(DEMO_BUDGET_ADJUSTMENTS_COOKIE)?.value ?? null,
      ),
    );
    const { rows } = getDemoBudgetGrid(
      monthFrom,
      monthTo,
      currentMonth,
      currentMonth,
      adjustments,
    );
    return (
      <BudgetStreamDashboard
        initialRows={rows}
        initialMonthFrom={monthFrom}
        initialMonthTo={monthTo}
        reportingCurrency="USD"
        refreshToken={refreshToken}
      />
    );
  }

  const headersList = await headers();
  const userId = extractUserIdFromHeaders(headersList);
  const workspaceId = extractWorkspaceIdFromHeaders(headersList);

  const [{ rows }, reportingCurrency] = await Promise.all([
    getBudgetGrid(userId, workspaceId, monthFrom, monthTo, currentMonth, currentMonth),
    getReportCurrency(userId, workspaceId),
  ]);

  return (
    <BudgetStreamDashboard
      initialRows={rows}
      initialMonthFrom={monthFrom}
      initialMonthTo={monthTo}
      reportingCurrency={reportingCurrency}
      refreshToken={refreshToken}
    />
  );
}

export default async function DashboardPage() {
  if (await loadTrackerFilteredModeSettings() === null) return <WorkspaceLoadError />;

  const demo = await isDemoMode();
  let locale = DEFAULT_USER_SETTINGS.locale;
  if (demo) {
    locale = await getLocaleCookie();
  } else {
    try {
      const headersList = await headers();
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
    <main className="container">
      <section className="panel">
        <h1 className="title page-title">{t(locale, "nav.dashboards")}</h1>

        <Suspense fallback={<LoadingIndicator />}>
          <BudgetStreamData />
        </Suspense>
      </section>
    </main>
  );
}

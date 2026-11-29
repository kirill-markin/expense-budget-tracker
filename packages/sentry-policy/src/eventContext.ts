const TRACKER_PAGES = ["/", "/balances", "/budget", "/chat", "/dashboards", "/settings", "/transactions"] as const;
const PUBLIC_PAGES = ["/account-deleted", "/share/monthly/[token]"] as const;
const SYSTEM_PAGES = ["/_not-found"] as const;
const APP_ROUTES = [
  "/.well-known/agent.json",
  "/api/account-metadata",
  "/api/account-metadata/account-group",
  "/api/account-suggestions",
  "/api/account/delete",
  "/api/agent",
  "/api/agent-connections",
  "/api/agent-connections/[connectionId]/revoke",
  "/api/agent-connections/types/[connectionType]/[connectionId]/revoke",
  "/api/auth/logout",
  "/api/auth/refresh",
  "/api/balances-summary",
  "/api/budget-adjustments",
  "/api/budget-adjustments/[adjustmentId]",
  "/api/budget-grid",
  "/api/budget-plan",
  "/api/budget-plan-fill",
  "/api/categories",
  "/api/chat",
  "/api/chat/files",
  "/api/chat/new",
  "/api/chat/sandbox/sql",
  "/api/chat/session",
  "/api/chat/sessions",
  "/api/chat/stop",
  "/api/chat/transcriptions",
  "/api/community/monthly-category-share",
  "/api/community/monthly-category-share/disable",
  "/api/community/monthly-category-share/enable",
  "/api/community/monthly-category-share/indexing",
  "/api/community/monthly-category-share/items",
  "/api/community/monthly-category-share/rotate-token",
  "/api/fx-breakdown",
  "/api/health",
  "/api/live",
  "/api/share/monthly/[token]",
  "/api/transactions",
  "/api/transactions/create",
  "/api/transactions/delete",
  "/api/transactions/update",
  "/api/user-settings",
  "/api/workspace-settings",
  "/api/workspaces",
  "/api/workspaces/[workspaceId]/delete",
  "/api/workspaces/bootstrap",
] as const;

type SentryPageRoute = typeof TRACKER_PAGES[number] | typeof PUBLIC_PAGES[number] | typeof SYSTEM_PAGES[number];
type SentryRouteTemplate = SentryPageRoute | typeof APP_ROUTES[number];

const PAGE_ROUTES: ReadonlyMap<string, SentryPageRoute> = new Map(
  [...TRACKER_PAGES, ...PUBLIC_PAGES, ...SYSTEM_PAGES].map((route) => [route, route]),
);
// Next's request hook can report an App Router entry name instead of the URL template.
const ROUTE_TEMPLATES: ReadonlyMap<string, SentryRouteTemplate> = new Map<string, SentryRouteTemplate>([
  ...PAGE_ROUTES,
  ...TRACKER_PAGES.map((route): [string, SentryPageRoute] => [`/(tracker)${route === "/" ? "" : route}/page`, route]),
  ...PUBLIC_PAGES.map((route): [string, SentryPageRoute] => [`/(public)${route}/page`, route]),
  ...SYSTEM_PAGES.map((route): [string, SentryPageRoute] => [`${route}/page`, route]),
  ...APP_ROUTES.flatMap((route): [string, SentryRouteTemplate][] => [[route, route], [`${route}/route`, route]]),
]);

const HTTP_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export function isSentryUserId(value: string | number | undefined): value is string {
  return typeof value === "string" && USER_ID.test(value);
}

export function getSentryPageRoute(path: string): SentryPageRoute | undefined {
  return PAGE_ROUTES.get(path);
}

export function getSentryRouteTemplate(path: string): SentryRouteTemplate | undefined {
  return ROUTE_TEMPLATES.get(path);
}

export function isSentryHttpMethod(method: string): boolean {
  return HTTP_METHODS.has(method);
}

export function sanitizeSentryTransaction(transaction: string | undefined): string | undefined {
  if (typeof transaction !== "string") return undefined;
  const separator = transaction.indexOf(" ");
  if (separator === -1) return getSentryRouteTemplate(transaction);
  const method = transaction.slice(0, separator);
  if (!isSentryHttpMethod(method)) return undefined;
  const route = getSentryRouteTemplate(transaction.slice(separator + 1));
  return route === undefined ? undefined : `${method} ${route}`;
}

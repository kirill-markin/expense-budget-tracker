import type { AllowedRelationName } from "./sql-policy.js";

/**
 * Shared machine-readable contract for agent-facing auth and setup flows.
 */
export const AGENT_API_KEY_ENV_VAR_NAME = "EXPENSE_BUDGET_TRACKER_API_KEY";
// Interpolated into the API Gateway credential-refusal templates, which
// Velocity renders: keep this value and every instruction built from it free
// of `$`, `#` and backslash. Callers that need a shell-style example build it
// at the call site, the way discovery.ts does.
export const API_KEY_AUTHORIZATION_SCHEME = "Authorization: ApiKey <key>";
/**
 * Remediation every API-key surface returns when the stored account is
 * disabled or no longer provisioned. Creating another key cannot lift this
 * refusal, so the instruction must never point an agent back at key setup.
 */
export const ACCOUNT_DISABLED_INSTRUCTIONS = "Ask the operator of this deployment to re-enable the account. A valid API key cannot restore access on its own.";
/**
 * Refusal message paired with ACCOUNT_DISABLED_INSTRUCTIONS. Both API-key
 * surfaces are contractually required to answer the same way, so the message
 * lives here instead of being duplicated in each of them.
 */
export const ACCOUNT_DISABLED_MESSAGE = "This account is disabled or no longer provisioned";
/**
 * Refusal for a request that carries no Authorization header. The SQL Lambda
 * and the API Gateway template that answers before the Lambda ever runs must
 * return the same text, so it lives here instead of in each of them. The
 * gateway renders that template as Velocity and silently strips an undefined
 * reference, so the instruction must name the environment variable bare and
 * carry no `$` sigil. The onboarding pointer stays relative because both
 * surfaces serve it under /v1/ on the host the caller just reached.
 */
export const MISSING_API_KEY_CODE = "missing_api_key";
export const MISSING_API_KEY_MESSAGE = "Missing ApiKey authorization";
export const MISSING_API_KEY_INSTRUCTIONS = `Send ${API_KEY_AUTHORIZATION_SCHEME}, where <key> is the API key stored in the ${AGENT_API_KEY_ENV_VAR_NAME} environment variable. With no key yet, GET /v1/ on this host returns the onboarding steps.`;
/**
 * The chat sandbox SQL bridge: the web route the sandbox posts statements to,
 * and the authorization scheme its signed capability is sent with. The ingress
 * WAF exempts large JSON bodies only for this exact path and scheme, so the
 * route and that rule must read the same values.
 */
export const CHAT_SANDBOX_SQL_ROUTE_PATH = "/api/chat/sandbox/sql";
export const CHAT_SANDBOX_SQL_AUTHORIZATION_SCHEME = "ChatSandbox ";
export const AGENT_OAUTH_SCOPES = ["expenses:read", "expenses:write"] as const;
export const SQL_API_DB_POOL_MAX_CONNECTIONS = 1;

export const parseDatabasePoolLimit = (rawValue: string | undefined): number | undefined => {
  if (rawValue === undefined) return undefined;
  const limit = Number(rawValue);
  if (!/^\d+$/.test(rawValue) || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("DB_POOL_MAX_CONNECTIONS must be a positive integer");
  }
  return limit;
};

// Keep raw OAuth query strings below the ALB 16 KiB request-line ceiling,
// including the authorization URL after it is nested inside /login.
export const MAX_OAUTH_AUTHORIZE_QUERY_BYTES = 4_000;
export const MAX_OAUTH_LOGIN_QUERY_BYTES = 12_000;

export const ACCOUNT_DELETION_QUERY_PARAM = "delete-account";
export const ACCOUNT_DELETION_RETURN_PATH = `/settings?${ACCOUNT_DELETION_QUERY_PARAM}=1`;

const SIGNED_OUT_QUERY_PARAM = "signed-out";
export const BROWSER_LOGOUT_RETURN_PATH = `/?${SIGNED_OUT_QUERY_PARAM}=1`;

export const requiresFreshBrowserLogin = (returnUrl: URL): boolean =>
  (returnUrl.pathname === "/" && returnUrl.searchParams.get(SIGNED_OUT_QUERY_PARAM) === "1")
  || (returnUrl.pathname === "/settings" && returnUrl.searchParams.get(ACCOUNT_DELETION_QUERY_PARAM) === "1");

export const getRawQueryByteLength = (url: string): number => {
  const queryStart = url.indexOf("?");
  if (queryStart < 0) return 0;
  const fragmentStart = url.indexOf("#", queryStart + 1);
  const rawQuery = fragmentStart < 0
    ? url.slice(queryStart + 1)
    : url.slice(queryStart + 1, fragmentStart);
  return new TextEncoder().encode(rawQuery).byteLength;
};

export const SEND_CODE_INPUT: Readonly<Record<string, string>> = {
  email: "string",
};

export const VERIFY_CODE_INPUT: Readonly<Record<string, string>> = {
  code: "string",
  otpSessionToken: "string",
  label: "string",
};

export const CREATE_WORKSPACE_INPUT: Readonly<Record<string, string>> = {
  name: "string",
};

export const RUN_SQL_WITH_WORKSPACE_INPUT: Readonly<Record<string, string>> = {
  sql: "string",
  "X-Workspace-Id": "optional string",
};

type AgentUrlTarget = Readonly<{
  url: string;
}> | Readonly<{
  baseUrl: string;
  path: string;
}>;

export type AgentAction = Readonly<{
  name: string;
  method: "GET" | "POST";
  description?: string;
  url?: string;
  urlTemplate?: string;
  input?: Readonly<Record<string, string>>;
  auth?: "ApiKey" | "none";
}>;

export type AgentEnvelope = Readonly<{
  ok: boolean;
  data: Readonly<Record<string, unknown>>;
  actions: ReadonlyArray<AgentAction>;
  instructions: string;
  error?: Readonly<{
    code: string;
    message: string;
  }>;
}>;

export type AgentSchemaColumnConstraint = Readonly<{
  column: string;
  allowedValues?: ReadonlyArray<string>;
  notes?: ReadonlyArray<string>;
}>;

export type AgentSchemaHints = Readonly<{
  summary: string;
  related: ReadonlyArray<AllowedRelationName>;
  optional: boolean;
  primaryKey?: ReadonlyArray<string>;
  notes: ReadonlyArray<string>;
  columnConstraints?: ReadonlyArray<AgentSchemaColumnConstraint>;
}>;

export const ACCOUNT_METADATA_LIQUIDITY_VALUES = ["high", "medium", "low"] as const;
export type AccountMetadataLiquidity = (typeof ACCOUNT_METADATA_LIQUIDITY_VALUES)[number];
export const ACCOUNT_METADATA_DEFAULT_LIQUIDITY: AccountMetadataLiquidity = "high";

export const ACCOUNT_METADATA_ACCOUNT_TYPE_VALUES = ["personal", "business"] as const;
export type AccountMetadataAccountType = (typeof ACCOUNT_METADATA_ACCOUNT_TYPE_VALUES)[number];
export const ACCOUNT_METADATA_DEFAULT_ACCOUNT_TYPE: AccountMetadataAccountType = "personal";

export const ACCOUNT_METADATA_GROUP_VALUES = ["regular", "investment"] as const;
export type AccountMetadataGroup = (typeof ACCOUNT_METADATA_GROUP_VALUES)[number];
export const ACCOUNT_METADATA_DEFAULT_GROUP: AccountMetadataGroup = "regular";

export const isAccountMetadataLiquidity = (value: string): value is AccountMetadataLiquidity =>
  (ACCOUNT_METADATA_LIQUIDITY_VALUES as ReadonlyArray<string>).includes(value);

export const isAccountMetadataAccountType = (value: string): value is AccountMetadataAccountType =>
  (ACCOUNT_METADATA_ACCOUNT_TYPE_VALUES as ReadonlyArray<string>).includes(value);

export const isAccountMetadataGroup = (value: string): value is AccountMetadataGroup =>
  (ACCOUNT_METADATA_GROUP_VALUES as ReadonlyArray<string>).includes(value);

const AGENT_SCHEMA_HINTS: Readonly<Record<AllowedRelationName, AgentSchemaHints>> = {
  ledger_entries: {
    summary: "One row per account movement, including income, spending, and transfers.",
    related: ["accounts", "workspace_settings", "account_metadata"],
    optional: false,
    primaryKey: ["entry_id"],
    notes: [
      "One row per account movement, where a negative amount is money out and a positive amount is money in.",
      "event_id groups related rows. A complete transfer has two rows sharing one event_id with opposite signs. A confirmed transfer may have one row while the other leg is unknown. Transfer rows have category NULL.",
      "category is free-form text shared with budget_lines; reuse an existing spelling from history exactly instead of inventing a variant.",
      "external_id carries the source identifier used for deduplication.",
      "workspace_id must be set explicitly on every INSERT; read it from workspace_settings.",
      "account_id follows {a|v|c|i}-{name}-{currency}, where a=regular, v=virtual, c=cash, i=investment, {name} and {currency} are lowercase, {name} using underscores between words and {currency} being the 3-letter ISO 4217 code, and the same {a|v|c|i}-{name} prefix means the same financial institution, for example a-rv_buss-usd for a Revolut Business USD account.",
    ],
    columnConstraints: [{
      column: "kind",
      allowedValues: ["income", "spend", "transfer"],
      notes: ["Only income, spend, or transfer are accepted."],
    }],
  },
  accounts: {
    summary: "Derived account list built from ledger entries.",
    related: ["ledger_entries", "account_metadata", "workspace_settings"],
    optional: false,
    notes: [
      "SELECT-only derived view. Do not INSERT, UPDATE, or DELETE.",
      "currency is the most frequent currency across the account's entries rather than a declared account currency, and inserted_at is the earliest insertion time of its entries.",
    ],
  },
  budget_lines: {
    summary: "Monthly Base budget rows, one row per budget month, direction, and category.",
    related: ["budget_adjustments", "workspace_settings"],
    optional: false,
    notes: [
      "Exactly one row per budget_month, direction, and category: UPDATE that row to change a plan, INSERT to create the first one, and DELETE it to remove the plan, because planned_value can never be zero. That key, together with workspace_id, is enforced by the unique index budget_lines_cell_idx over workspace_id, budget_month, direction, and category, so an INSERT into a cell that already has a row, or an UPDATE that moves a row onto another cell that already has one, fails with a unique violation.",
      "budget_lines carries only the Base plan. The budget the app displays adds the matching budget_adjustments rows, so a planned_value read or written here can differ from the value the user sees.",
    ],
    columnConstraints: [
      {
        column: "direction",
        allowedValues: ["income", "spend"],
        notes: ["The budget model uses only income and spend. A CHECK constraint rejects writing any other value."],
      },
    ],
  },
  budget_adjustments: {
    summary: "Monthly budget adjustments the app adds on top of the Base plan in budget_lines.",
    related: ["budget_lines", "workspace_settings"],
    optional: false,
    primaryKey: ["adjustment_id"],
    notes: [
      "Edited through the app and, under existing write-approval rules, with INSERT, UPDATE, and DELETE here; workspace_id must be set explicitly on every INSERT, read it from workspace_settings.",
      "INSERT may name only workspace_id, budget_month, direction, category, amount, and note, and UPDATE only budget_month, direction, category, amount, and note; adjustment_id, created_at, and updated_at are generated and workspace_id never changes, so naming one of them fails with a permission error that names the table instead of the offending column.",
      "budget_month is the first day of the month, for example 2026-03-01; amount is a whole number between -9007199254740991 and 9007199254740991; category is 1 to 200 characters; note is at most 2000 characters. CHECK constraints reject any other value.",
      "One row per adjustment; several rows can share one budget_month, direction, and category.",
      "The plan the app displays for a budget_month, direction, and category is the budget_lines planned_value plus SUM(amount) of the matching rows here, counting a missing side as 0 and converting no currency.",
      "origin is an internal column these tools can neither read nor write, so SELECT * and any reference to origin fail with a permission error; list the columns explicitly and let an inserted row take its default origin.",
    ],
    columnConstraints: [{
      column: "direction",
      allowedValues: ["income", "spend"],
      notes: ["The budget model uses only income and spend. A CHECK constraint rejects writing any other value."],
    }],
  },
  account_metadata: {
    summary: "Per-account metadata such as liquidity, personal/business classification, and regular/investment grouping.",
    related: ["accounts", "ledger_entries", "workspace_settings"],
    optional: true,
    primaryKey: ["workspace_id", "account_id"],
    notes: [
      "Optional sidecar table for per-account metadata.",
      "Missing row is allowed. Balances treat missing liquidity as 'high', missing account_type as 'personal', and missing account_group as 'regular'. Budget queries treat missing liquidity as 'high' and missing account_type as 'personal'.",
      "Read before write. Only insert or update this table when the user explicitly wants to set or override account liquidity, account type, or account group.",
      "Restricted agent SQL does not support ON CONFLICT for this table. Read first, then use an explicit INSERT when the row is missing or an explicit UPDATE when the row already exists.",
    ],
    columnConstraints: [
      {
        column: "liquidity",
        allowedValues: ACCOUNT_METADATA_LIQUIDITY_VALUES,
        notes: ["Only high, medium, or low are accepted."],
      },
      {
        column: "account_type",
        allowedValues: ACCOUNT_METADATA_ACCOUNT_TYPE_VALUES,
        notes: ["Only personal or business are accepted."],
      },
      {
        column: "account_group",
        allowedValues: ACCOUNT_METADATA_GROUP_VALUES,
        notes: ["Only regular or investment are accepted."],
      },
    ],
  },
  workspace_settings: {
    summary: "Per-workspace reporting configuration such as reporting currency.",
    related: ["ledger_entries", "budget_lines", "accounts"],
    optional: false,
    primaryKey: ["workspace_id"],
    notes: [
      "One row per workspace. Update the existing row instead of inserting duplicates.",
      "The browser offers Filtered mode when filtered_mode_enabled is true and filtered_categories contains at least one non-blank category name. Disabling the mode keeps the saved selection.",
    ],
    columnConstraints: [{
      column: "first_day_of_week",
      notes: ["Allowed values are integers 1 through 7."],
    }],
  },
  fx_rates_raw: {
    summary: "Canonical raw FX source rates against the internal USD pivot currency.",
    related: ["fx_rates_daily", "workspace_settings", "ledger_entries"],
    optional: false,
    notes: [
      "SELECT-only global relation maintained by the FX worker. Do not INSERT, UPDATE, or DELETE.",
    ],
  },
  fx_rates_daily: {
    summary: "Query-ready daily all-pairs FX rates used by dashboards and reporting-currency conversion.",
    related: ["fx_rates_raw", "workspace_settings", "ledger_entries"],
    optional: false,
    notes: [
      "SELECT-only global relation maintained by the FX worker. Do not INSERT, UPDATE, or DELETE.",
    ],
  },
};

const trimTrailingSlash = (value: string): string =>
  value.endsWith("/") ? value.slice(0, -1) : value;

const resolveActionUrl = (target: AgentUrlTarget): string =>
  "url" in target ? target.url : `${trimTrailingSlash(target.baseUrl)}${target.path}`;

export const getAgentSchemaHints = (
  relationName: AllowedRelationName,
): AgentSchemaHints | undefined => AGENT_SCHEMA_HINTS[relationName];

export const buildSuccessEnvelope = (
  data: Readonly<Record<string, unknown>>,
  actions: ReadonlyArray<AgentAction>,
  instructions: string,
): AgentEnvelope => ({
  ok: true,
  data,
  actions,
  instructions,
});

export const buildErrorEnvelope = (
  data: Readonly<Record<string, unknown>>,
  actions: ReadonlyArray<AgentAction>,
  instructions: string,
  code: string,
  message: string,
): AgentEnvelope => ({
  ok: false,
  data,
  actions,
  instructions,
  error: { code, message },
});

export const buildSendCodeAction = (target: AgentUrlTarget): AgentAction => ({
  name: "send_code",
  method: "POST",
  description: "Start email OTP. After this succeeds, tell the user to check spam or junk if the email is not visible, then ask for the 8-digit code and call verify_code. Do not suggest immediately requesting another code.",
  url: resolveActionUrl(target),
  input: SEND_CODE_INPUT,
  auth: "none",
});

export const buildVerifyCodeAction = (target: AgentUrlTarget): AgentAction => ({
  name: "verify_code",
  method: "POST",
  url: resolveActionUrl(target),
  input: VERIFY_CODE_INPUT,
  auth: "none",
});

export const buildLoadAccountAction = (target: AgentUrlTarget): AgentAction => ({
  name: "load_account",
  method: "GET",
  url: resolveActionUrl(target),
  auth: "ApiKey",
});

export const buildListWorkspacesAction = (target: AgentUrlTarget): AgentAction => ({
  name: "list_workspaces",
  method: "GET",
  url: resolveActionUrl(target),
  auth: "ApiKey",
});

export const buildCreateWorkspaceAction = (target: AgentUrlTarget): AgentAction => ({
  name: "create_workspace",
  method: "POST",
  url: resolveActionUrl(target),
  input: CREATE_WORKSPACE_INPUT,
  auth: "ApiKey",
});

export const buildSelectWorkspaceAction = (target: AgentUrlTarget): AgentAction => ({
  name: "select_workspace",
  method: "POST",
  urlTemplate: resolveActionUrl(target),
  auth: "ApiKey",
});

export const buildSchemaAction = (target: AgentUrlTarget): AgentAction => ({
  name: "schema",
  method: "GET",
  description: "Inspect allowed relations, columns, and hints. Relation operations: ledger_entries, budget_lines, budget_adjustments, workspace_settings, and account_metadata support SELECT and, under existing write-approval rules, INSERT, UPDATE, and DELETE; the derived accounts view and the global worker-owned fx_rates_raw and fx_rates_daily relations are SELECT-only.",
  url: resolveActionUrl(target),
  auth: "ApiKey",
});

export const buildRunSqlQueryAction = (target: AgentUrlTarget): AgentAction => ({
  name: "run_sql_query",
  method: "POST",
  description: "Run exactly one read-only SELECT or WITH...SELECT statement.",
  url: resolveActionUrl(target),
  input: RUN_SQL_WITH_WORKSPACE_INPUT,
  auth: "ApiKey",
});

export const buildRunSqlExecuteAction = (target: AgentUrlTarget): AgentAction => ({
  name: "run_sql_execute",
  method: "POST",
  description: "Run exactly one explicitly approved INSERT, UPDATE, or DELETE mutation.",
  url: resolveActionUrl(target),
  input: RUN_SQL_WITH_WORKSPACE_INPUT,
  auth: "ApiKey",
});

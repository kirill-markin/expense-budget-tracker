import type { AgentToolName } from "@expense-budget-tracker/agent-shared/agent-tools";
import type { SqlPolicyError } from "@expense-budget-tracker/agent-shared/sql-policy";
import { captureLoggedError, type LoggedIssue } from "@expense-budget-tracker/sentry-policy";
import type { AdminReaderEvent, AdminReaderRowCounts } from "./adminReader.js";
import { DatabaseSecretTimeoutError } from "./config.js";

export type SafeErrorType =
  | "error"
  | "type_error"
  | "range_error"
  | "non_error"
  | "database_secret_timeout"
  | "database_connection_timeout";

// pg and pg-pool raise these as plain Error instances, so the message is the
// only thing that identifies a connection timeout.
// pg-pool: a new client did not connect within connectionTimeoutMillis.
const PG_POOL_NEW_CLIENT_TIMEOUT_MESSAGE = "Connection terminated due to connection timeout";
// pg-pool: no pooled client became free within connectionTimeoutMillis.
const PG_POOL_ACQUIRE_TIMEOUT_MESSAGE = "timeout exceeded when trying to connect";
// pg client: its own connectionTimeoutMillis timer destroyed the socket.
const PG_CLIENT_CONNECT_TIMEOUT_MESSAGE = "timeout expired";

const PG_CONNECTION_TIMEOUT_MESSAGES: ReadonlySet<string> = new Set([
  PG_POOL_NEW_CLIENT_TIMEOUT_MESSAGE,
  PG_POOL_ACQUIRE_TIMEOUT_MESSAGE,
  PG_CLIENT_CONNECT_TIMEOUT_MESSAGE,
]);

export const getSafeErrorType = (error: unknown): SafeErrorType => {
  if (error instanceof DatabaseSecretTimeoutError) return "database_secret_timeout";
  if (error instanceof TypeError) return "type_error";
  if (error instanceof RangeError) return "range_error";
  if (error instanceof Error && PG_CONNECTION_TIMEOUT_MESSAGES.has(error.message)) {
    return "database_connection_timeout";
  }
  if (error instanceof Error) return "error";
  return "non_error";
};

// A result over the character budget ends in one of four very different states,
// so the outcome is emitted as its own alarmable field. keptRowCount is present
// only on a degraded read, where it reports the rows the response still carries.
export type SqlResultOverBudgetOutcome =
  | "read_rows_dropped"
  | "read_rejected"
  | "write_rows_omitted"
  | "write_response_shrunk";

// A policy message can quote an identifier copied verbatim from the submitted
// statement, and the policy caps only the whole script, so a single rejection
// could otherwise write a ~100 KB log line. Callers cut the logged reason to
// this prefix; the message returned to the caller is never truncated.
export const MAX_SQL_POLICY_LOG_MESSAGE_CHARS = 500;

// The caller label is the client-controlled User-Agent header, so it is cut
// to this prefix before it is logged.
export const MAX_MCP_CALLER_LOG_CHARS = 120;

// Everything outside this set is replaced before the label is logged, so
// client-controlled text can neither forge a log line nor spell a term a
// CloudWatch metric filter matches, such as an action name with underscores.
const MCP_CALLER_LOG_DISALLOWED_CHARS = /[^A-Za-z0-9 .\-+\/()]/gu;

// The caller label of one hosted MCP client: the User-Agent header reduced to
// the logged charset and length, and null when the client sends no header.
export const buildMcpCallerLabel = (userAgent: string | null): string | null =>
  userAgent === null
    ? null
    : userAgent.replace(MCP_CALLER_LOG_DISALLOWED_CHARS, ".").slice(0, MAX_MCP_CALLER_LOG_CHARS);

export type AgentAuthUnavailableOperation = "load_account_state" | "record_user_open_day";

type HandledErrorEvent =
  | Readonly<{
    domain: "sql_api";
    action: "agent_request_unavailable";
    code: string;
    errorType: SafeErrorType;
    message: string;
  }>
  | Readonly<{
    domain: "sql_api";
    action: "agent_request_deadline" | "agent_mutation_outcome_unknown";
    errorType: SafeErrorType;
  }>
  | Readonly<{
    domain: "sql_api";
    action: "mcp_unexpected_error" | "mcp_request_deadline" | "mcp_mutation_outcome_unknown";
    boundary: "authentication" | "tool" | "transport";
    operation: string;
    errorType: SafeErrorType;
  }>;

export type SqlApiLogEvent =
  | HandledErrorEvent
  // Emitted once by a container entry point after it starts listening. The
  // Lambda handlers never emit it.
  | Readonly<{
    domain: "sql_api";
    action: "container_started";
    surface: "machine_api" | "mcp";
    port: number;
  }>
  // One record per hosted MCP tool call, so the surface has a tool-call volume
  // and a failure rate. errorCode repeats the code the client-visible envelope
  // carries, and caller is the client User-Agent reduced by
  // buildMcpCallerLabel. Tool calls bundled into one request are not correlated
  // with each other.
  | Readonly<{
    domain: "sql_api";
    action: "mcp_tool_call";
    tool: AgentToolName;
    outcome: "success" | "error";
    errorCode: string | null;
    workspaceId: string | null;
    caller: string | null;
  }>
  | Readonly<{
    domain: "sql_api";
    action: "database_pool_error";
    errorType: SafeErrorType;
  }>
  | Readonly<{
    domain: "sql_api";
    action: "sql_result_over_budget";
    outcome: SqlResultOverBudgetOutcome;
    resultChars: number;
    statementCount: number;
    keptRowCount?: number;
  }>
  // A restricted SQL policy rejection is ordinary client traffic rather than an
  // incident, so it carries its own action. Only the policy code and the policy
  // reason are logged: no submitted statement text, no parameter values and no
  // result rows. What these messages interpolate is SQL identifiers and bounded
  // counts, and an identifier is quoted verbatim, so the reason is cut to
  // MAX_SQL_POLICY_LOG_MESSAGE_CHARS before it is logged.
  | Readonly<{
    domain: "sql_api";
    action: "sql_policy_rejected";
    code: SqlPolicyError["code"];
    message: string;
  }>
  // An ApiKey request refused because the stored users row is disabled or gone.
  // Disabling that row is the one per-request revocation lever, so the refusal
  // is logged to make it visible to an operator. It is an ordinary refusal
  // rather than an incident, so it carries its own action and no error field.
  | Readonly<{
    domain: "sql_api";
    action: "agent_account_disabled";
    userId: string;
  }>
  // The account-state read or the open-day write that follows it failed, so
  // the request was answered as retryable rather than refused. It is kept
  // apart from the refusal above so an auth-path database outage is never read
  // as a wave of revocations, and operation keeps a broken open-day write from
  // reading as an auth outage.
  | Readonly<{
    domain: "sql_api";
    action: "agent_auth_unavailable";
    operation: AgentAuthUnavailableOperation;
    errorType: SafeErrorType;
  }>
  // The audit record of one admin-reader invocation. The request holds only
  // ids, filters and limits; the response content is never logged. request is
  // null when the event failed validation, and errorMessage is cut to
  // MAX_SQL_POLICY_LOG_MESSAGE_CHARS.
  | Readonly<{
    domain: "sql_api";
    action: "admin_reader_call";
    outcome: "success" | "error";
    request: AdminReaderEvent | null;
    rowCounts: AdminReaderRowCounts | null;
    durationMs: number;
    errorType: SafeErrorType | null;
    errorMessage: string | null;
  }>;

export const log = (event: SqlApiLogEvent): void => {
  console.log(JSON.stringify(event));
};

export type SqlApiLoggingDependencies = Readonly<{
  log: typeof log;
  canCaptureLoggedIssue?: () => boolean;
}>;

type SqlApiErrorLog = Readonly<{
  event: HandledErrorEvent;
  error: unknown;
  dependencies: SqlApiLoggingDependencies;
}>;

const handledIssues = {
  agent_request_unavailable: "backend.api.unavailable",
  agent_request_deadline: "backend.api.deadline",
  agent_mutation_outcome_unknown: "backend.api.mutation_outcome_unknown",
  mcp_unexpected_error: "backend.mcp.unexpected",
  mcp_request_deadline: "backend.mcp.deadline",
  mcp_mutation_outcome_unknown: "backend.mcp.mutation_outcome_unknown",
} as const satisfies Readonly<Record<HandledErrorEvent["action"], LoggedIssue>>;

export const logError = ({ event, error, dependencies }: SqlApiErrorLog): void => {
  dependencies.log(event);
  if (!dependencies.canCaptureLoggedIssue?.()) return;

  const issue = handledIssues[event.action];
  captureLoggedError({ issue, error: error instanceof Error ? error : new Error(issue) });
};

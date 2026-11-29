import type { APIGatewayProxyResult } from "aws-lambda";
import { buildSourceDiscoveryResponse } from "@expense-budget-tracker/agent-shared/discovery";
import {
  buildCreateWorkspaceAction,
  buildErrorEnvelope,
  buildListWorkspacesAction,
  buildRunSqlExecuteAction,
  buildRunSqlQueryAction,
  buildSchemaAction,
  buildSelectWorkspaceAction,
  buildSuccessEnvelope,
} from "@expense-budget-tracker/agent-shared";
import {
  createSqlExecutionDeadline,
  MAX_SQL_MUTATION_ROWS,
  MAX_SQL_RESULT_CHARS,
  MAX_SQL_ROWS,
  SQL_STATEMENT_TIMEOUT_MS,
  SqlExecutionDeadlineError,
  SqlPolicyError,
  validateExpenseSql,
  validateSingleMutationExpenseSql,
  validateSingleReadOnlyExpenseSql,
  type SqlExecutionDeadline,
  type ValidatedExpenseSql,
  type ValidatedReadOnlyExpenseSql,
} from "@expense-budget-tracker/agent-shared/sql-policy";
import { resolveOrCreateWorkspaceForTrustedIdentity } from "../db.js";
import { trackSqlExecutionStage, type SqlExecutionStage, type SqlExecutionStageObserver } from "../dbDeadline.js";
import { getSafeErrorType, logError, MAX_SQL_POLICY_LOG_MESSAGE_CHARS } from "../logger.js";
import { buildDiscoveryEnvelope, getApiBaseUrl, readJsonBody } from "./request.js";
import { buildRetryableErrorResponse, json } from "./responses.js";
import { ALLOWED_RELATION_NAMES, loadAllowedSchema } from "./schemaService.js";
import {
  getSqlPolicyInstructions,
  getUserSqlExecutionMessage,
  isAmbiguousSqlMutationOutcomeError,
  isSqlStatementTimeoutError,
  isUserSqlExecutionError,
  runReadOnlySql,
  runSql,
} from "./sqlService.js";
import type { AuthenticatedContext, MachineApiDependencies, MachineRouteContext } from "./types.js";
import { createWorkspace, getWorkspace, listWorkspaces, persistSelectedWorkspace, resolveSqlWorkspaceId } from "./workspaceService.js";

export const handleDiscoveryRoute = (
  event: Parameters<typeof buildDiscoveryEnvelope>[0],
): APIGatewayProxyResult =>
  json(200, buildDiscoveryEnvelope(event));

export const handleSourceDiscoveryRoute = (
  event: Parameters<typeof buildDiscoveryEnvelope>[0],
): APIGatewayProxyResult =>
  json(200, buildSourceDiscoveryResponse(getApiBaseUrl(event)));

export const handleMeRoute = async (
  context: MachineRouteContext,
): Promise<APIGatewayProxyResult> =>
  handleMeRouteWithResolver(context, resolveOrCreateWorkspaceForTrustedIdentity);

export const handleMeRouteWithResolver = async (
  context: MachineRouteContext,
  resolveWorkspace: typeof resolveOrCreateWorkspaceForTrustedIdentity,
): Promise<APIGatewayProxyResult> => {
  try {
    await resolveWorkspace(context.authenticated.identity);

    return json(
      200,
      buildSuccessEnvelope(
        {
          user: {
            userId: context.authenticated.identity.userId,
            email: context.authenticated.identity.email,
          },
          connection: {
            connectionId: context.authenticated.connectionId,
            label: context.authenticated.label,
            createdAt: context.authenticated.createdAt,
            lastUsedAt: context.authenticated.lastUsedAt,
          },
        },
        [
          buildListWorkspacesAction({ baseUrl: context.apiBaseUrl, path: "/workspaces" }),
          buildSelectWorkspaceAction({ baseUrl: context.apiBaseUrl, path: "/workspaces/{workspaceId}/select" }),
          buildSchemaAction({ baseUrl: context.apiBaseUrl, path: "/schema" }),
        ],
        "Call /workspaces next, select a workspace once, then run SQL. Call /schema to inspect allowed relations, columns, and any agent hints about constraints or write semantics.",
      ),
    );
  } catch (error) {
    return buildRetryableErrorResponse(
      context.dependencies,
      "agent_me_failed",
      "Retry /me in a moment.",
      error,
      { retryable: true },
    );
  }
};

export const handleSchemaRoute = async (
  context: MachineRouteContext,
): Promise<APIGatewayProxyResult> => {
  try {
    const relations = await loadAllowedSchema(context.dependencies, context.authenticated.identity);
    return json(
      200,
      buildSuccessEnvelope(
        {
          relations,
          limits: {
            maxRows: MAX_SQL_ROWS,
            maxResultChars: MAX_SQL_RESULT_CHARS,
            statementTimeoutMs: SQL_STATEMENT_TIMEOUT_MS,
          },
        },
        [
          buildRunSqlQueryAction({ baseUrl: context.apiBaseUrl, path: "/sql/query" }),
          buildRunSqlExecuteAction({ baseUrl: context.apiBaseUrl, path: "/sql/execute" }),
        ],
        "Schema includes only relations supported by restricted SQL and may include optional hints about constraints or write semantics. Prefer /sql/query for reads and /sql/execute for one explicitly approved write. Legacy /sql remains available only for compatibility and atomic multi-statement scripts. SQL supports an allowlist of pure aggregate, date, text, cast, and window function calls, described in full by the restricted SQL dialect guide in the API entrypoint response. Select a workspace once, then run SQL.",
      ),
    );
  } catch (error) {
    return buildRetryableErrorResponse(
      context.dependencies,
      "agent_schema_failed",
      "Retry /schema in a moment.",
      error,
      { retryable: true },
    );
  }
};

export const handleListWorkspacesRoute = async (
  context: MachineRouteContext,
): Promise<APIGatewayProxyResult> => {
  try {
    const workspaces = await listWorkspaces(context.dependencies, context.authenticated.identity);
    return json(
      200,
      buildSuccessEnvelope(
        { workspaces },
        [
          buildSelectWorkspaceAction({ baseUrl: context.apiBaseUrl, path: "/workspaces/{workspaceId}/select" }),
          buildCreateWorkspaceAction({ baseUrl: context.apiBaseUrl, path: "/workspaces" }),
        ],
        workspaces.length === 0
          ? "Create a workspace, then select it before SQL."
          : workspaces.length === 1
            ? "One workspace is available. Call /workspaces/{workspaceId}/select once to save it for this API key (or omit the header once and it will be auto-saved)."
            : "Multiple workspaces are available. Choose a workspaceId and call /workspaces/{workspaceId}/select once to save it for this API key.",
      ),
    );
  } catch (error) {
    return buildRetryableErrorResponse(
      context.dependencies,
      "agent_workspaces_failed",
      `Retry ${context.apiBaseUrl}/workspaces in a moment.`,
      error,
      { retryable: true },
    );
  }
};

export const handleCreateWorkspaceRoute = async (
  context: MachineRouteContext,
): Promise<APIGatewayProxyResult> => {
  const body = readJsonBody(context.event);
  if (body === null) {
    return json(400, buildErrorEnvelope({}, [], "Send a JSON body with name.", "invalid_request", "Invalid JSON body"));
  }

  const rawName = body["name"];
  if (typeof rawName !== "string" || rawName.trim() === "") {
    return json(
      400,
      buildErrorEnvelope(
        { field: "name", expected: "non-empty string" },
        [],
        "Provide a non-empty workspace name.",
        "invalid_workspace_name",
        "Workspace name is required",
      ),
    );
  }

  const name = rawName.trim();
  if (name.length > 100) {
    return json(
      400,
      buildErrorEnvelope(
        { field: "name", expected: "string", maxLength: 100 },
        [],
        "Workspace names must be 100 characters or fewer.",
        "invalid_workspace_name",
        "Workspace name is too long",
      ),
    );
  }

  try {
    const workspace = await createWorkspace(context.dependencies, context.authenticated.identity, name);
    return json(
      200,
      buildSuccessEnvelope(
        { workspace },
        [
          buildSelectWorkspaceAction({ baseUrl: context.apiBaseUrl, path: "/workspaces/{workspaceId}/select" }),
        ],
        "Workspace created. Select it before SQL.",
      ),
    );
  } catch (error) {
    return buildRetryableErrorResponse(
      context.dependencies,
      "agent_workspace_create_failed",
      "Retry workspace creation in a moment.",
      error,
      { retryable: true },
    );
  }
};

export const handleSelectWorkspaceRoute = async (
  context: MachineRouteContext,
): Promise<APIGatewayProxyResult> => {
  const workspaceId = context.event.pathParameters?.["workspaceId"]?.trim() ?? "";
  if (workspaceId === "") {
    return json(
      400,
      buildErrorEnvelope(
        { field: "workspaceId", expected: "non-empty string" },
        [],
        "Provide a workspaceId path parameter.",
        "invalid_workspace_id",
        "Workspace ID is required",
      ),
    );
  }

  try {
    const workspace = await getWorkspace(context.dependencies, context.authenticated.identity, workspaceId);
    if (workspace === null) {
      return json(
        404,
        buildErrorEnvelope({}, [], "Call /workspaces first and use one returned workspaceId.", "workspace_not_found", "Workspace not found"),
      );
    }

    await persistSelectedWorkspace(context.dependencies, context.authenticated, workspace.workspaceId);

    return json(
      200,
      buildSuccessEnvelope(
        {
          workspace,
          sqlRequest: {
            header: "X-Workspace-Id",
            workspaceId: workspace.workspaceId,
            optionalAfterSelection: true,
          },
        },
        [
          buildRunSqlQueryAction({ baseUrl: context.apiBaseUrl, path: "/sql/query" }),
          buildRunSqlExecuteAction({ baseUrl: context.apiBaseUrl, path: "/sql/execute" }),
        ],
        "Workspace saved for this API key. /sql/query and /sql/execute can now omit X-Workspace-Id; send the header only to override. Legacy /sql remains available only for compatibility and atomic multi-statement scripts.",
      ),
    );
  } catch (error) {
    return buildRetryableErrorResponse(
      context.dependencies,
      "agent_workspace_select_failed",
      "Retry workspace selection in a moment.",
      error,
      { retryable: true },
    );
  }
};

/**
 * The single point where a restricted SQL policy rejection becomes a machine API
 * response, for both the validation and the execution branch, so one call here
 * is one rejection.
 */
const buildSqlPolicyErrorResponse = (
  error: SqlPolicyError,
  context: MachineRouteContext,
): APIGatewayProxyResult => {
  context.dependencies.log({
    domain: "sql_api",
    action: "sql_policy_rejected",
    code: error.code,
    message: error.message.slice(0, MAX_SQL_POLICY_LOG_MESSAGE_CHARS),
  });
  return json(
    400,
    buildErrorEnvelope(
      { allowedRelations: ALLOWED_RELATION_NAMES },
      [],
      getSqlPolicyInstructions(error, context.apiBaseUrl),
      error.code,
      error.message,
    ),
  );
};

// A deadline is deterministic and caller-actionable: the same work will expire
// again, so the answer has to say so instead of reading as an outage the caller
// should retry unchanged. Both classification sites run provisioning work under
// the same deadline, so the answer attributes the expiry to nothing: it states
// only the one claim that is exactly true at both, then offers the remedies as
// remedies rather than as a diagnosis. The claim is scoped to the submitted SQL
// because the request as a whole can have changed something: resolving a
// workspace can create one and save it on the API key in committed transactions
// of its own, which a later deadline does not undo. At the execution site the
// claim holds because the ambiguous-outcome branch has already taken every
// failure that could have left a mutation in doubt; at the resolution site
// because no submitted statement ran at all. The remedies name no statement
// count, because /sql/query and /sql/execute accept exactly one statement.
const SQL_DEADLINE_INSTRUCTIONS = "None of the submitted SQL was applied. Send less work per request, such as a narrower date range or fewer rows, or send X-Workspace-Id, then retry.";

/**
 * Answer an expired SQL execution deadline, or null when the failure is not one
 * of the two shapes classified here.
 *
 * The deadline between commands raises SqlExecutionDeadlineError, while a
 * single slow statement is cancelled by PostgreSQL at the per-command
 * statement_timeout.
 */
const buildSqlDeadlineErrorResponse = (
  error: unknown,
  context: MachineRouteContext,
  stage: SqlExecutionStage,
): APIGatewayProxyResult | null => {
  const deadline = error instanceof SqlExecutionDeadlineError
    ? { message: error.message, timeoutMs: error.timeoutMs }
    : isSqlStatementTimeoutError(error)
      ? {
        message: `SQL execution was cancelled after exceeding its ${String(SQL_STATEMENT_TIMEOUT_MS)} ms deadline`,
        timeoutMs: SQL_STATEMENT_TIMEOUT_MS,
      }
      : null;
  if (deadline === null) {
    return null;
  }

  if (stage !== "submitted_sql") {
    logError({
      event: { domain: "sql_api", action: "agent_request_deadline", errorType: getSafeErrorType(error) },
      error,
      dependencies: context.dependencies,
    });
  }

  return json(
    504,
    buildErrorEnvelope(
      { timeoutMs: deadline.timeoutMs, retryable: true },
      [],
      SQL_DEADLINE_INSTRUCTIONS,
      "request_deadline_exceeded",
      deadline.message,
    ),
  );
};

type SqlValidator<TValidated extends ValidatedExpenseSql> = (sql: string) => TValidated;
type SqlRunner<TValidated extends ValidatedExpenseSql> = (
  dependencies: MachineApiDependencies,
  authenticated: AuthenticatedContext,
  workspaceId: string,
  validated: TValidated,
  executionDeadline: SqlExecutionDeadline,
  onSqlStage: SqlExecutionStageObserver,
) => ReturnType<typeof runSql>;
type SqlRouteText = Readonly<{
  missingSql: string;
  success: string;
}>;

const handleValidatedSqlRouteWithWorkspaceResolver = async <TValidated extends ValidatedExpenseSql>(
  context: MachineRouteContext,
  resolveWorkspaceId: typeof resolveSqlWorkspaceId,
  validateSql: SqlValidator<TValidated>,
  runValidatedSql: SqlRunner<TValidated>,
  routeText: SqlRouteText,
): Promise<APIGatewayProxyResult> => {
  const body = readJsonBody(context.event);
  if (body === null) {
    return json(400, buildErrorEnvelope({}, [], "Send a JSON body with sql.", "invalid_request", "Invalid JSON body"));
  }

  const rawSql = body["sql"];
  if (typeof rawSql !== "string" || rawSql.trim() === "") {
    return json(
      400,
      buildErrorEnvelope(
        { field: "sql", expected: "non-empty string" },
        [],
        routeText.missingSql,
        "missing_sql",
        "SQL is required",
      ),
    );
  }

  let validated: TValidated;
  try {
    validated = validateSql(rawSql);
  } catch (error) {
    if (error instanceof SqlPolicyError) {
      return buildSqlPolicyErrorResponse(error, context);
    }

    return buildRetryableErrorResponse(
      context.dependencies,
      "agent_sql_failed",
      "Retry SQL in a moment.",
      error,
      { retryable: true },
    );
  }

  const headerWorkspaceId = (context.event.headers["X-Workspace-Id"] ?? context.event.headers["x-workspace-id"] ?? "").trim();
  const executionDeadline = createSqlExecutionDeadline(SQL_STATEMENT_TIMEOUT_MS, Date.now);
  const sqlStage = trackSqlExecutionStage();

  let workspaceId: string | null;
  try {
    workspaceId = await resolveWorkspaceId(
      context.dependencies,
      context.authenticated,
      headerWorkspaceId,
      executionDeadline,
    );
  } catch (error) {
    const deadlineResponse = buildSqlDeadlineErrorResponse(error, context, sqlStage.getStage());
    if (deadlineResponse !== null) {
      return deadlineResponse;
    }

    return buildRetryableErrorResponse(
      context.dependencies,
      "agent_sql_failed",
      "Retry SQL in a moment.",
      error,
      { retryable: true },
    );
  }

  if (workspaceId === null || workspaceId === "") {
    return json(
      400,
      buildErrorEnvelope(
        { field: "X-Workspace-Id", expected: "workspaceId string" },
        [],
        "Send X-Workspace-Id, or call /workspaces/{workspaceId}/select once to save the active workspace for this API key.",
        "missing_workspace_id",
        "Workspace ID is required",
      ),
    );
  }

  try {
    const response = await runValidatedSql(
      context.dependencies,
      context.authenticated,
      workspaceId,
      validated,
      executionDeadline,
      sqlStage.setStage,
    );
    if (response === null) {
      return json(
        404,
        buildErrorEnvelope({}, [], "Call /workspaces first and use one returned workspaceId.", "workspace_not_found", "Workspace not found"),
      );
    }

    return json(
      200,
      buildSuccessEnvelope(
        response,
        [],
        routeText.success,
      ),
    );
  } catch (error) {
    if (error instanceof SqlPolicyError) {
      return buildSqlPolicyErrorResponse(error, context);
    }

    if (isUserSqlExecutionError(error)) {
      return json(
        400,
        buildErrorEnvelope(
          {},
          [],
          "Review SQL syntax, relation names, and workspace ID, then retry.",
          "sql_execution_failed",
          getUserSqlExecutionMessage(error),
        ),
      );
    }

    if (isAmbiguousSqlMutationOutcomeError(error)) {
      logError({
        event: { domain: "sql_api", action: "agent_mutation_outcome_unknown", errorType: getSafeErrorType(error) },
        error,
        dependencies: context.dependencies,
      });
      return json(
        500,
        buildErrorEnvelope(
          { outcome: "unknown", retryable: false },
          [],
          `Do not blindly retry this mutation. Verify current state through ${context.apiBaseUrl}/sql/query before deciding whether to retry.`,
          "sql_mutation_outcome_unknown",
          error.message,
        ),
      );
    }

    // Classified after the ambiguous-outcome branch, so a deadline that could
    // have left a mutation in doubt is never answered as one whose submitted
    // SQL applied nothing.
    const deadlineResponse = buildSqlDeadlineErrorResponse(error, context, sqlStage.getStage());
    if (deadlineResponse !== null) {
      return deadlineResponse;
    }

    return buildRetryableErrorResponse(
      context.dependencies,
      "agent_sql_failed",
      "Retry SQL in a moment.",
      error,
      { retryable: true },
    );
  }
};

export const handleSqlQueryRouteWithWorkspaceResolver = async (
  context: MachineRouteContext,
  resolveWorkspaceId: typeof resolveSqlWorkspaceId,
): Promise<APIGatewayProxyResult> =>
  handleValidatedSqlRouteWithWorkspaceResolver<ValidatedReadOnlyExpenseSql>(
    context,
    resolveWorkspaceId,
    validateSingleReadOnlyExpenseSql,
    runReadOnlySql,
    {
      missingSql: "Send exactly one non-empty SELECT or WITH...SELECT sql statement.",
      success: `Workspace context is required for SQL. Use X-Workspace-Id to override the saved workspace for this API key. This endpoint accepts exactly one read-only SELECT or WITH...SELECT statement. Only supported relations may be queried, only allowlisted pure aggregate, date, text, cast, and window functions may be called and a rejected call lists the allowed names, and returned rows are capped at ${MAX_SQL_ROWS} per request with returnedRowCount, totalRowCount, and truncated metadata. A result is also capped at limits.maxResultChars (${MAX_SQL_RESULT_CHARS}) characters; a read over that budget never fails on this endpoint: it drops trailing rows and sets truncated, then drops referencedRelations and cuts the echoed sql and sets responseShrunk, which can still fit with every row kept, so read truncated and responseShrunk instead of assuming rows were lost. When truncated is set, select fewer or shorter columns, or read the rest with OFFSET when the statement orders by a unique column such as ledger_entries.entry_id; a non-unique ORDER BY leaves tied rows in an arbitrary order that OFFSET can repeat or skip.`,
    },
  );

export const handleSqlExecuteRouteWithWorkspaceResolver = async (
  context: MachineRouteContext,
  resolveWorkspaceId: typeof resolveSqlWorkspaceId,
): Promise<APIGatewayProxyResult> =>
  handleValidatedSqlRouteWithWorkspaceResolver(
    context,
    resolveWorkspaceId,
    validateSingleMutationExpenseSql,
    runSql,
    {
      missingSql: "Send exactly one non-empty INSERT, UPDATE, or DELETE mutation.",
      success: `Workspace context is required for SQL. Use X-Workspace-Id to override the saved workspace for this API key. This endpoint accepts exactly one approved INSERT, UPDATE, or DELETE mutation. Returned rows are capped at ${MAX_SQL_ROWS} per request with returnedRowCount, totalRowCount, and truncated metadata; mutations are limited to ${MAX_SQL_MUTATION_ROWS} affected rows. A result is also capped at limits.maxResultChars (${MAX_SQL_RESULT_CHARS}) characters; a committed write over that budget still succeeds, dropping its returned rows and explaining the shrink in resultSizeInstructions.`,
    },
  );

export const handleSqlRouteWithWorkspaceResolver = async (
  context: MachineRouteContext,
  resolveWorkspaceId: typeof resolveSqlWorkspaceId,
): Promise<APIGatewayProxyResult> =>
  handleValidatedSqlRouteWithWorkspaceResolver(
    context,
    resolveWorkspaceId,
    validateExpenseSql,
    runSql,
    {
      missingSql: "Send a non-empty sql string. Semicolon-separated statements are allowed.",
      success: `Workspace context is required for SQL. Use X-Workspace-Id to override the saved workspace for this API key. Prefer SELECT first, semicolon-separated statements are allowed, only supported relations may be queried, only allowlisted pure aggregate, date, text, cast, and window functions may be called and a rejected call lists the allowed names, returned rows are capped at ${MAX_SQL_ROWS} per statement and request with returnedRowCount, totalRowCount, and truncated metadata, and mutations are limited to ${MAX_SQL_MUTATION_ROWS} affected rows per request. A result is also capped at limits.maxResultChars (${MAX_SQL_RESULT_CHARS}) characters across the whole script; an oversized read drops rows, then referencedRelations, then cuts the echoed sql, failing with sql_result_too_large only when even that is over budget, a committed write always succeeds, and both explain the shrink in resultSizeInstructions, so send fewer statements per request when the script is long.`,
    },
  );

export const handleSqlQueryRoute = async (
  context: MachineRouteContext,
): Promise<APIGatewayProxyResult> =>
  handleSqlQueryRouteWithWorkspaceResolver(context, resolveSqlWorkspaceId);

export const handleSqlExecuteRoute = async (
  context: MachineRouteContext,
): Promise<APIGatewayProxyResult> =>
  handleSqlExecuteRouteWithWorkspaceResolver(context, resolveSqlWorkspaceId);

export const handleSqlRoute = async (
  context: MachineRouteContext,
): Promise<APIGatewayProxyResult> =>
  handleSqlRouteWithWorkspaceResolver(context, resolveSqlWorkspaceId);

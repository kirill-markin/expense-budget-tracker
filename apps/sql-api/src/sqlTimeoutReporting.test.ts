import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Pool, PoolClient, QueryResult } from "pg";
import {
  MCP_SQL_STATEMENT_TIMEOUT_MS,
  SQL_STATEMENT_TIMEOUT_MS,
  SqlExecutionDeadlineError,
  validateSingleMutationExpenseSql,
  validateSingleReadOnlyExpenseSql,
} from "@expense-budget-tracker/agent-shared/sql-policy";
import type { DeadlinePool } from "./dbDeadline.js";
import { databasePoolProvider } from "./dbPool.js";
import { createAuthenticatedEvent, createQueryResult } from "./handlerTestUtils.js";
import type { SqlApiLogEvent } from "./logger.js";
import { createMachineApiHandler } from "./machineApi.js";
import { mcpDataServices } from "./mcp/dataService.js";
import { withMcpClient } from "./mcp/testClient.js";

const WORKSPACE_ID = "workspace-1";
const READ_SQL = "SELECT account_id FROM accounts";
const WRITE_SQL = "DELETE FROM budget_lines WHERE budget_line_id = 'line-1'";
const DECLARE_CURSOR = "DECLARE api_sql_read_cursor_1 NO SCROLL CURSOR FOR " + READ_SQL;
const CLOSE_CURSOR = "CLOSE api_sql_read_cursor_1";
const IDENTITY = {
  userId: "user-1",
  email: "user@example.com",
  emailVerified: true,
  cognitoStatus: "CONFIRMED",
  cognitoEnabled: true,
};

type FailureCase = Readonly<{
  name: string;
  command: string;
  after: string;
  postgresCancel: boolean;
  restAction: SqlApiLogEvent["action"] | null;
  mcpAction: SqlApiLogEvent["action"] | null;
  mutationOutcomeUnknown?: true;
}>;

const failureCases: ReadonlyArray<FailureCase> = [
  {
    name: "read COMMIT deadline",
    command: "COMMIT",
    after: CLOSE_CURSOR,
    postgresCancel: false,
    restAction: "agent_request_deadline",
    mcpAction: "mcp_request_deadline",
  },
  {
    name: "read RESET ROLE cancellation",
    command: "RESET ROLE",
    after: CLOSE_CURSOR,
    postgresCancel: true,
    restAction: "agent_request_deadline",
    mcpAction: "mcp_unexpected_error",
  },
  {
    name: "cursor CLOSE cancellation",
    command: CLOSE_CURSOR,
    after: DECLARE_CURSOR,
    postgresCancel: true,
    restAction: "agent_request_deadline",
    mcpAction: "mcp_unexpected_error",
  },
  {
    name: "cursor role setup deadline after DECLARE",
    command: "SET LOCAL ROLE api_sql_reader",
    after: DECLARE_CURSOR,
    postgresCancel: false,
    restAction: "agent_request_deadline",
    mcpAction: "mcp_request_deadline",
  },
  {
    name: "submitted FETCH deadline",
    command: "FETCH FORWARD",
    after: DECLARE_CURSOR,
    postgresCancel: false,
    restAction: null,
    mcpAction: null,
  },
  {
    name: "submitted FETCH cancellation",
    command: "FETCH FORWARD",
    after: DECLARE_CURSOR,
    postgresCancel: true,
    restAction: null,
    mcpAction: "mcp_unexpected_error",
  },
  {
    name: "mutation COMMIT deadline",
    command: "COMMIT",
    after: WRITE_SQL,
    postgresCancel: false,
    restAction: "agent_mutation_outcome_unknown",
    mcpAction: "mcp_mutation_outcome_unknown",
    mutationOutcomeUnknown: true,
  },
];

const useFailingPool = (
  t: TestContext,
  failure: FailureCase,
  timeoutMs: number,
): Array<string> => {
  const commands: Array<string> = [];
  const client = {
    query: async (text: string): Promise<QueryResult> => {
      commands.push(text);
      if (text.startsWith(failure.command) && commands.includes(failure.after)) {
        if (failure.postgresCancel) {
          throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
        }
        throw new SqlExecutionDeadlineError(timeoutMs);
      }
      if (text.includes("ensure_current_user_has_workspace") || text.includes("FROM workspaces w")) {
        return createQueryResult([{ workspace_id: WORKSPACE_ID, name: "Personal", created: false }]);
      }
      if (text.startsWith("SELECT 1 FROM workspace_members")) {
        return createQueryResult([{ "?column?": 1 }]);
      }
      if (text === WRITE_SQL) {
        return { ...createQueryResult([]), command: "DELETE", rowCount: 1 };
      }
      return createQueryResult([]);
    },
    release: (): void => undefined,
  } as PoolClient;
  const pool: DeadlinePool = {
    connect: (callback): void => callback(undefined, client),
  };
  t.mock.method(databasePoolProvider, "getPool", async (): Promise<Pool> => pool as Pool);
  return commands;
};

for (const failure of failureCases) {
  const mutating = failure.mutationOutcomeUnknown === true;
  const sql = mutating ? WRITE_SQL : READ_SQL;
  const restCode = mutating ? "sql_mutation_outcome_unknown" : "request_deadline_exceeded";
  const mcpCode = failure.postgresCancel ? "internal_error" : restCode;
  const expectedCaptureAttempts = failure.restAction === null ? 0 : 1;

  test(`REST classifies a ${failure.name} through the restricted transaction adapter`, async (t) => {
    const commands = useFailingPool(t, failure, SQL_STATEMENT_TIMEOUT_MS);
    const actions: Array<SqlApiLogEvent["action"]> = [];
    let captureAttempts = 0;
    const handler = createMachineApiHandler({
      loadTrustedUserIdentityBeforeDeadline: async () => IDENTITY,
      recordOpenDayOncePerDay: async () => undefined,
      log: ({ action }) => { actions.push(action); },
      canCaptureLoggedIssue: () => { captureAttempts += 1; return true; },
    });
    const resource = mutating ? "/sql/execute" : "/sql/query";
    const response = await handler(createAuthenticatedEvent({
      httpMethod: "POST",
      path: `/v1${resource}`,
      resource,
      headers: { Host: "api.example.com", "X-Workspace-Id": WORKSPACE_ID },
      body: JSON.stringify({ sql }),
    }));
    const payload = JSON.parse(response.body) as { data: unknown; error: { code: string } };
    assert.equal(response.statusCode, mutating ? 500 : 504);
    assert.equal(payload.error.code, restCode);
    assert.deepEqual(payload.data, mutating
      ? { outcome: "unknown", retryable: false }
      : { timeoutMs: SQL_STATEMENT_TIMEOUT_MS, retryable: true });
    assert.equal(commands.at(-1), "ROLLBACK");
    assert.deepEqual(actions, failure.restAction === null ? [] : [failure.restAction]);
    assert.equal(captureAttempts, expectedCaptureAttempts);
  });

  test(`MCP classifies a ${failure.name} through the restricted transaction adapter`, async (t) => {
    const commands = useFailingPool(t, failure, MCP_SQL_STATEMENT_TIMEOUT_MS);
    const actions: Array<SqlApiLogEvent["action"]> = [];
    let captureAttempts = 0;
    const tool = mutating ? "sql_execute" : "sql_query";
    await withMcpClient("sql-timeout-test", {
      connectionId: "connection-1",
      clientId: "client-1",
      resource: "https://mcp.example.com/mcp",
      scopes: ["expenses:read", "expenses:write"],
      identity: IDENTITY,
    }, {
      ...mcpDataServices,
      validateSingleMutationExpenseSql,
      validateSingleReadOnlyExpenseSql,
      log: ({ action }) => { actions.push(action); },
      canCaptureLoggedIssue: () => { captureAttempts += 1; return true; },
    }, async (client) => {
      const result = await client.callTool({ name: tool, arguments: { sql, workspaceId: WORKSPACE_ID } });
      assert.equal(result.isError, true);
      assert.ok(Array.isArray(result.content));
      const block = result.content[0];
      assert.equal(block?.type, "text");
      assert.equal(typeof block.text, "string");
      const payload = JSON.parse(block.text) as { error: { code: string; details: unknown } };
      assert.equal(payload.error.code, mcpCode);
      assert.deepEqual(payload.error.details, mutating
        ? { outcome: "unknown", retryable: false }
        : failure.postgresCancel ? undefined : { timeoutMs: MCP_SQL_STATEMENT_TIMEOUT_MS, retryable: true });
    });
    assert.equal(commands.at(-1), "ROLLBACK");
    assert.deepEqual(actions, failure.mcpAction === null
      ? ["mcp_tool_call"]
      : ["mcp_tool_call", failure.mcpAction]);
    assert.equal(captureAttempts, expectedCaptureAttempts);
  });
}

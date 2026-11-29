import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  SqlExecutionDeadlineError,
  SqlPolicyError,
} from "@expense-budget-tracker/agent-shared/sql-policy";
import {
  AgentToolError,
  buildAgentErrorPayload,
  buildAgentSuccessPayload,
  getAmbiguousMutationInstructions,
  getDeadlineInstructions,
  getSqlPolicyInstructions,
  getUnexpectedErrorInstructions,
  serializeAgentPayload,
  type AgentResultData,
  type AgentResultPayload,
} from "@expense-budget-tracker/agent-shared/agent-results";
import type { SqlExecutionStage } from "../dbDeadline.js";
import { getSafeErrorType, logError, MAX_SQL_POLICY_LOG_MESSAGE_CHARS, type SqlApiLoggingDependencies } from "../logger.js";
import {
  isAmbiguousSqlMutationOutcomeError,
  getUserSqlExecutionMessage,
  isSqlStatementTimeoutError,
  isUserSqlExecutionError,
} from "../machineApi/sqlService.js";

export { AgentToolError as McpToolError };

const buildTextContent = (payload: AgentResultPayload): CallToolResult["content"] => {
  return [{ type: "text", text: serializeAgentPayload(payload) }];
};

export const buildMcpSuccessResult = <TData extends AgentResultData>(
  data: TData,
  instructions: string,
): CallToolResult => ({
  content: buildTextContent(buildAgentSuccessPayload(data, instructions)),
});

const buildMcpErrorContent = (
  code: string,
  message: string,
  instructions: string,
  details: AgentResultData,
): CallToolResult => ({
  isError: true,
  content: buildTextContent(buildAgentErrorPayload(code, message, instructions, details)),
});

/**
 * The code one failed tool call reports, shared by the client-visible envelope
 * and the mcp_tool_call record so the two can never disagree.
 */
export const getMcpToolErrorCode = (error: unknown): string => {
  if (error instanceof AgentToolError) return error.code;
  if (error instanceof SqlPolicyError) return error.code;
  if (error instanceof SqlExecutionDeadlineError) return "request_deadline_exceeded";
  if (isAmbiguousSqlMutationOutcomeError(error)) return "sql_mutation_outcome_unknown";
  if (isUserSqlExecutionError(error)) return "sql_execution_failed";
  return "internal_error";
};

export const buildMcpToolErrorResultWithDependencies = (
  error: unknown,
  toolName: string,
  dependencies: SqlApiLoggingDependencies,
  stage: SqlExecutionStage,
): CallToolResult => {
  if (error instanceof AgentToolError) {
    return buildMcpErrorContent(
      getMcpToolErrorCode(error),
      error.message,
      error.instructions,
      error.details,
    );
  }

  if (error instanceof SqlPolicyError) {
    dependencies.log({
      domain: "sql_api",
      action: "sql_policy_rejected",
      code: error.code,
      message: error.message.slice(0, MAX_SQL_POLICY_LOG_MESSAGE_CHARS),
    });
    return buildMcpErrorContent(
      getMcpToolErrorCode(error),
      error.message,
      getSqlPolicyInstructions(error, toolName),
      {},
    );
  }

  if (error instanceof SqlExecutionDeadlineError) {
    if (stage !== "submitted_sql") {
      logError({
        event: {
          domain: "sql_api",
          action: "mcp_request_deadline",
          boundary: "tool",
          operation: toolName,
          errorType: getSafeErrorType(error),
        },
        error,
        dependencies,
      });
    }
    return buildMcpErrorContent(
      getMcpToolErrorCode(error),
      `The MCP request exceeded its ${String(error.timeoutMs)} ms total execution deadline`,
      getDeadlineInstructions(toolName),
      { timeoutMs: error.timeoutMs, retryable: true },
    );
  }

  if (isAmbiguousSqlMutationOutcomeError(error)) {
    logError({
      event: {
        domain: "sql_api",
        action: "mcp_mutation_outcome_unknown",
        boundary: "tool",
        operation: toolName,
        errorType: getSafeErrorType(error),
      },
      error,
      dependencies,
    });
    return buildMcpErrorContent(
      getMcpToolErrorCode(error),
      error.message,
      getAmbiguousMutationInstructions(),
      { outcome: "unknown", retryable: false },
    );
  }

  if (isUserSqlExecutionError(error)) {
    return buildMcpErrorContent(
      getMcpToolErrorCode(error),
      getUserSqlExecutionMessage(error),
      `Review SQL syntax, relation names, values, and constraints, then call ${toolName} again.`,
      {},
    );
  }

  const event = {
    domain: "sql_api",
    action: "mcp_unexpected_error",
    boundary: "tool",
    operation: toolName,
    errorType: getSafeErrorType(error),
  } as const;
  if (stage === "submitted_sql" && isSqlStatementTimeoutError(error)) {
    dependencies.log(event);
  } else {
    logError({ event, error, dependencies });
  }
  return buildMcpErrorContent(
    getMcpToolErrorCode(error),
    "The MCP tool request could not be completed",
    getUnexpectedErrorInstructions(toolName),
    {},
  );
};

import type { APIGatewayProxyResult } from "aws-lambda";
import { buildErrorEnvelope } from "@expense-budget-tracker/agent-shared";
import { getSafeErrorType, logError, MAX_SQL_POLICY_LOG_MESSAGE_CHARS, type SqlApiLoggingDependencies } from "../logger.js";

export const json = (statusCode: number, body: Readonly<Record<string, unknown>>): APIGatewayProxyResult => ({
  statusCode,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

export const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * The single message every retryable 500 returns.
 *
 * The underlying error text is infrastructure detail the caller must not see:
 * a `pg` connect failure reads `connect ECONNREFUSED <private-ip>:5432`, and
 * this helper is now reachable from the account-state read that runs before
 * any route authorization. What a caller needs is the retryable contract, and
 * that is already carried by the code, the instructions and `retryable: true`.
 */
export const RETRYABLE_ERROR_MESSAGE = "The service is temporarily unavailable. Retry in a moment.";

/**
 * Answer a request that failed for an infrastructure reason.
 *
 * Keep the cause in the operator log. The response can be shown to any caller.
 */
export const buildRetryableErrorResponse = (
  dependencies: SqlApiLoggingDependencies,
  code: string,
  instructions: string,
  error: unknown,
  details: Readonly<Record<string, unknown>>,
): APIGatewayProxyResult => {
  logError({
    event: {
      domain: "sql_api",
      action: "agent_request_unavailable",
      code,
      errorType: getSafeErrorType(error),
      message: getErrorMessage(error).slice(0, MAX_SQL_POLICY_LOG_MESSAGE_CHARS),
    },
    error,
    dependencies,
  });

  return json(
    500,
    buildErrorEnvelope(
      details,
      [],
      instructions,
      code,
      RETRYABLE_ERROR_MESSAGE,
    ),
  );
};

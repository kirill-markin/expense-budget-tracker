/**
 * Execute API route logic with consistent error mapping and structured logging.
 *
 * Validation failures are returned as-is. Unexpected failures are logged through
 * the server logger and mapped to the route's configured internal error response.
 */
import { ApiRouteError, toErrorResponse } from "@/server/api/errors";
import { logApiFailure, reportApiFailure } from "@/server/logger";
import { ACTIVE_WORKSPACE_RELOAD_MESSAGE, WorkspaceAccessError } from "@/server/workspaceErrors";

type RouteContext = Readonly<{
  route: string;
  method: string;
  internalErrorMessage: string;
}>;

/**
 * Run an API route action and translate route errors or unexpected failures
 * into a plain Response.
 */
export const handleRoute = async (
  context: RouteContext,
  run: () => Promise<Response>,
): Promise<Response> => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ApiRouteError) {
      if (error.status === 500) reportApiFailure({ error });
      return toErrorResponse(error);
    }

    if (error instanceof WorkspaceAccessError) {
      return new Response(ACTIVE_WORKSPACE_RELOAD_MESSAGE, { status: 409 });
    }

    const originalError = error instanceof Error ? error : null;
    logApiFailure({
      route: context.route,
      method: context.method,
      message: originalError === null ? String(error) : originalError.message,
      error: originalError,
    });
    return new Response(context.internalErrorMessage, { status: 500 });
  }
};

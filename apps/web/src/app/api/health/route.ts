/**
 * Readiness endpoint.
 *
 * Returns success only when the web process can reach Postgres with the current
 * app role credentials.
 */
import { getPool } from "../../../server/db";
import { logApiFailure } from "../../../server/logger";

export const GET = async (): Promise<Response> => {
  try {
    await getPool().query("SELECT 1");
    return Response.json({ status: "ok" });
  } catch (error) {
    const originalError = error instanceof Error ? error : null;
    logApiFailure({
      route: "/api/health",
      method: "GET",
      message: originalError === null ? String(error) : originalError.message,
      error: originalError,
    });
    return Response.json({ status: "error" }, { status: 503 });
  }
};

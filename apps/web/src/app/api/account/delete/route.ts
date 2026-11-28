import { z } from "zod";

import { ACCOUNT_DELETION_PATH, AUTH_TIME_HEADER, hasRecentSignIn } from "@/lib/accountDeletion";
import { isDemoModeFromRequest } from "@/lib/demoMode";
import { isAccountDeletionMigrationPending } from "@/server/accountDeletionStore";
import { ApiRouteError, createBadRequestError } from "@/server/api/errors";
import { handleRoute } from "@/server/api/handleRoute";
import { parseJsonBody } from "@/server/api/validation";
import { getConfiguredAuthMode } from "@/server/authMode";
import { setAccountDeletionReceiptCookies } from "@/server/cookies";
import { withUserOnlyContext } from "@/server/db";
import { extractUserEmailFromHeaders, extractUserId } from "@/server/userId";

const bodySchema = z.object({
  confirmEmail: z.string().trim().min(1).max(320),
  confirmSubject: z.string().min(1).max(255),
}).strict();

export const POST = async (request: Request): Promise<Response> =>
  handleRoute(
    { route: ACCOUNT_DELETION_PATH, method: "POST", internalErrorMessage: "Account deletion request failed" },
    async (): Promise<Response> => {
      if (getConfiguredAuthMode(process.env) !== "cognito" || isDemoModeFromRequest(request)) {
        throw new ApiRouteError(403, "Account deletion is available in the hosted app");
      }
      if (request.headers.get("x-user-email-verified") !== "true") {
        throw new ApiRouteError(401, "A verified account session is required");
      }
      if (!hasRecentSignIn(request.headers.get(AUTH_TIME_HEADER), Date.now())) {
        throw new ApiRouteError(428, "Sign in again before deleting the account");
      }

      const userId = extractUserId(request);
      const email = extractUserEmailFromHeaders(request.headers);
      const body = await parseJsonBody(request, bodySchema);
      if (body.confirmSubject !== userId) {
        throw new ApiRouteError(428, "Sign in again before deleting the account");
      }
      if (body.confirmEmail.toLowerCase() !== email.toLowerCase()) {
        throw createBadRequestError("Confirmation email does not match the signed-in account");
      }

      try {
        await withUserOnlyContext(userId, async (runQuery): Promise<void> => {
          await runQuery("SET LOCAL lock_timeout = '5s'", []);
          const result = await runQuery("SELECT auth.request_current_account_deletion() AS status", []);
          if (result.rows[0]?.status === "identity_unavailable") {
            throw new ApiRouteError(409, "Hosted account could not be verified");
          }
          if (result.rows[0]?.status !== "accepted") {
            throw new Error("Account deletion did not return an accepted request");
          }
        });
      } catch (error) {
        if (isAccountDeletionMigrationPending(error)) {
          throw new ApiRouteError(503, "Account deletion is temporarily unavailable");
        }
        if (error instanceof Error && "code" in error && error.code === "P0093") {
          throw new ApiRouteError(422, "A workspace contains private data from a former member");
        }
        throw error;
      }

      const headers = new Headers({ "Cache-Control": "no-store" });
      setAccountDeletionReceiptCookies(headers);
      return Response.json({ accepted: true }, { status: 202, headers });
    },
  );

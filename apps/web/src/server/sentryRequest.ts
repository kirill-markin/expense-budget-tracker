import { getSentryRouteTemplate, isSentryUserId } from "@expense-budget-tracker/sentry-policy";
import type { Instrumentation } from "next";

import { captureRequestError } from "./sentry";
import { USER_ID_HEADER } from "./userId";

export const captureNextWebRequestError: Instrumentation.onRequestError = (error, request, context) => {
  const routePath = getSentryRouteTemplate(context.routePath);
  const authMode = process.env.AUTH_MODE;
  const { routerKind, routeType, revalidateReason } = context;
  // Next applies Proxy's header overrides before dispatching matched routes.
  // On-demand revalidation, framework fallback pages, and proxy failures can
  // still see incoming headers that did not go through identity forwarding.
  const forwardedId = (authMode === "cognito" || authMode === "proxy_jwt")
    && revalidateReason !== "on-demand"
    && routerKind === "App Router" && (routeType === "route" || routeType === "render" || routeType === "action")
    && routePath !== undefined && routePath !== "/_not-found"
    ? request.headers[USER_ID_HEADER]
    : undefined;
  const userId = typeof forwardedId === "string" && isSentryUserId(forwardedId) ? forwardedId : undefined;
  captureRequestError(error, request.method, context, routePath, userId);
};

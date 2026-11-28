import type { APIGatewayProxyEvent } from "aws-lambda";
import {
  buildAgentDiscoveryEnvelope,
  type AgentOnboarding,
} from "@expense-budget-tracker/agent-shared/discovery";
import type { UserIdentity } from "../db.js";
import { getNentafMcpRuntimeConfig } from "../mcp/config.js";
import type { AuthenticatedContext, JsonBody, MachineApiDependencies, MachineRouteContext } from "./types.js";

const trimTrailingSlash = (value: string): string =>
  value.endsWith("/") ? value.slice(0, -1) : value;

const inferOrigin = (event: APIGatewayProxyEvent): string => {
  const host = event.headers.Host ?? event.headers.host ?? "api.example.com";
  const forwardedProto = event.headers["X-Forwarded-Proto"] ?? event.headers["x-forwarded-proto"] ?? "https";
  return `${forwardedProto}://${host}`;
};

const getNentafApiBaseUrl = (event: APIGatewayProxyEvent): string | undefined => {
  const configured = process.env.NENTAF_PUBLIC_API_BASE_URL;
  return configured && event.requestContext.domainName === new URL(configured).host
    ? trimTrailingSlash(configured)
    : undefined;
};

const getLegacyApiBaseUrl = (event: APIGatewayProxyEvent): string => {
  const configured = process.env.PUBLIC_API_BASE_URL;
  if (configured !== undefined && configured !== "") {
    return trimTrailingSlash(configured);
  }

  return `${trimTrailingSlash(inferOrigin(event))}/v1`;
};

export const getApiBaseUrl = (event: APIGatewayProxyEvent): string =>
  getNentafApiBaseUrl(event) ?? getLegacyApiBaseUrl(event);

const getLegacyAuthBaseUrl = (apiBaseUrl: string): string => {
  const configured = process.env.PUBLIC_AUTH_BASE_URL;
  if (configured !== undefined && configured !== "") {
    return trimTrailingSlash(configured);
  }

  return trimTrailingSlash(apiBaseUrl.replace("//api.", "//auth.").replace(/\/v1$/, ""));
};

const getLegacyMcpUrl = (authBaseUrl: string): string => {
  const authUrl = new URL(authBaseUrl);
  if (!authUrl.hostname.startsWith("auth.")) {
    throw new Error(`Cannot derive MCP URL from auth host ${authUrl.hostname}`);
  }
  authUrl.hostname = `mcp.${authUrl.hostname.slice("auth.".length)}`;
  authUrl.pathname = "/mcp";
  authUrl.search = "";
  authUrl.hash = "";
  return authUrl.toString();
};

type MachineApiEndpoints = Readonly<{ apiBaseUrl: string; authBaseUrl: string; mcpUrl?: string }>;

const getMachineApiEndpoints = (event: APIGatewayProxyEvent): MachineApiEndpoints => {
  const nentafApiBaseUrl = getNentafApiBaseUrl(event);
  if (nentafApiBaseUrl !== undefined) {
    const mcp = getNentafMcpRuntimeConfig();
    if (mcp === undefined) {
      throw new Error("NENTAF_PUBLIC_API_BASE_URL requires NENTAF_OAUTH_ISSUER and NENTAF_OAUTH_RESOURCE");
    }
    return { apiBaseUrl: nentafApiBaseUrl, authBaseUrl: mcp.issuer, mcpUrl: mcp.resource };
  }

  const apiBaseUrl = getLegacyApiBaseUrl(event);
  return { apiBaseUrl, authBaseUrl: getLegacyAuthBaseUrl(apiBaseUrl) };
};

/**
 * The browser app runs on its own hostname, which this service never sees: its
 * callers reach api.<domain>. The onboarding it advertises under proxy_jwt is
 * "create a key in the app", so that origin has to be configured, and there is
 * nothing to fall back to — an inferred one would send the user to a host that
 * may not exist.
 */
const getAppBaseUrl = (): string => {
  const configured = process.env.PUBLIC_APP_BASE_URL;
  if (configured === undefined || configured === "") {
    throw new Error(
      "AUTH_MODE=proxy_jwt requires PUBLIC_APP_BASE_URL to be set to the public origin of the browser app, the only place this mode creates an agent API key",
    );
  }

  return trimTrailingSlash(configured);
};

/**
 * This service authenticates every caller with an ApiKey and never with the
 * edge token, so AUTH_MODE is read here for one reason only: the auth service
 * registers the email OTP routes solely in cognito mode, and advertising them
 * under proxy_jwt sends an agent to a 404. An unset or unrecognized value
 * keeps the email OTP shape, which is what the hosted deployment serves.
 */
const getOnboarding = (authBaseUrl: string): AgentOnboarding =>
  process.env.AUTH_MODE === "proxy_jwt"
    ? { kind: "browser_api_key", appBaseUrl: getAppBaseUrl() }
    : { kind: "email_otp", bootstrapUrl: `${authBaseUrl}/api/agent/send-code` };

export const buildDiscoveryEnvelope = (event: APIGatewayProxyEvent): Readonly<Record<string, unknown>> => {
  const { apiBaseUrl, authBaseUrl, mcpUrl } = getMachineApiEndpoints(event);

  return buildAgentDiscoveryEnvelope({
    apiBaseUrl,
    authBaseUrl,
    onboarding: getOnboarding(authBaseUrl),
    mcpUrl: mcpUrl ?? getLegacyMcpUrl(authBaseUrl),
  });
};

// Single source for the machine API routing shapes, so the router and the
// container HTTP adapter can never drift apart.
export const DISCOVERY_PATHS: ReadonlySet<string> = new Set(["/", "/agent"]);

export const SOURCE_DISCOVERY_PATHS: ReadonlySet<string> = new Set(["/openapi.json", "/swagger.json"]);

// The only machine API route with a path parameter. The router matches it and
// the container adapter resolves {workspaceId} from the same pattern.
export const SELECT_WORKSPACE_PATH_PATTERN = /^\/workspaces\/(?<workspaceId>[^/]+)\/select$/u;

export const normalizeRoutePath = (rawPath: string): string => {
  const path = rawPath === "" ? "/" : rawPath;
  if (path === "/v1" || path === "/v1/") {
    return "/";
  }
  return path.startsWith("/v1/") ? path.slice(3) : path;
};

export const normalizePath = (event: APIGatewayProxyEvent): string => normalizeRoutePath(event.path);

export const readJsonBody = (event: APIGatewayProxyEvent): JsonBody | null => {
  if (event.body === null) {
    return null;
  }

  try {
    return JSON.parse(event.body) as JsonBody;
  } catch {
    return null;
  }
};

const getAuthorizerString = (
  event: APIGatewayProxyEvent,
  key: string,
): string => {
  const value = event.requestContext.authorizer?.[key];
  return typeof value === "string" ? value : "";
};

/**
 * Outcome of resolving the caller behind an ApiKey request.
 *
 * `account_disabled` covers both a user whose stored `cognito_enabled` is
 * false and a user whose `users` row no longer exists. The authorizer proves
 * that the presented secret hashed to an unrevoked key row whose LEFT JOINed
 * `users.email` was non-empty, and nothing beyond that:
 * `auth.validate_agent_api_key` returns neither `cognito_enabled` nor
 * `cognito_status`, so account state has to be read from `users` on every
 * request. Authorizer caching is not the reason: the `TokenAuthorizer` in
 * infra/aws/lib/api-gateway.ts sets `resultsCacheTtl` to zero.
 *
 * The missing-row arm is a live refusal rather than dead code, even though
 * agentApiKeyAuth.ts already answers 401 when that email is null, which is
 * what a deleted `users` row returns. The row can be deleted between the
 * authorizer's read and this one, and this read runs under `app.user_id` and
 * the `user_self_access` RLS policy on `users`, so a context that fails to
 * apply returns zero rows. Both must refuse rather than pass. It carries the
 * refused `userId` so the caller can log which account was cut off.
 */
export type AuthenticationOutcome =
  | Readonly<{ outcome: "missing_api_key" }>
  | Readonly<{ outcome: "account_disabled"; userId: string }>
  | Readonly<{ outcome: "authenticated"; authenticated: AuthenticatedContext }>;

/**
 * Resolve the authenticated context for an ApiKey request.
 *
 * The authorizer proves only that an unrevoked key exists for this user; it
 * proves nothing about the account still being active, and nothing about the
 * address being verified. So `cognito_status`, `cognito_enabled` and
 * `email_verified` are all read from the stored `users` row rather than
 * asserted here, and a disabled account is refused. The provisioning upsert
 * downstream never updates the two account-state columns for an existing row,
 * and `email_verified` is carried back unchanged, so a key holder can neither
 * re-enable an account an operator disabled nor raise the flag the MCP
 * access-token gate reads.
 */
export const resolveAuthenticatedContext = async (
  event: APIGatewayProxyEvent,
  loadStoredIdentity: (userId: string) => Promise<UserIdentity | null>,
): Promise<AuthenticationOutcome> => {
  const userId = getAuthorizerString(event, "userId");
  const email = getAuthorizerString(event, "email");

  if (userId === "" || email === "") {
    return { outcome: "missing_api_key" };
  }

  const storedIdentity = await loadStoredIdentity(userId);
  if (storedIdentity === null || !storedIdentity.cognitoEnabled) {
    return { outcome: "account_disabled", userId };
  }

  return {
    outcome: "authenticated",
    authenticated: {
      identity: {
        userId,
        email,
        emailVerified: storedIdentity.emailVerified,
        cognitoStatus: storedIdentity.cognitoStatus,
        cognitoEnabled: storedIdentity.cognitoEnabled,
      },
      connectionId: getAuthorizerString(event, "connectionId"),
      label: getAuthorizerString(event, "label"),
      createdAt: getAuthorizerString(event, "createdAt"),
      lastUsedAt: getAuthorizerString(event, "lastUsedAt") || null,
    },
  };
};

export const createMachineRouteContext = (
  event: APIGatewayProxyEvent,
  dependencies: MachineApiDependencies,
  authenticated: AuthenticatedContext,
): MachineRouteContext => {
  const { apiBaseUrl, authBaseUrl } = getMachineApiEndpoints(event);
  return { event, dependencies, authenticated, apiBaseUrl, authBaseUrl };
};

import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { NextRequest } from "next/server";
import { getJwtVerifier } from "@/server/cognitoAuth";
import { proxy } from "@/proxy";
import { POST as logout } from "./logout/route";
import { POST as refresh } from "./refresh/route";

const origin = "https://app.example.com";
const userPoolId = "us-east-1_WebTest";
const issuer = `https://cognito-idp.us-east-1.amazonaws.com/${userPoolId}`;
const originalClient = "defaultclient";
const localizedClient = "ptbrclient";
const localizedPrefix = `ebt-cognito-v1:${localizedClient}:`;

Object.assign(process.env, {
  AUTH_MODE: "cognito",
  AUTH_DOMAIN: "auth.example.com",
  COOKIE_DOMAIN: ".example.com",
  CORS_ORIGIN: origin,
  COGNITO_REGION: "us-east-1",
  COGNITO_USER_POOL_ID: userPoolId,
  COGNITO_CLIENT_ID: originalClient,
  COGNITO_LOCALIZED_CLIENT_IDS: JSON.stringify({ "pt-BR": localizedClient }),
});

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const { n, e } = publicKey.export({ format: "jwk" });
assert.ok(n && e);
getJwtVerifier().cacheJwks({ keys: [{ kty: "RSA", n, e, kid: "test-key", alg: "RS256", use: "sig" }] }, userPoolId);

const signCognitoToken = (aud: string, expiryOffset: number, tokenUse: "id" | "access"): string => {
  const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", kid: "test-key" });
  const payload = encode({
    iss: issuer, aud, token_use: tokenUse, sub: "test-user", email: "user@example.com", email_verified: true,
    exp: Math.floor(Date.now() / 1000) + expiryOffset,
  });
  const signedInput = `${header}.${payload}`;
  return `${signedInput}.${sign("RSA-SHA256", Buffer.from(signedInput), privateKey).toString("base64url")}`;
};

const csrfToken = "a".repeat(64);
const request = (path: string, method: string, cookie: string): NextRequest =>
  new NextRequest(`${origin}${path}`, {
    method,
    headers: {
      cookie: `${cookie}; __Host-csrf=${csrfToken}`,
      origin,
      "x-csrf-token": csrfToken,
    },
  });

test("web proxy verifies configured Cognito ID tokens and refreshes a localized expired session inline", async (t) => {
  const path = "/api/workspaces/bootstrap";
  let fresh = signCognitoToken(localizedClient, 600, "id");
  const fetchMock = t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, options?: RequestInit) => {
    assert.equal(new Headers(options?.headers).get("X-Amz-Target"), "AWSCognitoIdentityProviderService.GetTokensFromRefreshToken");
    assert.deepEqual(JSON.parse(String(options?.body)), { ClientId: localizedClient, RefreshToken: "previous" });
    return Response.json({ AuthenticationResult: { IdToken: fresh, RefreshToken: "rotated" } });
  });

  for (const aud of [originalClient, localizedClient]) {
    const accepted = await proxy(request(path, "GET", `session=${signCognitoToken(aud, 600, "id")}`));
    assert.equal(accepted.headers.get("x-middleware-request-x-user-id"), "test-user");
  }
  const unknown = await proxy(request(path, "GET", `session=${signCognitoToken("unlistedclient", 600, "id")}`));
  assert.equal(unknown.status, 307);
  const expired = signCognitoToken(localizedClient, -60, "id");
  const refreshCookie = encodeURIComponent(localizedPrefix + "previous");
  const foreignExpired = signCognitoToken("unlistedclient", -60, "id");
  const accessExpired = signCognitoToken(localizedClient, -60, "access");
  assert.equal((await proxy(request(path, "GET", `session=${accessExpired}; refresh=${refreshCookie}`))).status, 307);
  assert.equal((await proxy(request(path, "GET", `session=${foreignExpired}; refresh=${refreshCookie}`))).status, 307);
  assert.equal((await proxy(request(path, "GET", `session=${expired}; refresh=previous`))).status, 307);
  assert.equal(fetchMock.mock.callCount(), 0);

  const cookies = `session=${expired}; refresh=${refreshCookie}`;
  const refreshed = await proxy(request(path, "GET", cookies));
  assert.equal(refreshed.headers.get("x-middleware-request-x-user-id"), "test-user");
  assert.ok(refreshed.headers.getSetCookie().some((cookie) => cookie.startsWith(`refresh=${encodeURIComponent(localizedPrefix + "rotated")};`)));
  const bootstrap = await proxy(request("/", "GET", cookies));
  const bootstrapLocation = bootstrap.headers.get("location");
  assert.ok(bootstrapLocation);
  assert.match(bootstrapLocation, /\/api\/workspaces\/bootstrap/u);
  const bootstrapCookies = bootstrap.headers.getSetCookie();
  assert.ok(bootstrapCookies.some((cookie) => cookie.startsWith("refresh=")));
  const next = await proxy(new NextRequest(bootstrapLocation, {
    headers: { cookie: bootstrapCookies.map((cookie) => cookie.split(";", 1)[0]).join("; ") },
  }));
  assert.equal(next.headers.get("x-middleware-request-x-user-id"), "test-user");
  assert.equal(fetchMock.mock.callCount(), 2);

  fresh = signCognitoToken(originalClient, 600, "id");
  assert.equal((await proxy(request(path, "GET", cookies))).status, 307);
  assert.equal(fetchMock.mock.callCount(), 3);
});

test("web refresh and logout route each client's cookie and reject unconfigured client IDs", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, options?: RequestInit) => {
    const target = new Headers(options?.headers).get("X-Amz-Target");
    return target?.endsWith(".RevokeToken")
      ? Response.json({})
      : Response.json({ AuthenticationResult: { IdToken: "fresh", RefreshToken: "rotated" } });
  });

  const refreshPath = "/api/auth/refresh";
  const denied = await proxy(new NextRequest(`${origin}${refreshPath}`, { method: "POST" }));
  assert.equal(denied.status, 403);
  for (const [clientId, prefix] of [[originalClient, ""], [localizedClient, localizedPrefix]]) {
    const cookie = `refresh=${encodeURIComponent(prefix + "old")}`;
    const sessionCookie = prefix === "" ? "" : `; session=${signCognitoToken(clientId, -60, "id")}`;
    const refreshRequest = request(refreshPath, "POST", cookie + sessionCookie);
    const gate = await proxy(refreshRequest);
    assert.equal(gate.headers.get("x-middleware-next"), "1");
    const response = await refresh(refreshRequest);
    assert.equal(response.status, 200);
    assert.ok(response.headers.getSetCookie().some((cookie) => cookie.startsWith(`refresh=${encodeURIComponent(prefix + "rotated")};`)));
    const logoutResponse = await logout(request("/api/auth/logout", "POST", `refresh=${encodeURIComponent(prefix + "rotated")}`));
    assert.equal(logoutResponse.status, 200);
    assert.ok(logoutResponse.headers.getSetCookie().some((cookie) => cookie.startsWith("refresh=;")));

    const [refreshCall, revokeCall] = fetchMock.mock.calls.slice(-2);
    assert.equal(new Headers(refreshCall.arguments[1]?.headers).get("X-Amz-Target"), "AWSCognitoIdentityProviderService.GetTokensFromRefreshToken");
    assert.equal(new Headers(revokeCall.arguments[1]?.headers).get("X-Amz-Target"), "AWSCognitoIdentityProviderService.RevokeToken");
    assert.deepEqual(JSON.parse(String(refreshCall.arguments[1]?.body)), { ClientId: clientId, RefreshToken: "old" });
    assert.deepEqual(JSON.parse(String(revokeCall.arguments[1]?.body)), { ClientId: clientId, Token: "rotated" });
  }

  const unknownCookie = `refresh=${encodeURIComponent("ebt-cognito-v1:unknown:token")}`;
  assert.equal((await refresh(request("/api/auth/refresh", "POST", unknownCookie))).status, 401);
  assert.equal((await logout(request("/api/auth/logout", "POST", unknownCookie))).status, 200);
  assert.equal(fetchMock.mock.callCount(), 4);
});

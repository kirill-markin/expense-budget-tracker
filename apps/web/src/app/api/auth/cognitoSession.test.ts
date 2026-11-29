import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test, { mock } from "node:test";
import { NextRequest } from "next/server";
import { ACCOUNT_DELETION_PATH, ACCOUNT_DELETION_RECEIPT_PATH } from "@/lib/accountDeletion";
import { readBrowserLogoutRedirect } from "@/lib/browserLogout";
import { SENTRY_SESSION_PATH, SENTRY_SESSION_USER_ID_HEADER } from "@/lib/sentrySession";
import { getJwtVerifier } from "@/server/cognitoAuth";
import { ACCOUNT_DELETION_RECEIPT_COOKIE, BROWSER_LOGOUT_COOKIE, BROWSER_SIGN_IN_MARKER_HEADER } from "@/server/cookies";
import type { QueryFn } from "@/server/db/contextRunner";

const origin = "https://app.example.com";
const userPoolId = "us-east-1_WebTest";
const issuer = `https://cognito-idp.us-east-1.amazonaws.com/${userPoolId}`;
const originalClient = "defaultclient";
const localizedClient = "ptbrclient";
const localizedPrefix = `ebt-cognito-v1:${localizedClient}:`;
const deletedUser = "deleted-test-user";

const tombstones = {
  isDeleted: async (subject: string): Promise<boolean> => subject === deletedUser,
};
const deletionQuery = mock.fn(async (sql: string, params: ReadonlyArray<string>) => {
  assert.equal(sql, "SELECT public.is_account_deleted($1) AS deleted");
  assert.equal(params.length, 1);
  return { rows: [{ deleted: await tombstones.isDeleted(params[0]) }] };
});
mock.module("@/server/db/pool", { exports: { query: deletionQuery } });

const loadProxy = async (): Promise<typeof import("@/proxy").proxy> => (await import("@/proxy")).proxy;
const loadRefresh = async (): Promise<typeof import("./refresh/route").POST> => (await import("./refresh/route")).POST;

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

const signCognitoToken = (
  aud: string,
  expiryOffset: number,
  tokenUse: "id" | "access",
  subject?: string | null,
  notBefore?: number,
): string => {
  const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", kid: "test-key" });
  const payload = encode({
    iss: issuer, aud, token_use: tokenUse, sub: subject === null ? undefined : subject ?? "test-user",
    email: "user@example.com", email_verified: true, auth_time: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + expiryOffset,
    nbf: notBefore,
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

const issuedAuthCookies = (response: Response): string[] =>
  response.headers.getSetCookie().filter((cookie) => /^(session|refresh|logged_in)=[^;]+;/u.test(cookie));

test("web forwards the incoming sign-in marker without rewriting it during refresh", async (t) => {
  const proxy = await loadProxy();
  const refresh = await loadRefresh();
  const marker = "ab".repeat(16);
  const markerHeader = `x-middleware-request-${BROWSER_SIGN_IN_MARKER_HEADER}`;
  const workspace = "00000000-0000-4000-8000-000000000001";
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, options?: RequestInit) => {
    const body = JSON.parse(String(options?.body)) as Readonly<{ ClientId: string; RefreshToken: string }>;
    assert.equal(body.RefreshToken, "old");
    return Response.json({ AuthenticationResult: { IdToken: signCognitoToken(body.ClientId, 600, "id") } });
  });
  const markerCookie = (response: Response): string | undefined =>
    response.headers.getSetCookie().find((cookie) => cookie.startsWith("logged_in="));
  for (const [clientId, prefix] of [[originalClient, ""], [localizedClient, localizedPrefix]]) {
    const live = signCognitoToken(clientId, 600, "id");
    const expired = signCognitoToken(clientId, -60, "id");
    const sessionCookies = `workspace=${workspace}; refresh=${encodeURIComponent(prefix + "old")}`;
    for (const [value, forwarded] of [[marker, marker], ["1", "1"], ["invalid", null], [null, null]] as const) {
      const cookies = value === null ? sessionCookies : `${sessionCookies}; logged_in=${value}`;
      const liveRequest = request("/", "GET", `${cookies}; session=${live}`);
      liveRequest.headers.set(BROWSER_SIGN_IN_MARKER_HEADER, "spoofed");
      const accepted = await proxy(liveRequest);
      assert.equal(accepted.headers.get("x-middleware-request-x-user-id"), "test-user");
      assert.equal(accepted.headers.get(markerHeader), forwarded);
      assert.equal(markerCookie(accepted), undefined);

      const inlineRefresh = await proxy(request("/", "GET", `${cookies}; session=${expired}`));
      assert.equal(inlineRefresh.headers.get("x-middleware-request-x-user-id"), "test-user");
      assert.equal(inlineRefresh.headers.get(markerHeader), forwarded);
      assert.equal(markerCookie(inlineRefresh), undefined);
      assert.ok(issuedAuthCookies(inlineRefresh).some((cookie) => cookie.startsWith("session=")));

      for (const session of [live, expired]) {
        const explicitRefresh = await refresh(request("/api/auth/refresh", "POST", `${cookies}; session=${session}`));
        assert.equal(explicitRefresh.status, 200);
        assert.equal(markerCookie(explicitRefresh), undefined);
        assert.ok(issuedAuthCookies(explicitRefresh).some((cookie) => cookie.startsWith("session=")));
      }
    }
  }
});

test("the Sentry HEAD proof verifies the current Cognito cookie without changing the session", async (t) => {
  const proxy = await loadProxy();
  const oldUser = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const newUser = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const cookies = `logged_in=${"ab".repeat(16)}; refresh=previous`;
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected token exchange"); });
  const probe = async (cookie: string, status: number, expectedUserId: string | null): Promise<void> => {
    const response = await proxy(new NextRequest(origin + SENTRY_SESSION_PATH, {
      method: "HEAD",
      headers: { cookie, "x-user-id": newUser, [SENTRY_SESSION_USER_ID_HEADER]: newUser },
    }));
    assert.equal(response.status, status);
    assert.equal(response.headers.get(SENTRY_SESSION_USER_ID_HEADER), expectedUserId);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("location"), null);
    assert.deepEqual(response.headers.getSetCookie(), []);
    assert.equal(response.body, null);
  };

  const newToken = signCognitoToken(localizedClient, 600, "id", newUser);
  const oldToken = signCognitoToken(originalClient, 600, "id", oldUser);
  await probe(`${cookies}; session=${newToken}`, 204, newUser);
  await probe(`${cookies}; session=${oldToken}`, 204, oldUser);

  const expired = signCognitoToken(originalClient, -60, "id", oldUser);
  await probe(`${cookies}; session=${expired}`, 401, null);
  await probe(`${cookies}; session=invalid`, 401, null);
  await probe(cookies, 401, null);

  const isDeleted = t.mock.method(tombstones, "isDeleted", async () => true);
  await probe(`${cookies}; session=${oldToken}`, 401, null);
  isDeleted.mock.mockImplementation(async () => { throw new Error("Synthetic account availability lookup failure"); });
  await probe(`${cookies}; session=${oldToken}`, 401, null);
  assert.equal(fetch.mock.callCount(), 0);
});

test("web proxy verifies configured Cognito ID tokens and refreshes a localized expired session inline", async (t) => {
  const proxy = await loadProxy();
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
  const missingSubject = signCognitoToken(localizedClient, -60, "id", "");
  const futureNbf = signCognitoToken(localizedClient, -60, "id", "test-user", Math.floor(Date.now() / 1000) + 600);
  assert.equal((await proxy(request(path, "GET", `session=${accessExpired}; refresh=${refreshCookie}`))).status, 307);
  assert.equal((await proxy(request(path, "GET", `session=${foreignExpired}; refresh=${refreshCookie}`))).status, 307);
  assert.equal((await proxy(request(path, "GET", `session=${missingSubject}; refresh=${refreshCookie}`))).status, 307);
  assert.equal((await proxy(request(path, "GET", `session=${futureNbf}; refresh=${refreshCookie}`))).status, 307);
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
  fresh = signCognitoToken(localizedClient, 600, "id", "other-user");
  const wrongSubject = await proxy(request(path, "GET", cookies));
  assert.equal(wrongSubject.status, 307);
  assert.deepEqual(issuedAuthCookies(wrongSubject), []);
  assert.equal(fetchMock.mock.callCount(), 4);
});

test("web refresh and logout route each client's cookie and reject unconfigured client IDs", async (t) => {
  const proxy = await loadProxy();
  const refresh = await loadRefresh();
  const { POST: logout } = await import("./logout/route");
  const fetchMock = t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, options?: RequestInit) => {
    const target = new Headers(options?.headers).get("X-Amz-Target");
    const { ClientId: clientId } = JSON.parse(String(options?.body)) as { ClientId: string };
    return target?.endsWith(".RevokeToken")
      ? Response.json({})
      : Response.json({ AuthenticationResult: { IdToken: signCognitoToken(clientId, 600, "id"), RefreshToken: "rotated" } });
  });

  const refreshPath = "/api/auth/refresh";
  const denied = await proxy(new NextRequest(`${origin}${refreshPath}`, { method: "POST" }));
  assert.equal(denied.status, 403);
  for (const [clientId, prefix] of [[originalClient, ""], [localizedClient, localizedPrefix]]) {
    const cookie = `refresh=${encodeURIComponent(prefix + "old")}`;
    const sessionCookie = prefix === "" ? "" : `; session=${signCognitoToken(clientId, -60, "id")}; ${ACCOUNT_DELETION_RECEIPT_COOKIE}=1`;
    const refreshRequest = request(refreshPath, "POST", cookie + sessionCookie);
    const gate = await proxy(refreshRequest);
    assert.equal(gate.headers.get("x-middleware-next"), "1");
    const response = await refresh(refreshRequest);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(deletionQuery.mock.calls.at(-1)?.arguments[1], ["test-user"]);
    assert.ok(response.headers.getSetCookie().some((cookie) => cookie.startsWith(`refresh=${encodeURIComponent(prefix + "rotated")};`)));
    if (prefix !== "") {
      assert.ok(response.headers.getSetCookie().some((cookie) =>
        cookie.startsWith(`${ACCOUNT_DELETION_RECEIPT_COOKIE}=;`) && cookie.includes("Max-Age=0")));
    }
    const logoutResponse = await logout(request(
      "/api/auth/logout", "POST", `refresh=${encodeURIComponent(prefix + "rotated")}; logged_in=${"ab".repeat(16)}`,
    ));
    assert.equal(logoutResponse.status, 200);
    const logoutCookies = logoutResponse.headers.getSetCookie();
    assert.ok(logoutCookies.some((cookie) => cookie.startsWith("refresh=;")));
    assert.ok(logoutCookies.some((cookie) => cookie.startsWith("logged_in=;") && cookie.includes("Max-Age=0")));
    assert.ok(logoutCookies.every((cookie) => !cookie.startsWith(`${ACCOUNT_DELETION_RECEIPT_COOKIE}=`)));

    const [refreshCall, revokeCall] = fetchMock.mock.calls.slice(-2);
    assert.equal(new Headers(refreshCall.arguments[1]?.headers).get("X-Amz-Target"), "AWSCognitoIdentityProviderService.GetTokensFromRefreshToken");
    assert.equal(new Headers(revokeCall.arguments[1]?.headers).get("X-Amz-Target"), "AWSCognitoIdentityProviderService.RevokeToken");
    assert.deepEqual(JSON.parse(String(refreshCall.arguments[1]?.body)), { ClientId: clientId, RefreshToken: "old" });
    assert.deepEqual(JSON.parse(String(revokeCall.arguments[1]?.body)), { ClientId: clientId, Token: "rotated" });
  }

  const taggedOnly = await refresh(request(refreshPath, "POST", `refresh=${encodeURIComponent(localizedPrefix + "old")}`));
  assert.equal(taggedOnly.status, 200);
  assert.deepEqual(JSON.parse(String(fetchMock.mock.calls.at(-1)?.arguments[1]?.body)), { ClientId: localizedClient, RefreshToken: "old" });

  const unknownCookie = `refresh=${encodeURIComponent("ebt-cognito-v1:unknown:token")}`;
  assert.equal((await refresh(request("/api/auth/refresh", "POST", unknownCookie))).status, 401);
  const markedLogout = await logout(request("/api/auth/logout", "POST", `${unknownCookie}; ${ACCOUNT_DELETION_RECEIPT_COOKIE}=1`));
  assert.equal(markedLogout.status, 200);
  assert.ok(markedLogout.headers.getSetCookie().some((cookie) =>
    cookie.startsWith(`${ACCOUNT_DELETION_RECEIPT_COOKIE}=;`) && cookie.includes("Max-Age=0")));
  assert.equal(fetchMock.mock.callCount(), 5);
});

test("logout returns a configured fresh-login URL and keeps dormant legacy tabs on that flow", async (t) => {
  const proxy = await loadProxy();
  const { POST: logout } = await import("./logout/route");
  const logoutTime = Date.now();
  const clock = t.mock.method(Date, "now", () => logoutTime);
  const session = signCognitoToken(originalClient, 600, "id");
  const workspace = "00000000-0000-4000-8000-000000000001";
  for (const [postQuery, oldPage, action, continuation] of [
    ["", "/", "logout", "/?signed-out=1"],
    ["?delete-account=1", "/settings?delete-account=1", "delete-account", "/settings?delete-account=1"],
  ]) {
    const logoutRequest = request(`/api/auth/logout${postQuery}`, "POST", `session=${session}; app_locale=pt-BR`);
    const gate = await proxy(logoutRequest);
    assert.equal(gate.headers.get("x-middleware-next"), "1");

    const internalRequest = new NextRequest(`http://internal.invalid/api/auth/logout${postQuery}`, {
      method: "POST",
      headers: logoutRequest.headers,
    });
    const response = await logout(internalRequest);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const redirect = new URL(await readBrowserLogoutRedirect(response, continuation));
    assert.equal(redirect.origin, "https://auth.example.com");
    assert.equal(redirect.pathname, "/login");
    assert.equal(redirect.searchParams.get("redirect_uri"), origin + continuation);
    assert.equal(redirect.searchParams.get("lang"), "pt-BR");
    assert.ok(response.headers.getSetCookie().some((cookie) => cookie.startsWith("session=;")
      && cookie.includes("Domain=.example.com")));
    assert.ok(response.headers.getSetCookie().includes(
      `${BROWSER_LOGOUT_COOKIE}=${action}; Path=/; Max-Age=34560000; HttpOnly; Secure; SameSite=Lax`,
    ));

    clock.mock.mockImplementation(() => logoutTime + 180_000);
    for (const path of [oldPage, "/transactions"]) {
      const cachedTab = new NextRequest(origin + path, {
        headers: { cookie: `${BROWSER_LOGOUT_COOKIE}=${action}; app_locale=pt-BR` },
      });
      const legacyResponse = await proxy(cachedTab);
      assert.equal(legacyResponse.status, 307);
      assert.equal(legacyResponse.headers.get("location"), redirect.href);
      assert.ok(legacyResponse.headers.getSetCookie().every((cookie) => !cookie.startsWith(`${BROWSER_LOGOUT_COOKIE}=`)));
    }

    const afterOtp = await proxy(request(
      continuation, "GET",
      `${BROWSER_LOGOUT_COOKIE}=${action}; session=${session}; workspace=${workspace}; logged_in=${"a".repeat(32)}`,
    ));
    assert.equal(afterOtp.headers.get("x-middleware-next"), "1");
    assert.equal(afterOtp.headers.get("x-middleware-request-x-user-id"), "test-user");
    assert.equal(afterOtp.headers.get("x-middleware-request-x-workspace-id"), workspace);
    assert.equal(afterOtp.headers.get("location"), null);
    assert.ok(afterOtp.headers.getSetCookie().includes(
      `${BROWSER_LOGOUT_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
    ));
    clock.mock.mockImplementation(() => logoutTime);
  }
  const ordinary = await proxy(new NextRequest(`${origin}/transactions`));
  assert.equal(new URL(ordinary.headers.get("location")!).searchParams.get("redirect_uri"), `${origin}/transactions`);
});

test("logout accepts the old web task's success response during rolling deployment", async () => {
  for (const path of ["/?signed-out=1", "/settings?delete-account=1"]) {
    assert.equal(await readBrowserLogoutRedirect(Response.json({ ok: true }), path), path);
  }
  await assert.rejects(readBrowserLogoutRedirect(Response.json({ ok: false }), "/?signed-out=1"));
  await assert.rejects(readBrowserLogoutRedirect(Response.json({ ok: true, redirectTo: null }), "/?signed-out=1"));
});

test("explicit refresh verifies the replacement signature and binds the subject and client", async (t) => {
  const refresh = await loadRefresh();
  const path = "/api/auth/refresh";
  const expired = signCognitoToken(localizedClient, -60, "id");
  const tagged = `refresh=${encodeURIComponent(localizedPrefix + "old")}`;
  let replacement = "";
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ AuthenticationResult: { IdToken: replacement, RefreshToken: "rotated" } }));

  const wrongRefreshClient = await refresh(request(path, "POST", `session=${expired}; refresh=old`));
  assert.equal(wrongRefreshClient.status, 401);
  const invalidSession = await refresh(request(path, "POST", `session=invalid; ${tagged}`));
  assert.equal(invalidSession.status, 401);
  assert.equal(fetchMock.mock.callCount(), 0);

  const signed = signCognitoToken(localizedClient, 600, "id");
  const [header, payload, signature] = signed.split(".");
  const invalidSignature = Buffer.alloc(Buffer.from(signature, "base64url").length).toString("base64url");
  for (const token of [
    `${header}.${payload}.${invalidSignature}`,
    signCognitoToken(localizedClient, -60, "id"),
    signCognitoToken(localizedClient, 600, "id", "other-user"),
    signCognitoToken(originalClient, 600, "id"),
  ]) {
    replacement = token;
    const denied = await refresh(request(path, "POST", `session=${expired}; ${tagged}`));
    assert.equal(denied.status, 401);
    assert.deepEqual(issuedAuthCookies(denied), []);
  }
  replacement = signCognitoToken(originalClient, 600, "id");
  const deniedWithoutSession = await refresh(request(path, "POST", tagged));
  assert.equal(deniedWithoutSession.status, 401);
  assert.deepEqual(issuedAuthCookies(deniedWithoutSession), []);
});

test("explicit refresh applies the tombstone lookup to the verified replacement before setting cookies", async (t) => {
  const refresh = await loadRefresh();
  const path = "/api/auth/refresh";
  let subject = "test-user";
  const fresh = (): string => signCognitoToken(originalClient, 600, "id", subject);
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ AuthenticationResult: { IdToken: fresh(), RefreshToken: "rotated" } }));

  const receiptCookie = `${ACCOUNT_DELETION_RECEIPT_COOKIE}=1`;
  const marked = await refresh(request(path, "POST", `refresh=old; ${receiptCookie}`));
  assert.equal(marked.status, 401);
  assert.deepEqual(issuedAuthCookies(marked), []);

  const staleDeleted = signCognitoToken(originalClient, -60, "id", deletedUser);
  const rejectedBeforeExchange = await refresh(request(path, "POST", `refresh=old; session=${staleDeleted}`));
  assert.equal(rejectedBeforeExchange.status, 401);
  assert.deepEqual(issuedAuthCookies(rejectedBeforeExchange), []);
  assert.equal(fetchMock.mock.callCount(), 0);

  subject = deletedUser;
  const rejectedAfterExchange = await refresh(request(path, "POST", "refresh=old; workspace=previous"));
  assert.equal(rejectedAfterExchange.status, 401);
  assert.deepEqual(deletionQuery.mock.calls.at(-1)?.arguments[1], [deletedUser]);
  assert.deepEqual(issuedAuthCookies(rejectedAfterExchange), []);
  assert.ok(rejectedAfterExchange.headers.getSetCookie().some((cookie) => cookie.startsWith(`${receiptCookie};`)));
  assert.ok(rejectedAfterExchange.headers.getSetCookie().some((cookie) => cookie.startsWith("workspace=;")));

  subject = "test-user";
  let sqlState = "42883";
  t.mock.method(tombstones, "isDeleted", async () => {
    throw Object.assign(new Error("Synthetic account-deletion lookup failure"), { code: sqlState });
  });
  const duringRollout = await refresh(request(path, "POST", "refresh=old"));
  assert.equal(duringRollout.status, 200);
  assert.ok(issuedAuthCookies(duringRollout).some((cookie) => cookie.startsWith("session=")));

  sqlState = "42501";
  const dbFailure = await refresh(request(path, "POST", "refresh=old"));
  assert.equal(dbFailure.status, 503);
  assert.equal(dbFailure.headers.get("cache-control"), "no-store");
  assert.deepEqual(dbFailure.headers.getSetCookie(), []);
});

test("stale sessions can reauthenticate for deletion only while the subject is active, without a token exchange", async (t) => {
  const proxy = await loadProxy();
  const reauth = "/api/auth/logout?delete-account=1";
  const expired = signCognitoToken(localizedClient, -60, "id");
  const expiredDeleted = signCognitoToken(localizedClient, -60, "id", deletedUser);
  const tagged = `refresh=${encodeURIComponent(localizedPrefix + "old")}`;
  const fetchMock = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Deletion paths must never exchange tokens");
  });

  const activeCookies = `session=${expired}; ${tagged}`;
  const allowed = await proxy(request(reauth, "POST", activeCookies));
  assert.equal(allowed.headers.get("x-middleware-next"), "1");
  assert.equal(allowed.headers.get("x-middleware-request-x-user-id"), null);
  assert.deepEqual(issuedAuthCookies(allowed), []);
  const mustSignIn = await proxy(request(ACCOUNT_DELETION_PATH, "POST", activeCookies));
  assert.equal(mustSignIn.status, 428);
  assert.deepEqual(issuedAuthCookies(mustSignIn), []);

  const deletedCookies = `session=${expiredDeleted}; ${tagged}`;
  for (const path of [reauth, ACCOUNT_DELETION_PATH]) {
    const denied = await proxy(request(path, "POST", deletedCookies));
    assert.equal(denied.status, 410);
    assert.deepEqual(issuedAuthCookies(denied), []);
    assert.ok(denied.headers.getSetCookie().some((cookie) => cookie.startsWith(`${ACCOUNT_DELETION_RECEIPT_COOKIE}=1;`)));
  }
  const navigated = await proxy(request("/settings", "GET", deletedCookies));
  assert.equal(navigated.status, 303);
  assert.equal(navigated.headers.get("location"), `${origin}${ACCOUNT_DELETION_RECEIPT_PATH}`);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("account deletion requires the confirmation subject to match the signed session", async (t) => {
  const deleteQuery = t.mock.fn<QueryFn>(async (sql) => ({
    rows: sql.startsWith("SELECT") ? [{ status: "accepted" }] : [],
    command: sql.startsWith("SELECT") ? "SELECT" : "SET",
    rowCount: 0,
    oid: 0,
    fields: [],
  }));
  const withUserOnlyContext = t.mock.fn(async <T>(userId: string, callback: (query: QueryFn) => Promise<T>): Promise<T> => {
    assert.equal(userId, "current-user");
    return callback(deleteQuery);
  });
  t.mock.module("@/server/db", { exports: { withUserOnlyContext } });
  const proxy = await loadProxy();
  const { POST } = await import("../account/delete/route");
  const send = async (session: string, confirmation: Record<string, string | number>): Promise<Response> => {
    const path = `${origin}${ACCOUNT_DELETION_PATH}`;
    const browserRequest = new NextRequest(path, {
      method: "POST",
      headers: {
        cookie: `session=${session}; __Host-csrf=${csrfToken}`,
        "content-type": "application/json",
        origin,
        "x-csrf-token": csrfToken,
        "x-user-id": "previous-user",
      },
      body: JSON.stringify(confirmation),
    });
    const forwarded = await proxy(browserRequest);
    const overrides = forwarded.headers.get("x-middleware-override-headers");
    if (overrides === null) return forwarded;
    const headers = new Headers();
    for (const name of overrides.split(",")) {
      const value = forwarded.headers.get(`x-middleware-request-${name}`);
      if (value !== null) headers.set(name, value);
    }
    return POST(new Request(browserRequest, { headers }));
  };

  const confirmEmail = "user@example.com";
  const session = signCognitoToken(originalClient, 600, "id", "current-user");
  const previousSession = signCognitoToken(originalClient, 600, "id", "previous-user");
  const previousPage = await proxy(request("/settings", "GET", `session=${previousSession}; workspace=00000000-0000-4000-8000-000000000001`));
  const previousSubject = previousPage.headers.get("x-middleware-request-x-user-id");
  assert.equal(previousSubject, "previous-user");
  assert.equal(previousPage.headers.get("x-middleware-request-x-user-email"), confirmEmail);

  const stale = await send(session, { confirmEmail, confirmSubject: previousSubject });
  assert.equal(stale.status, 428);
  assert.deepEqual(stale.headers.getSetCookie(), []);
  assert.equal((await send(session, { confirmEmail })).status, 400);
  assert.equal((await send(session, { confirmEmail, confirmSubject: 123 })).status, 400);
  const missingSubject = await send(signCognitoToken(originalClient, 600, "id", null), {
    confirmEmail, confirmSubject: "current-user",
  });
  assert.equal(missingSubject.status, 428);
  assert.equal(withUserOnlyContext.mock.callCount(), 0);
  assert.equal(deleteQuery.mock.callCount(), 0);

  const accepted = await send(session, { confirmEmail: " USER@example.com ", confirmSubject: "current-user" });
  assert.equal(accepted.status, 202);
  assert.equal(accepted.headers.get("cache-control"), "no-store");
  assert.ok(accepted.headers.getSetCookie().some((cookie) => cookie.startsWith(`${ACCOUNT_DELETION_RECEIPT_COOKIE}=1;`)
    && !cookie.includes("Domain=")));
  assert.ok(accepted.headers.getSetCookie().some((cookie) => cookie.startsWith(`${BROWSER_LOGOUT_COOKIE}=logout;`)
    && !cookie.includes("Domain=")));
  assert.equal(withUserOnlyContext.mock.callCount(), 1);
  assert.deepEqual(deleteQuery.mock.calls.map((call) => call.arguments[0]), [
    "SET LOCAL lock_timeout = '5s'",
    "SELECT auth.request_current_account_deletion() AS status",
  ]);
});

/**
 * The Cognito gate end to end with a locally signed ID token: the verifier gets
 * the test key through `cacheJwks`, so verification itself is real. A separate
 * file from proxy.test.ts because the admin config is cached per process.
 */
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { mock, test } from "node:test";
import { NextRequest } from "next/server";

import { createAdminProxy } from "./proxy";
import { getJwtVerifier } from "./server/cognitoAuth";
import { getAdminConfig } from "./server/config";
import { ADMIN_EMAIL_HEADER } from "./server/identity";

const REGION = "us-east-1";
const USER_POOL_ID = "us-east-1_AdminTest";
const CLIENT_ID = "admin-test-client";
const LOCALIZED_CLIENT_ID = "ptbrclient";
const KEY_ID = "admin-test-key";
const ADMIN_EMAIL = "admin@example.com";

Object.assign(process.env, {
  ADMIN_AUTH_MODE: "cognito",
  ADMIN_ORIGIN: "https://admin.example.com",
  ADMIN_EMAILS: ADMIN_EMAIL,
  ANALYTICS_EXCLUDED_EMAILS: "",
  AUTH_DOMAIN: "auth.example.com",
  COOKIE_DOMAIN: ".example.com",
  COGNITO_REGION: REGION,
  COGNITO_USER_POOL_ID: USER_POOL_ID,
  COGNITO_CLIENT_ID: CLIENT_ID,
  COGNITO_LOCALIZED_CLIENT_IDS: JSON.stringify({ "pt-BR": LOCALIZED_CLIENT_ID }),
  DB_USER: "unused",
  DB_PASSWORD: "unused",
  DB_HOST: "unused",
  DB_NAME: "unused",
});

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

const auth = getAdminConfig().auth;
if (auth.mode !== "cognito") {
  throw new Error(`expected ADMIN_AUTH_MODE=cognito in the test config, got ${auth.mode}`);
}
const { n, e } = publicKey.export({ format: "jwk" });
if (n === undefined || e === undefined) {
  throw new Error("the generated RSA public key exported no modulus or exponent");
}
getJwtVerifier(auth).cacheJwks({ keys: [{ kty: "RSA", n, e, kid: KEY_ID, alg: "RS256", use: "sig" }] });

const base64Url = (value: string): string => Buffer.from(value).toString("base64url");

const signIdToken = (sub: string, email: string, audience: string, expiryOffset: number): string => {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", kid: KEY_ID, typ: "JWT" }));
  const payload = base64Url(JSON.stringify({
    sub,
    email,
    email_verified: true,
    token_use: "id",
    aud: audience,
    iss: `https://cognito-idp.${REGION}.amazonaws.com/${USER_POOL_ID}`,
    iat: now,
    exp: now + expiryOffset,
  }));
  const signature = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(privateKey).toString("base64url");
  return `${header}.${payload}.${signature}`;
};

const requestWithSession = (token: string): NextRequest =>
  new NextRequest("https://admin.example.com/users", { headers: { cookie: `session=${token}` } });

const DELETED_SUBJECT = "deleted-admin-sub";

const readDeletionStatus = mock.fn(async (subject: string): Promise<boolean> => subject === DELETED_SUBJECT);
const proxy = createAdminProxy(readDeletionStatus);

test("admits the exact admin email and forwards it unchanged", async () => {
  const response = await proxy(requestWithSession(signIdToken("admin-sub", ADMIN_EMAIL, CLIENT_ID, 600)));

  assert.equal(response.status, 200);
  assert.equal(response.headers.get(`x-middleware-request-${ADMIN_EMAIL_HEADER}`), ADMIN_EMAIL);
  assert.deepEqual(readDeletionStatus.mock.calls.at(-1)?.arguments, ["admin-sub"]);
});

test("clears the session and redirects an allowlisted admin whose subject is deleted", async () => {
  const response = await proxy(requestWithSession(signIdToken(DELETED_SUBJECT, ADMIN_EMAIL, LOCALIZED_CLIENT_ID, 600)));

  assert.equal(response.status, 307);
  assert.equal(response.headers.get("location"), "https://auth.example.com/login?redirect_uri=https%3A%2F%2Fadmin.example.com%2Fusers");
  assert.equal(response.headers.get(`x-middleware-request-${ADMIN_EMAIL_HEADER}`), null);
  assert.ok(response.headers.getSetCookie().some((cookie) => cookie.startsWith("session=;") && cookie.includes("Max-Age=0")));
  assert.ok(response.headers.getSetCookie().some((cookie) => cookie.startsWith("logged_in=;") && cookie.includes("Max-Age=0")));
  assert.deepEqual(readDeletionStatus.mock.calls.at(-1)?.arguments, [DELETED_SUBJECT]);
});

test("fails closed when the deletion-status reader fails", async () => {
  const error = Object.assign(new Error("Deletion status database unavailable"), { code: "42501" });
  const failingProxy = createAdminProxy(async (): Promise<boolean> => {
    throw error;
  });

  await assert.rejects(failingProxy(requestWithSession(signIdToken("admin-sub", ADMIN_EMAIL, CLIENT_ID, 600))), error);
});

test("admits an allowlisted admin during the rollout before migration 0093", async () => {
  const rolloutProxy = createAdminProxy(async (): Promise<boolean> => {
    throw Object.assign(new Error("Deletion status function is undefined"), { code: "42883" });
  });

  const response = await rolloutProxy(requestWithSession(signIdToken("admin-sub", ADMIN_EMAIL, CLIENT_ID, 600)));
  assert.equal(response.headers.get(`x-middleware-request-${ADMIN_EMAIL_HEADER}`), ADMIN_EMAIL);
});

test("forbids a case variant of the admin email and logs the user id, not the email", async () => {
  const logMock = mock.method(console, "log", (): void => {});
  const readsBefore = readDeletionStatus.mock.callCount();
  try {
    const response = await proxy(requestWithSession(signIdToken("variant-sub", "Admin@Example.com", CLIENT_ID, 600)));

    assert.equal(response.status, 403);
    assert.equal(readDeletionStatus.mock.callCount(), readsBefore);
    const lines = logMock.mock.calls.map((call): string => String(call.arguments[0]));
    assert.deepEqual(lines.map((line: string): unknown => JSON.parse(line)), [
      { domain: "admin_auth", action: "forbidden", userId: "variant-sub", path: "/users" },
    ]);
    assert.ok(lines.every((line: string): boolean => !line.toLowerCase().includes(ADMIN_EMAIL)));
  } finally {
    logMock.mock.restore();
  }
});

test("admin refresh leaves the sign-in marker untouched for either Cognito client", async (t) => {
  const marker = "ab".repeat(16);
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, options?: RequestInit) => {
    const body = JSON.parse(String(options?.body)) as Readonly<{ ClientId: string; RefreshToken: string }>;
    assert.equal(body.RefreshToken, "old");
    return Response.json({ AuthenticationResult: { IdToken: signIdToken("admin-sub", ADMIN_EMAIL, body.ClientId, 600) } });
  });
  for (const [clientId, token] of [[CLIENT_ID, "old"], [LOCALIZED_CLIENT_ID, `ebt-cognito-v1:${LOCALIZED_CLIENT_ID}:old`]]) {
    for (const value of [marker, "1", "invalid", null]) {
      const signInCookie = value === null ? "" : `; logged_in=${value}`;
      const makeRequest = (expiry: number): NextRequest => {
        const session = signIdToken("admin-sub", ADMIN_EMAIL, clientId, expiry);
        return new NextRequest("https://admin.example.com/users", {
          headers: { cookie: `session=${session}; refresh=${encodeURIComponent(token)}${signInCookie}` },
        });
      };
      const live = await proxy(makeRequest(600));
      assert.equal(live.headers.get(`x-middleware-request-${ADMIN_EMAIL_HEADER}`), ADMIN_EMAIL);
      assert.deepEqual(live.headers.getSetCookie(), []);
      const expired = await proxy(makeRequest(-60));
      assert.equal(expired.headers.get(`x-middleware-request-${ADMIN_EMAIL_HEADER}`), ADMIN_EMAIL);
      const cookies = expired.headers.getSetCookie();
      assert.ok(cookies.some((cookie) => cookie.startsWith("session=")));
      assert.ok(cookies.every((cookie) => !cookie.startsWith("logged_in=")));
    }
  }
});

test("admin accepts a localized Cognito client and refreshes its cookies while rejecting unconfigured audiences", async (t) => {
  let fresh = signIdToken("admin-sub", ADMIN_EMAIL, LOCALIZED_CLIENT_ID, 600);
  const fetchMock = t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, options?: RequestInit) => {
    assert.equal(new Headers(options?.headers).get("X-Amz-Target"), "AWSCognitoIdentityProviderService.GetTokensFromRefreshToken");
    assert.deepEqual(JSON.parse(String(options?.body)), { ClientId: LOCALIZED_CLIENT_ID, RefreshToken: "old" });
    return Response.json({ AuthenticationResult: { IdToken: fresh, RefreshToken: "rotated" } });
  });

  const direct = await proxy(requestWithSession(fresh));
  assert.equal(direct.headers.get(`x-middleware-request-${ADMIN_EMAIL_HEADER}`), ADMIN_EMAIL);
  const foreign = await proxy(requestWithSession(signIdToken("admin-sub", ADMIN_EMAIL, "unknownclient", 600)));
  assert.equal(foreign.status, 307);
  assert.equal(fetchMock.mock.callCount(), 0);

  const expired = signIdToken("admin-sub", ADMIN_EMAIL, LOCALIZED_CLIENT_ID, -60);
  const refresh = encodeURIComponent(`ebt-cognito-v1:${LOCALIZED_CLIENT_ID}:old`);
  const requestWithRefresh = (session: string, refreshCookie: string): NextRequest =>
    new NextRequest("https://admin.example.com/users", {
      headers: { cookie: `session=${session}; refresh=${refreshCookie}` },
    });
  const foreignExpired = signIdToken("admin-sub", ADMIN_EMAIL, "unknownclient", -60);
  const missingSubject = signIdToken("", ADMIN_EMAIL, LOCALIZED_CLIENT_ID, -60);
  const deletedExpired = signIdToken(DELETED_SUBJECT, ADMIN_EMAIL, LOCALIZED_CLIENT_ID, -60);
  assert.equal((await proxy(requestWithRefresh(foreignExpired, refresh))).status, 307);
  assert.equal((await proxy(requestWithRefresh(missingSubject, refresh))).status, 307);
  assert.equal((await proxy(requestWithRefresh(expired, "old"))).status, 307);
  assert.equal((await proxy(requestWithRefresh(deletedExpired, refresh))).status, 307);
  assert.equal(fetchMock.mock.callCount(), 0);

  const refreshed = await proxy(requestWithRefresh(expired, refresh));
  assert.equal(refreshed.headers.get(`x-middleware-request-${ADMIN_EMAIL_HEADER}`), ADMIN_EMAIL);
  const cookieValue = encodeURIComponent(`ebt-cognito-v1:${LOCALIZED_CLIENT_ID}:rotated`);
  assert.ok(refreshed.headers.getSetCookie().some((cookie) => cookie.startsWith(`refresh=${cookieValue};`)));
  assert.equal(fetchMock.mock.callCount(), 1);
  fresh = signIdToken("admin-sub", ADMIN_EMAIL, CLIENT_ID, 600);
  assert.equal((await proxy(requestWithRefresh(expired, refresh))).status, 307);
  fresh = signIdToken("another-sub", ADMIN_EMAIL, LOCALIZED_CLIENT_ID, 600);
  assert.equal((await proxy(requestWithRefresh(expired, refresh))).status, 307);
  assert.equal(fetchMock.mock.callCount(), 3);

  fresh = signIdToken("admin-sub", ADMIN_EMAIL, LOCALIZED_CLIENT_ID, 600);
  let deletionReads = 0;
  const concurrentDeletionProxy = createAdminProxy(async (subject): Promise<boolean> => {
    assert.equal(subject, "admin-sub");
    deletionReads += 1;
    return deletionReads === 2;
  });
  const deletedDuringRefresh = await concurrentDeletionProxy(requestWithRefresh(expired, refresh));
  assert.equal(deletedDuringRefresh.status, 307);
  assert.equal(deletionReads, 2);
  assert.ok(deletedDuringRefresh.headers.getSetCookie().every((cookie) => cookie.includes("Max-Age=0")));
});

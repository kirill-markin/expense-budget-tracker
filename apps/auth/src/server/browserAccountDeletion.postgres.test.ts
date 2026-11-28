import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import test from "node:test";
import { AdminGetUserCommand, CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { SimpleJwksCache } from "aws-jwt-verify/jwk";
import pg from "pg";
import { createDefaultAuthApp } from "./app.js";
import { getPool } from "./db.js";
import { resetDemoEmailAccessConfigForTests } from "./demoEmailAccess.js";

const migrationDatabaseUrl = process.env.MIGRATION_DATABASE_URL;
const authDatabaseUrl = process.env.AUTH_DATABASE_URL;
const skip = (!migrationDatabaseUrl || !authDatabaseUrl) && process.env.CI !== "true"
  ? "MIGRATION_DATABASE_URL and AUTH_DATABASE_URL are required"
  : false;

const issuer = "https://auth.example.test";
const resource = "https://mcp.example.test/mcp";
const redirectUri = "https://local-client.example.test/callback";
const userPoolId = "us-east-1_BrowserPurgeTest";
const cognitoIssuer = `https://cognito-idp.us-east-1.amazonaws.com/${userPoolId}`;
const defaultClient = "defaultclient";
const localizedClient = "localizedclient";
const demoEmail = "review@example.com";

const acceptPurge = async (owner: pg.Pool, subject: string): Promise<void> => {
  const client = await owner.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE app");
    await client.query("SELECT set_config('app.user_id', $1, true)", [subject]);
    assert.deepEqual((await client.query("SELECT auth.request_current_account_deletion() AS status")).rows, [
      { status: "accepted" },
    ]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

const cookieValue = (response: Response, name: string): string | undefined => {
  const cookie = response.headers.getSetCookie().find((header) => header.startsWith(`${name}=`));
  return cookie?.split(";")[0]?.slice(name.length + 1);
};

const assertNoSharedCookiesIssued = (response: Response): void => {
  for (const name of ["session", "refresh", "logged_in"]) {
    assert.ok(!cookieValue(response, name), `${name} must be absent or cleared`);
  }
};

test("accepted account purges stop browser OTP, review sign-in, session refresh and OAuth consent", { skip }, async (t) => {
  assert.ok(migrationDatabaseUrl && authDatabaseUrl, "Disposable Postgres URLs are required");
  t.mock.property(process, "env", {
    ...process.env,
    AUTH_MODE: "cognito",
    COGNITO_REGION: "us-east-1",
    COGNITO_USER_POOL_ID: userPoolId,
    COGNITO_CLIENT_ID: defaultClient,
    COGNITO_LOCALIZED_CLIENT_IDS: JSON.stringify({ "pt-BR": localizedClient }),
    COGNITO_LOCALIZED_EMAIL_ENABLED: "true",
    COOKIE_DOMAIN: ".example.test",
    DEMO_EMAIL_DOSTIP: demoEmail,
    DEMO_PASSWORD_DOSTIP: "test-password",
    OAUTH_ISSUER: issuer,
    OAUTH_RESOURCE: resource,
    DB_HOST: "",
  });
  resetDemoEmailAccessConfigForTests();
  t.after(resetDemoEmailAccessConfigForTests);

  const subject = randomUUID();
  const reviewSubject = randomUUID();
  const email = `${subject}@otp.example.com`;
  const ip = `test-${subject}`;
  const owner = new pg.Pool({ connectionString: migrationDatabaseUrl });
  const auth = getPool();
  t.after(async () => {
    await auth.end();
    await owner.end();
  });

  assert.deepEqual((await auth.query(`
    SELECT current_user AS role,
           has_function_privilege('public.is_account_deleted(text)', 'EXECUTE') AS lookup,
           has_table_privilege('auth.account_deletions', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN') AS table_access,
           has_function_privilege('auth.request_current_account_deletion()', 'EXECUTE') AS request_purge,
           has_function_privilege('auth.claim_account_deletion()', 'EXECUTE') AS claim_purge
  `)).rows, [{ role: "auth_service", lookup: true, table_access: false, request_purge: false, claim_purge: false }]);
  await assert.rejects(auth.query("SELECT subject_hash FROM auth.account_deletions"), { code: "42501" });

  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const { n, e } = publicKey.export({ format: "jwk" });
  assert.ok(n && e);
  t.mock.method(SimpleJwksCache.prototype, "getJwk", async (uri: string) => {
    assert.equal(uri, `${cognitoIssuer}/.well-known/jwks.json`);
    return { kty: "RSA", alg: "RS256", kid: "local-key", n, e };
  });
  const jwt = (userId: string, clientId: string, expiresIn: number): string => {
    const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "local-key" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({
      iss: cognitoIssuer,
      aud: clientId,
      sub: userId,
      email: userId === reviewSubject ? demoEmail : email,
      email_verified: true,
      token_use: "id",
      exp: Math.floor(Date.now() / 1000) + expiresIn,
    })).toString("base64url");
    const input = `${header}.${payload}`;
    return `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
  };

  const adminGetUser = t.mock.method(CognitoIdentityProviderClient.prototype, "send", async (command: AdminGetUserCommand) => {
    assert.ok(command instanceof AdminGetUserCommand);
    assert.equal(command.input.Username, subject);
    return { Enabled: true, UserStatus: "CONFIRMED", $metadata: {} };
  });
  let beforeTokenResponse: (() => Promise<void>) | undefined;
  let replacement: string | undefined;
  const cognito = t.mock.method(globalThis, "fetch", async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    assert.equal(url, "https://cognito-idp.us-east-1.amazonaws.com/");
    const action = new Headers(init?.headers).get("X-Amz-Target")?.split(".").at(-1);
    const body = JSON.parse(String(init?.body)) as Readonly<{
      ClientId: string;
      Session?: string;
      RefreshToken?: string;
      AuthParameters?: Readonly<{ USERNAME: string; PASSWORD?: string }>;
    }>;
    const clientId = body.ClientId;
    assert.ok(clientId === defaultClient || clientId === localizedClient);
    const passwordSignIn = body.AuthParameters?.USERNAME === demoEmail;
    if (action === "InitiateAuth" && !passwordSignIn) {
      assert.equal(body.AuthParameters?.USERNAME, email);
      return Response.json({ ChallengeName: "EMAIL_OTP", Session: `otp-${clientId}` });
    }
    if (action === "RespondToAuthChallenge") assert.equal(body.Session, `otp-${clientId}`);
    else if (action === "GetTokensFromRefreshToken") assert.equal(body.RefreshToken, `refresh-${clientId}`);
    else {
      assert.equal(action, "InitiateAuth");
      assert.equal(body.AuthParameters?.PASSWORD, "test-password");
      assert.equal(clientId, defaultClient);
    }
    const idToken = replacement ?? jwt(passwordSignIn ? reviewSubject : subject, clientId, 600);
    await beforeTokenResponse?.();
    return Response.json({ AuthenticationResult: {
      IdToken: idToken, RefreshToken: `refresh-${clientId}`, AccessToken: "local-access", ExpiresIn: 600,
    } });
  });

  const app = createDefaultAuthApp();
  const sendCode = (address: string, locale: string, marker: string): Promise<Response> =>
    Promise.resolve(app.request(`${issuer}/api/send-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Real-IP": ip, Cookie: `logged_in=${marker}` },
      body: JSON.stringify({ email: address, locale }),
    }));
  const verifyOtp = async (locale: string, previousMarker: string): Promise<Response> => {
    const sent = await sendCode(email, locale, previousMarker);
    assert.equal(sent.status, 200);
    const { csrfToken } = await sent.json() as Readonly<{ csrfToken: string }>;
    const otpCookie = cookieValue(sent, "otp_session");
    assert.ok(otpCookie && csrfToken);
    return app.request(`${issuer}/api/verify-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `otp_session=${otpCookie}; logged_in=${previousMarker}` },
      body: JSON.stringify({ csrfToken, code: "12345678" }),
    });
  };
  const registered = await app.request(`${issuer}/oauth/register`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirectUri] }),
  });
  assert.equal(registered.status, 201);
  const { client_id: clientId } = await registered.json() as Readonly<{ client_id: string }>;
  t.after(async () => {
    const cleanup = new pg.Pool({ connectionString: migrationDatabaseUrl });
    try {
      await cleanup.query("DELETE FROM auth.oauth_clients WHERE client_id = $1", [clientId]);
      await cleanup.query("DELETE FROM auth.otp_challenges WHERE normalized_email = $1", [email]);
      await cleanup.query("DELETE FROM auth.otp_send_events WHERE normalized_email = $1", [email]);
      for (const userId of [subject, reviewSubject]) {
        await cleanup.query("DELETE FROM auth.account_deletions WHERE subject_hash = sha256(convert_to($1, 'UTF8'))", [userId]);
        await cleanup.query("DELETE FROM public.users WHERE user_id = $1", [userId]);
      }
    } finally {
      await cleanup.end();
    }
  });
  const params = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, resource, state: "local-state",
    response_type: "code", scope: "expenses:read",
    code_challenge: createHash("sha256").update("local-code-verifier").digest("base64url"),
    code_challenge_method: "S256",
  });
  const consent = (cookie: string): Promise<Response> =>
    Promise.resolve(app.request(`${issuer}/oauth/authorize?${params}`, { headers: { Cookie: cookie } }));
  const allow = (cookie: string): Promise<Response> =>
    Promise.resolve(app.request(`${issuer}/oauth/authorize`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: issuer, "Content-Type": "application/x-www-form-urlencoded" },
      body: `${params}&decision=allow`,
    }));
  const expiredCookie = (userId: string, cognitoClientId: string, refresh: string): string =>
    `session=${jwt(userId, cognitoClientId, -60)}; refresh=${refresh}`;

  const signInMarkers = new Set<string>();
  let previousMarker = "1";
  for (const [locale, cognitoClientId, refreshCookie] of [
    ["en", defaultClient, `refresh-${defaultClient}`],
    ["pt-BR", localizedClient, encodeURIComponent(`ebt-cognito-v1:${localizedClient}:refresh-${localizedClient}`)],
  ]) {
    const verified = await verifyOtp(locale, previousMarker);
    assert.equal(verified.status, 200);
    assert.equal(cookieValue(verified, "refresh"), refreshCookie);
    const marker = cookieValue(verified, "logged_in");
    assert.ok(marker && /^[0-9a-f]{32}$/u.test(marker));
    assert.equal(signInMarkers.has(marker), false);
    signInMarkers.add(marker);
    previousMarker = marker;
    assert.equal((await consent(`session=${cookieValue(verified, "session")}; logged_in=${marker}`)).status, 200);
    const refreshed = await consent(`${expiredCookie(subject, cognitoClientId, refreshCookie)}; logged_in=${marker}`);
    assert.equal(refreshed.status, 200);
    assert.equal(cookieValue(refreshed, "refresh"), refreshCookie);
    assert.ok(refreshed.headers.getSetCookie().every((cookie) => !cookie.startsWith("logged_in=")));
  }

  const existingSession = `session=${jwt(subject, defaultClient, 600)}`;
  const defaultExpired = expiredCookie(subject, defaultClient, `refresh-${defaultClient}`);
  const approved = await allow(existingSession);
  assert.equal(approved.status, 302);
  const approvedRedirect = new URL(approved.headers.get("location") ?? "");
  assert.equal(approvedRedirect.origin, new URL(redirectUri).origin);
  assert.match(approvedRedirect.searchParams.get("code") ?? "", /^ebt_ac_/u);

  for (const token of [jwt(reviewSubject, defaultClient, 600), jwt(subject, localizedClient, 600)]) {
    replacement = token;
    const rejected = await consent(defaultExpired);
    assert.equal(rejected.status, 302);
    assert.equal(new URL(rejected.headers.get("location") ?? "").pathname, "/login");
    assertNoSharedCookiesIssued(rejected);
  }
  replacement = undefined;

  const review = await sendCode(demoEmail, "pt-BR", previousMarker);
  assert.equal(review.status, 200);
  assert.equal(cookieValue(review, "refresh"), `refresh-${defaultClient}`);
  const reviewMarker = cookieValue(review, "logged_in");
  assert.ok(reviewMarker && /^[0-9a-f]{32}$/u.test(reviewMarker));
  assert.equal(signInMarkers.has(reviewMarker), false);
  const nextReview = await sendCode(demoEmail, "pt-BR", reviewMarker);
  assert.equal(nextReview.status, 200);
  const nextReviewMarker = cookieValue(nextReview, "logged_in");
  assert.ok(nextReviewMarker && /^[0-9a-f]{32}$/u.test(nextReviewMarker));
  assert.notEqual(nextReviewMarker, reviewMarker);
  await auth.query("SELECT auth.sync_authenticated_user($1, $2)", [reviewSubject, demoEmail]);

  beforeTokenResponse = () => acceptPurge(owner, subject);
  const rejectedOtp = await verifyOtp("pt-BR", nextReviewMarker);
  assert.equal(rejectedOtp.status, 400);
  assertNoSharedCookiesIssued(rejectedOtp);
  beforeTokenResponse = undefined;

  const priorCalls = cognito.mock.callCount();
  for (const response of [await consent(existingSession), await allow(existingSession), await consent(defaultExpired)]) {
    assert.equal(response.status, 302);
    assert.equal(new URL(response.headers.get("location") ?? "").pathname, "/login");
    assert.equal(cookieValue(response, "session"), "");
    assertNoSharedCookiesIssued(response);
  }
  assert.equal(cognito.mock.callCount(), priorCalls);
  assert.equal(adminGetUser.mock.callCount(), 1);

  replacement = jwt(reviewSubject, defaultClient, 600);
  beforeTokenResponse = () => acceptPurge(owner, reviewSubject);
  const rejectedRefresh = await consent(expiredCookie(reviewSubject, defaultClient, `refresh-${defaultClient}`));
  assert.equal(rejectedRefresh.status, 302);
  assert.equal(cookieValue(rejectedRefresh, "refresh"), "");
  assertNoSharedCookiesIssued(rejectedRefresh);

  replacement = undefined;
  beforeTokenResponse = undefined;
  const rejectedReview = await sendCode(demoEmail, "en", nextReviewMarker);
  assert.equal(rejectedReview.status, 500);
  assertNoSharedCookiesIssued(rejectedReview);
  assert.equal((await rejectedReview.json() as Readonly<{ idToken?: string }>).idToken, undefined);
});

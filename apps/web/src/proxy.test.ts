import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import https from "node:https";
import { Readable } from "node:stream";
import test from "node:test";
import { NextRequest } from "next/server";
import { PROXY_JWT_UNAUTHORIZED_MESSAGE } from "@expense-budget-tracker/agent-shared/proxy-jwt";
import { ACCOUNT_DELETION_RECEIPT_PATH } from "@/lib/accountDeletion";
import { getLocaleFromRequest } from "@/lib/localeCookie";
import { SENTRY_SESSION_PATH, SENTRY_SESSION_USER_ID_HEADER } from "@/lib/sentrySession";
import { ACCOUNT_DELETION_RECEIPT_COOKIE } from "@/server/cookies";
import { isPublicPath, proxy, resolveWorkspaceIdFromCookie } from "./proxy";

const MANAGED_ENV_KEYS = [
  "AUTH_MODE",
  "ALLOW_INSECURE_NO_AUTH",
  "AUTH_DOMAIN",
  "CORS_ORIGIN",
  "NODE_ENV",
  "NEXT_PUBLIC_SENTRY_DSN",
  "AUTH_PROXY_JWT_HEADER",
  "AUTH_PROXY_JWKS_URL",
  "AUTH_PROXY_JWT_ISSUER",
  "AUTH_PROXY_JWT_AUDIENCE",
] as const;

type ManagedEnvKey = (typeof MANAGED_ENV_KEYS)[number];
type EnvSnapshot = Readonly<Partial<Record<ManagedEnvKey, string>>>;

const captureEnv = (): EnvSnapshot =>
  Object.fromEntries(
    MANAGED_ENV_KEYS.map((key: ManagedEnvKey): [ManagedEnvKey, string | undefined] => [key, process.env[key]]),
  ) as EnvSnapshot;

const applyEnv = (values: EnvSnapshot): void => {
  for (const key of MANAGED_ENV_KEYS) {
    const value = values[key];
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      Reflect.set(process.env, key, value);
    }
  }
};

const withEnv = async (values: EnvSnapshot, run: () => Promise<void>): Promise<void> => {
  const snapshot = captureEnv();
  for (const [key, value] of Object.entries(values)) {
    Reflect.set(process.env, key, value);
  }
  try {
    await run();
  } finally {
    applyEnv(snapshot);
  }
};

const COGNITO_ENV: EnvSnapshot = {
  AUTH_MODE: "cognito",
  AUTH_DOMAIN: "auth.example.com",
  CORS_ORIGIN: "https://app.example.com",
};

const PROXY_JWT_HEADER = "cf-access-jwt-assertion";

const PROXY_JWT_ENV: EnvSnapshot = {
  AUTH_MODE: "proxy_jwt",
  CORS_ORIGIN: "https://app.example.com",
  AUTH_PROXY_JWT_HEADER: PROXY_JWT_HEADER,
  AUTH_PROXY_JWKS_URL: "https://127.0.0.1:1/cdn-cgi/access/certs",
  AUTH_PROXY_JWT_ISSUER: "https://team.cloudflareaccess.com",
  AUTH_PROXY_JWT_AUDIENCE: "application-audience-tag",
};

const withCognitoEnv = async (run: () => Promise<void>): Promise<void> => withEnv(COGNITO_ENV, run);

const withProxyJwtEnv = async (run: () => Promise<void>): Promise<void> => withEnv(PROXY_JWT_ENV, run);

const createRequest = (path: string): NextRequest =>
  new NextRequest(`https://app.example.com${path}`, { method: "GET" });

test("resolveWorkspaceIdFromCookie returns null for missing cookie values", (): void => {
  assert.equal(resolveWorkspaceIdFromCookie(undefined), null);
  assert.equal(resolveWorkspaceIdFromCookie(""), null);
  assert.equal(resolveWorkspaceIdFromCookie("user-1"), null);
});

test("resolveWorkspaceIdFromCookie keeps UUID workspace cookies", (): void => {
  assert.equal(
    resolveWorkspaceIdFromCookie("3c90f5bd-8505-40ae-8d7f-a9f00f4b8fb6"),
    "3c90f5bd-8505-40ae-8d7f-a9f00f4b8fb6",
  );
});

test("isPublicPath keeps exact public paths public", (): void => {
  const publicPaths: ReadonlyArray<string> = [
    "/api/auth/logout",
    "/api/agent",
    "/api/live",
    "/api/health",
    "/.well-known/agent.json",
  ];

  for (const pathname of publicPaths) {
    assert.equal(isPublicPath(pathname), true);
  }
});

test("isPublicPath allows only narrow public share prefixes", (): void => {
  assert.equal(isPublicPath("/share/monthly/token"), true);
  assert.equal(isPublicPath("/api/share/monthly/token"), true);
  assert.equal(isPublicPath("/share/monthly"), false);
  assert.equal(isPublicPath("/share/monthlytoken"), false);
  assert.equal(isPublicPath("/share/monthly/token/extra"), false);
  assert.equal(isPublicPath("/api/share/monthly"), false);
  assert.equal(isPublicPath("/share"), false);
  assert.equal(isPublicPath("/api/share/monthly-extra/token"), false);
  assert.equal(isPublicPath("/api/share/monthlyness/token"), false);
  assert.equal(isPublicPath("/api/share/monthly/token/extra"), false);
  assert.equal(isPublicPath("/api/share"), false);
  assert.equal(isPublicPath("/api/budget-grid"), false);
});

test("proxy allows public monthly share pages without auth cookies", async (): Promise<void> => {
  await withCognitoEnv(async (): Promise<void> => {
    const pageResponse = await proxy(createRequest("/share/monthly/public-token"));
    const apiResponse = await proxy(createRequest("/api/share/monthly/public-token?monthFrom=2025-01&monthTo=2025-12"));

    assert.equal(pageResponse.status, 200);
    assert.equal(pageResponse.headers.get("location"), null);
    assert.equal(apiResponse.status, 200);
    assert.equal(apiResponse.headers.get("location"), null);
  });
});

test("the receipt requires a marker from an ended session", async (): Promise<void> => {
  await withCognitoEnv(async (): Promise<void> => {
    const unmarked = await proxy(createRequest(`${ACCOUNT_DELETION_RECEIPT_PATH}?accepted=1`));
    assert.equal(unmarked.status, 303);
    assert.equal(unmarked.headers.get("location"), "https://app.example.com/settings");

    const url = `https://app.example.com${ACCOUNT_DELETION_RECEIPT_PATH}`;
    const cookie = `${ACCOUNT_DELETION_RECEIPT_COOKIE}=1`;
    const signedIn = await proxy(new NextRequest(url, { headers: { cookie: `${cookie}; session=new-session` } }));
    assert.equal(signedIn.status, 303);
    assert.equal(signedIn.headers.get("location"), "https://app.example.com/settings");
    assert.deepEqual(signedIn.headers.getSetCookie(), []);

    const marked = await proxy(new NextRequest(url, {
      headers: { cookie, "x-user-id": "injected-user" },
    }));
    assert.equal(marked.status, 200);
    assert.equal(marked.headers.get("cache-control"), "no-store");
    assert.equal(marked.headers.get("x-middleware-request-x-user-id"), null);

    const markedNavigation = await proxy(new NextRequest("https://app.example.com/transactions", {
      headers: { cookie, RSC: "1" },
    }));
    assert.equal(markedNavigation.status, 303);
    assert.equal(markedNavigation.headers.get("location"), url);
    assert.deepEqual(markedNavigation.headers.getSetCookie(), []);
  });
});

test("deletion reauthentication refuses to sign out without a verifiable session", async (): Promise<void> => {
  await withCognitoEnv(async (): Promise<void> => {
    const csrf = "a".repeat(64);
    const headers = { cookie: `__Host-csrf=${csrf}`, "x-csrf-token": csrf, origin: "https://app.example.com" };

    const ordinary = await proxy(new NextRequest("https://app.example.com/api/auth/logout", { method: "POST", headers }));
    assert.equal(ordinary.status, 200);

    const reauth = await proxy(new NextRequest("https://app.example.com/api/auth/logout?delete-account=1", {
      method: "POST",
      headers,
    }));
    assert.equal(reauth.status, 428);
    assert.equal(reauth.headers.get("location"), null);
    assert.deepEqual(reauth.headers.getSetCookie(), []);
  });
});

test("proxy keeps unrelated app and API routes authenticated", async (): Promise<void> => {
  await withCognitoEnv(async (): Promise<void> => {
    const appResponse = await proxy(createRequest("/transactions"));
    const apiResponse = await proxy(createRequest("/api/budget-grid"));

    assert.equal(appResponse.status, 307);
    assert.match(appResponse.headers.get("location") ?? "", /^https:\/\/auth\.example\.com\/login/u);
    assert.equal(apiResponse.status, 307);
    assert.match(apiResponse.headers.get("location") ?? "", /^https:\/\/auth\.example\.com\/login/u);
  });
});

test("proxy sends only supported app locale hints to Cognito using the full tag", async (): Promise<void> => {
  await withCognitoEnv(async (): Promise<void> => {
    const inbound = new NextRequest("https://app.example.com/transactions?month=2026-04&locale=ZH-hans", {
      headers: { cookie: "demo=true; locale=ar; app_locale=ru" },
    });
    const response = await proxy(inbound);
    const preferred = new URL(response.headers.get("location")!);
    assert.equal(preferred.searchParams.get("lang"), "zh-Hans");
    assert.equal(preferred.searchParams.get("redirect_uri"), "https://app.example.com/transactions?month=2026-04&locale=ZH-hans");
    assert.doesNotMatch(response.headers.getSetCookie().join("\n"), /locale_hint=/u);

    const invalidHint = new NextRequest("https://app.example.com/transactions?locale=es-MX", {
      headers: { cookie: "locale=ar; app_locale=pt-BR" },
    });
    const remembered = new URL((await proxy(invalidHint)).headers.get("location")!);
    assert.equal(remembered.searchParams.get("lang"), "pt-BR");

    const newVisitor = new URL((await proxy(createRequest("/transactions?locale=es-MX"))).headers.get("location")!);
    assert.equal(newVisitor.searchParams.has("lang"), false);
    assert.equal(newVisitor.searchParams.get("carry_locale"), "1");
  });
});

test("a public share URL hint does not change demo, other shares, or the JSON route cookies", async (): Promise<void> => {
  await withCognitoEnv(async (): Promise<void> => {
    const pageRequest = new NextRequest("https://app.example.com/share/monthly/public-token?locale=ZH-hans", {
      headers: { cookie: "demo=true; locale=ar; app_locale=ru; demo_locale=he; locale_hint=fa", "accept-language": "ar" },
    });
    const response = await proxy(pageRequest);
    assert.equal(response.status, 200);
    assert.equal(getLocaleFromRequest(pageRequest), "zh");
    assert.doesNotMatch(response.headers.getSetCookie().join("\n"), /locale(?:_hint)?=/u);

    const otherShare = new Request("https://app.example.com/share/monthly/another-token", { headers: pageRequest.headers });
    assert.equal(getLocaleFromRequest(otherShare), "ru");
    const demoRequest = new Request("https://app.example.com/budget", { headers: pageRequest.headers });
    assert.equal(getLocaleFromRequest(demoRequest), "he");

    const apiResponse = await proxy(createRequest("/api/share/monthly/public-token?locale=ZH-hans"));
    assert.equal(apiResponse.status, 200);
    assert.doesNotMatch(apiResponse.headers.getSetCookie().join("\n"), /locale(?:_hint)?=/u);

    const legacyRequest = new Request("https://app.example.com/share/monthly/public-token", {
      headers: { cookie: "locale=he", "accept-language": "ar" },
    });
    assert.equal(getLocaleFromRequest(legacyRequest), "he");
  });
});

test("Demo uses the last valid legacy locale cookie below the URL and Demo preferences", (): void => {
  const url = "https://app.example.com/budget";
  const cookie = "locale=es; locale=he; app_locale=ru; demo=true";

  assert.equal(getLocaleFromRequest(new Request(url, { headers: { cookie } })), "he");
  assert.equal(getLocaleFromRequest(new Request(url, {
    headers: { cookie: `${cookie}; locale=unsupported` },
  })), "he");
  assert.equal(getLocaleFromRequest(new Request(url, {
    headers: { cookie: `${cookie}; demo_locale=ar` },
  })), "ar");
  assert.equal(getLocaleFromRequest(new Request(`${url}?locale=uk`, {
    headers: { cookie: `${cookie}; demo_locale=ar` },
  })), "uk");
});

test("production CSP allows only same-origin and blob workers", async (): Promise<void> => {
  await withCognitoEnv(async (): Promise<void> => {
    Reflect.set(process.env, "NODE_ENV", "production");
    const response = await proxy(createRequest("/api/health"));
    const csp = response.headers.get("Content-Security-Policy") ?? "";

    assert.match(csp, /(?:^|; )worker-src 'self' blob:(?:;|$)/u);
    assert.doesNotMatch(csp, /script-src[^;]*'unsafe-eval'/u);
  });
});

test("CSP permits only the configured browser Sentry ingest origin", async (): Promise<void> => {
  await withCognitoEnv(async (): Promise<void> => {
    Reflect.deleteProperty(process.env, "NEXT_PUBLIC_SENTRY_DSN");
    const withoutSentry = await proxy(createRequest("/api/health"));
    assert.match(withoutSentry.headers.get("Content-Security-Policy") ?? "", /(?:^|; )connect-src 'self'(?:;|$)/u);

    const key = "00000000000000000000000000000000";
    Reflect.set(process.env, "NEXT_PUBLIC_SENTRY_DSN", `https://${key}@127.0.0.1:1/1`);
    const response = await proxy(createRequest("/api/health"));
    const csp = response.headers.get("Content-Security-Policy") ?? "";
    assert.match(csp, /(?:^|; )connect-src 'self' https:\/\/127\.0\.0\.1:1(?:;|$)/u);
    assert.ok(!csp.includes(key));
  });
});

test("proxy_jwt answers a request without a proxy token with 401 and no redirect", async (): Promise<void> => {
  await withProxyJwtEnv(async (): Promise<void> => {
    const response = await proxy(createRequest("/transactions"));

    assert.equal(response.status, 401);
    assert.equal(response.headers.get("location"), null);
    assert.equal(await response.text(), PROXY_JWT_UNAUTHORIZED_MESSAGE);
  });
});

test("proxy_jwt rejects a token it cannot verify", async (): Promise<void> => {
  await withProxyJwtEnv(async (): Promise<void> => {
    const request = new NextRequest("https://app.example.com/api/budget-grid", {
      method: "GET",
      headers: { [PROXY_JWT_HEADER]: "not-a-jwt" },
    });

    const response = await proxy(request);

    assert.equal(response.status, 401);
    assert.equal(response.headers.get("location"), null);
  });
});

test("the Sentry HEAD proof accepts only live, verified proxy JWT subjects", async (t) => {
  await withProxyJwtEnv(async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const keyId = "sentry-test-key";
    const userId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const injectedId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const jwks = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: keyId }] };
    const fetchJwks = t.mock.method(https, "request", (url: string, _options: https.RequestOptions, respond: (response: Readable) => void) => {
      assert.equal(url, PROXY_JWT_ENV.AUTH_PROXY_JWKS_URL);
      return Object.assign(new EventEmitter(), {
        end: () => respond(Object.assign(Readable.from([Buffer.from(JSON.stringify(jwks))]), { statusCode: 200 })),
      });
    });
    const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");
    const token = (expiryOffset: number, notBeforeOffset: number): string => {
      const now = Math.floor(Date.now() / 1000);
      const input = `${encode({ alg: "RS256", kid: keyId })}.${encode({
        sub: userId,
        iss: PROXY_JWT_ENV.AUTH_PROXY_JWT_ISSUER,
        aud: PROXY_JWT_ENV.AUTH_PROXY_JWT_AUDIENCE,
        email: "proxy-user@example.com",
        exp: now + expiryOffset,
        nbf: now + notBeforeOffset,
      })}`;
      return `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
    };
    const probe = (assertion: string): Promise<Response> => proxy(new NextRequest(`https://app.example.com${SENTRY_SESSION_PATH}`, {
      method: "HEAD",
      headers: { [PROXY_JWT_HEADER]: assertion, "x-user-id": injectedId, [SENTRY_SESSION_USER_ID_HEADER]: injectedId },
    }));

    const live = token(600, -60);
    for (const [assertion, status, expectedUser] of [
      [live, 204, userId],
      [token(-10, -60), 401, null],
      [token(600, 30), 401, null],
      [live.slice(0, live.lastIndexOf(".") + 1) + "AAAA", 401, null],
      ["", 401, null],
    ] as const) {
      const response = await probe(assertion);
      assert.equal(response.status, status);
      assert.equal(response.headers.get(SENTRY_SESSION_USER_ID_HEADER), expectedUser);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("location"), null);
      assert.deepEqual(response.headers.getSetCookie(), []);
      assert.equal(response.body, null);
    }
    assert.equal(fetchJwks.mock.callCount(), 1);
  });
});

test("the Sentry proof rejects local mode and methods other than HEAD", async () => {
  await withEnv({ AUTH_MODE: "none", ALLOW_INSECURE_NO_AUTH: "true" }, async () => {
    for (const [method, status, allow] of [["HEAD", 401, null], ["GET", 405, "HEAD"]] as const) {
      const response = await proxy(new NextRequest(`https://app.example.com${SENTRY_SESSION_PATH}`, {
        method,
        headers: { "x-user-id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
      }));
      assert.equal(response.status, status);
      assert.equal(response.headers.get(SENTRY_SESSION_USER_ID_HEADER), null);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("allow"), allow);
      assert.equal(response.headers.get("location"), null);
      assert.deepEqual(response.headers.getSetCookie(), []);
    }
  });
});

test("proxy_jwt keeps public paths exempt and gives an ApiKey no app-origin surface", async (): Promise<void> => {
  await withProxyJwtEnv(async (): Promise<void> => {
    const publicResponse = await proxy(createRequest("/share/monthly/public-token"));
    assert.equal(publicResponse.status, 200);

    // An ApiKey buys no app-origin privilege: an /api/agent/ path is exempt
    // from neither proxy auth nor CSRF, whatever the method.
    const readRequest = new NextRequest("https://app.example.com/api/agent/sql", {
      method: "GET",
      headers: { authorization: "ApiKey ebt_live_example" },
    });
    const readResponse = await proxy(readRequest);
    assert.equal(readResponse.status, 401);
    assert.equal(readResponse.headers.get("location"), null);

    const writeRequest = new NextRequest("https://app.example.com/api/agent/sql", {
      method: "POST",
      headers: { authorization: "ApiKey ebt_live_example" },
    });
    const writeResponse = await proxy(writeRequest);
    assert.equal(writeResponse.status, 403);
    assert.equal(await writeResponse.text(), "CSRF validation failed");
  });
});

test("the sandbox SQL bridge needs neither a session nor a CSRF token, and gets no injected identity", async (): Promise<void> => {
  const authEnvs: ReadonlyArray<EnvSnapshot> = [COGNITO_ENV, PROXY_JWT_ENV];
  for (const env of authEnvs) {
    await withEnv(env, async (): Promise<void> => {
      const request = new NextRequest("https://app.example.com/api/chat/sandbox/sql", {
        method: "POST",
        headers: { authorization: "ChatSandbox payload.signature", "x-user-id": "injected-user" },
      });

      const response = await proxy(request);

      assert.equal(response.status, 200);
      assert.equal(response.headers.get("location"), null);
      assert.equal(response.headers.get("x-middleware-request-x-user-id"), null);
    });
  }

  await withCognitoEnv(async (): Promise<void> => {
    const sibling = new NextRequest("https://app.example.com/api/chat/sandbox/sql/extra", { method: "POST" });
    const siblingResponse = await proxy(sibling);
    assert.equal(siblingResponse.status, 403);
    assert.equal(await siblingResponse.text(), "CSRF validation failed");
  });
});

test("proxy_jwt still fails CSRF validation before authenticating a mutating request", async (): Promise<void> => {
  await withProxyJwtEnv(async (): Promise<void> => {
    const request = new NextRequest("https://app.example.com/api/transactions", {
      method: "POST",
      headers: { [PROXY_JWT_HEADER]: "not-a-jwt", "x-user-id": "injected-user" },
    });

    const response = await proxy(request);

    assert.equal(response.status, 403);
    assert.equal(await response.text(), "CSRF validation failed");
  });
});

test("a proxy-shaped request is still redirected to login while AUTH_MODE=cognito", async (): Promise<void> => {
  await withCognitoEnv(async (): Promise<void> => {
    const request = new NextRequest("https://app.example.com/transactions", {
      method: "GET",
      headers: { [PROXY_JWT_HEADER]: "any-token" },
    });

    const response = await proxy(request);

    assert.equal(response.status, 307);
    assert.match(response.headers.get("location") ?? "", /^https:\/\/auth\.example\.com\/login/u);
  });
});

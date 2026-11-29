import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Envelope, EventItem } from "@sentry/core";
import * as Sentry from "@sentry/nextjs";
import { NextRequest } from "next/server";
import type { Instrumentation } from "next";

import { configureSentry, stageNextSourceMapPairs } from "../../configureSentry";
import { getJwtVerifier } from "./cognitoAuth";
import { captureNextProxyError, captureNextRequestError, initNextServerSentry } from "./sentry";
import { captureNextWebRequestError } from "./sentryRequest";

const DEBUG_ID = "11111111-1111-1111-1111-111111111111";
const CODE_FILE = "app:///_next/server/chunks/fixture.cjs";
const PRIVATE = "synthetic-private-value";
const USER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SPOOFED_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OFFLINE_DSN = "https://00000000000000000000000000000000@127.0.0.1:1/1";

const collectEnvelopes = (sent: Envelope[]): typeof Sentry.makeNodeTransport => () => ({
  send: async (envelope) => {
    sent.push(envelope);
    return { statusCode: 200 };
  },
  flush: async () => true,
});

test("unconfigured Next builds embed an empty release", () => {
  const environment = process.env;
  try {
    process.env = {
      ...environment,
      NEXT_PUBLIC_SENTRY_DSN: "",
      SENTRY_DSN: "",
      SENTRY_AUTH_TOKEN: "",
      SENTRY_RELEASE: "",
      SENTRY_BUILD_RELEASE: "runtime-value",
    };
    for (const service of ["web", "admin"] as const) {
      assert.equal(configureSentry({}, service).env?.SENTRY_BUILD_RELEASE, "");
    }
  } finally {
    process.env = environment;
  }
});

test("Next map staging includes only regular JavaScript and map pairs and excludes manifests", () => {
  const temporary = mkdtempSync(join(tmpdir(), "next-sentry-map-test-"));
  const source = join(temporary, "source");
  const staged = join(temporary, "staged");
  try {
    mkdirSync(join(source, "chunks"), { recursive: true });
    const withMap = (code: string, reference: string): string =>
      `${code}\n//# debugId=${DEBUG_ID}\n//# sourceMappingURL=${reference}\n`;
    const map = JSON.stringify({ version: 3, sources: ["fixture.ts"], mappings: "AAAA", debugId: DEBUG_ID });

    for (const manifest of ["server-reference-manifest.js", "chunks/page_client-reference-manifest.js"]) {
      writeFileSync(join(source, manifest), withMap(PRIVATE, manifest.split("/").at(-1) + ".map"));
      writeFileSync(join(source, manifest + ".map"), map);
    }
    writeFileSync(join(source, "unpaired.js"), PRIVATE);
    writeFileSync(join(source, "orphan.js.map"), PRIVATE);
    writeFileSync(join(temporary, "outside.js"), withMap(PRIVATE, "linked.js.map"));
    symlinkSync(join(temporary, "outside.js"), join(source, "linked.js"));
    writeFileSync(join(source, "linked.js.map"), map);
    assert.equal(stageNextSourceMapPairs(source, staged), false);

    const script = withMap("export const fixture = 42;", "named%5Bchunk%5D.mjs.map");
    writeFileSync(join(source, "chunks", "fixture.mjs"), script);
    writeFileSync(join(source, "chunks", "named[chunk].mjs.map"), map);
    assert.equal(stageNextSourceMapPairs(source, staged), true);
    assert.deepEqual(readdirSync(staged), ["chunks"]);
    assert.deepEqual(readdirSync(join(staged, "chunks")).sort(), ["fixture.mjs", "named[chunk].mjs.map"]);
    assert.equal(readFileSync(join(staged, "chunks", "fixture.mjs"), "utf8"), script);
    assert.equal(readFileSync(join(staged, "chunks", "named[chunk].mjs.map"), "utf8"), map);

    writeFileSync(join(source, "chunks", "fixture.mjs"), withMap("export {};", "%2e%2e%2forphan.js.map"));
    assert.throws(() => stageNextSourceMapPairs(source, staged), /Invalid Next\.js source map reference/u);

  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test("Next Node SDK reports request and proxy failures from shipped chunks", async () => {
  const cwd = process.cwd();
  const directory = mkdtempSync(join(cwd, ".next-sentry-test-"));
  const environment = { ...process.env };
  const sent: Envelope[] = [];
  const offlineTransport = collectEnvelopes(sent);

  try {
    process.chdir(directory);
    delete process.env.SENTRY_DSN;
    initNextServerSentry("web", offlineTransport);
    assert.equal(Sentry.getClient(), undefined);

    const chunkDirectory = join(directory, ".next/server/chunks");
    mkdirSync(chunkDirectory, { recursive: true });
    const filename = join(chunkDirectory, "fixture.cjs");
    writeFileSync(filename, `module.exports = () => new TypeError("${PRIVATE}");\n//# debugId=${DEBUG_ID}\n`);
    const createError: () => Error = createRequire(filename)(filename);

    Object.assign(process.env, {
      NODE_ENV: "production",
      SENTRY_DSN: OFFLINE_DSN,
      SENTRY_RELEASE: "runtime-release",
      SENTRY_ENVIRONMENT: "local",
    });

    for (const [service, buildRelease] of [["web", "synthetic-build"], ["admin", ""]] as const) {
      process.env.SENTRY_BUILD_RELEASE = buildRelease;
      const priorEnvelopeCount = sent.length;
      initNextServerSentry(service, offlineTransport);
      assert.equal(Sentry.getClient()?.getOptions().release, buildRelease);
      const error = createError();
      Sentry.withScope((scope) => {
        scope.setUser({ id: SPOOFED_ID });
        captureNextRequestError(error, {
          path: `/synthetic?value=${PRIVATE}`,
          method: "GET",
          headers: { cookie: PRIVATE, "x-user-id": SPOOFED_ID, "x-admin-email": PRIVATE },
        }, { routerKind: "App Router", routePath: "/api/chat/route", routeType: "route", revalidateReason: undefined });
        captureNextProxyError(error);
        captureNextProxyError(createError());
      });

      assert.equal(await Sentry.close(1000), true);
      assert.equal(sent.length - priorEnvelopeCount, 2);
      for (const [, items] of sent.slice(priorEnvelopeCount)) {
        const item = items[0] as EventItem;
        const event = item[1];
        assert.equal(event.release, buildRelease || undefined);
        assert.deepEqual(event.tags, { service });
        assert.equal(event.user, undefined);
        if (service === "admin") assert.equal(event.transaction, undefined);
        assert.deepEqual(event.debug_meta, { images: [{ type: "sourcemap", code_file: CODE_FILE, debug_id: DEBUG_ID }] });
        assert.equal(event.exception?.values?.[0]?.stacktrace?.frames?.at(-1)?.filename, CODE_FILE);
        assert.doesNotMatch(JSON.stringify(event), new RegExp(PRIVATE, "u"));
      }
    }
  } finally {
    await Sentry.close(1000);
    process.chdir(cwd);
    process.env = environment;
    rmSync(directory, { recursive: true, force: true });
  }
});

type HookRequest = Parameters<Instrumentation.onRequestError>[1];
type HookContext = Parameters<Instrumentation.onRequestError>[2];

test("Next request events keep only the verified proxy UUID, route template and supported method", async (t) => {
  const environment = { ...process.env };
  const sent: Envelope[] = [];
  const origin = "https://app.example.invalid";
  const poolId = "us-east-1_SentryTest";
  const issuer = `https://cognito-idp.us-east-1.amazonaws.com/${poolId}`;
  const clientId = "test-client";
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = "test-key";
  const { n, e } = publicKey.export({ format: "jwk" });
  assert.ok(n && e);
  const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const tokenHeader = encode({ alg: "RS256", kid });
  const tokenPayload = encode({
    sub: USER_ID, email: `${PRIVATE}@example.invalid`, email_verified: true,
    iss: issuer, aud: clientId, token_use: "id",
    exp: Math.floor(Date.now() / 1000) + 60,
  });
  const signedInput = `${tokenHeader}.${tokenPayload}`;
  const jwt = `${signedInput}.${sign("RSA-SHA256", Buffer.from(signedInput), privateKey).toString("base64url")}`;
  const csrf = "a".repeat(64);
  const incoming = {
    cookie: `session=${jwt}; workspace=${SPOOFED_ID}; __Host-csrf=${csrf}; fixture=${PRIVATE}`,
    origin,
    "x-csrf-token": csrf,
    "x-user-id": SPOOFED_ID,
    "x-middleware-request-x-user-id": SPOOFED_ID,
  };

  const query = async (sql: string, params: readonly string[]): Promise<{ rows: { deleted: boolean }[] }> => {
    assert.equal(sql, "SELECT public.is_account_deleted($1) AS deleted");
    assert.deepEqual(params, [USER_ID]);
    return { rows: [{ deleted: false }] };
  };
  t.mock.module("@/server/db/pool", { exports: { query } });
  const { proxy } = await import("../proxy");

  async function forwardedRequest(path: string, method: string): Promise<HookRequest> {
    const response = await proxy(new NextRequest(`${origin}${path}`, { method, headers: incoming }));
    assert.equal(response.status, 200);
    const overrides = response.headers.get("x-middleware-override-headers");
    assert.ok(overrides);
    // resolve-routes drops keys outside this list and applies the replacement values.
    const headers = Object.fromEntries(overrides.split(",").map((key) => [
      key, response.headers.get(`x-middleware-request-${key}`) ?? undefined,
    ]));
    return { path, method, headers };
  }

  const context: HookContext = {
    routerKind: "App Router", routePath: "/api/workspaces/[workspaceId]/delete/route",
    routeType: "route", revalidateReason: undefined,
  };

  try {
    Object.assign(process.env, {
      NODE_ENV: "development",
      SENTRY_DSN: OFFLINE_DSN,
      AUTH_MODE: "cognito",
      CORS_ORIGIN: origin,
      COGNITO_USER_POOL_ID: poolId,
      COGNITO_CLIENT_ID: clientId,
      COGNITO_LOCALIZED_CLIENT_IDS: "",
    });
    getJwtVerifier().cacheJwks({ keys: [{ kty: "RSA", kid, n, e }] }, poolId);
    initNextServerSentry("web", collectEnvelopes(sent));
    const [authenticated, publicShare, capability] = await Promise.all([
      forwardedRequest(`/api/workspaces/${SPOOFED_ID}/delete?query=${PRIVATE}`, "DELETE"),
      forwardedRequest(`/share/monthly/${PRIVATE}?query=${PRIVATE}`, "GET"),
      forwardedRequest(`/api/chat/sandbox/sql?query=${PRIVATE}`, "POST"),
    ]);
    assert.equal(authenticated.headers["x-user-id"], USER_ID);
    assert.equal(publicShare.headers["x-user-id"], undefined);
    assert.equal(capability.headers["x-user-id"], undefined);

    captureNextWebRequestError(new Error(PRIVATE), authenticated, context);
    captureNextWebRequestError(new Error(PRIVATE), publicShare, {
      ...context, routePath: "/(public)/share/monthly/[token]/page", routeType: "render",
    });
    captureNextWebRequestError(new Error(PRIVATE), capability, { ...context, routePath: "/api/chat/sandbox/sql" });
    captureNextWebRequestError(new Error(PRIVATE), { ...authenticated, method: PRIVATE }, context);
    captureNextWebRequestError(new Error(PRIVATE), { ...authenticated, headers: incoming }, {
      ...context, routePath: "/proxy", routeType: "proxy",
    });
    captureNextWebRequestError(new Error(PRIVATE), { ...authenticated, headers: incoming }, {
      ...context, routePath: `/${PRIVATE}`,
    });
    captureNextWebRequestError(new Error(PRIVATE), { path: `/_next/image?url=${PRIVATE}`, method: "GET", headers: incoming }, {
      ...context, routePath: "/_not-found/page", routeType: "render",
    });
    captureNextWebRequestError(new Error(PRIVATE), { ...authenticated, headers: { "x-user-id": [USER_ID, SPOOFED_ID] } }, context);
    captureNextWebRequestError(new Error(PRIVATE), { ...authenticated, headers: incoming }, {
      ...context, revalidateReason: "on-demand",
    });
    captureNextWebRequestError(Object.assign(new Error(PRIVATE), { digest: "DYNAMIC_SERVER_USAGE" }), authenticated, context);

    Object.assign(process.env, { AUTH_MODE: "none", CORS_ORIGIN: "http://localhost:3000", HOST: "localhost" });
    const local = await forwardedRequest(`/api/workspaces?query=${PRIVATE}`, "GET");
    assert.equal(local.headers["x-user-id"], "local");
    captureNextWebRequestError(new Error(PRIVATE), local, { ...context, routePath: "/api/workspaces/route" });
    captureNextWebRequestError(new Error(PRIVATE), { ...local, headers: incoming }, { ...context, routePath: "/api/workspaces/route" });
    captureNextProxyError(new Error(PRIVATE));

    assert.equal(await Sentry.close(1000), true);
    const events = sent.map(([, items]) => (items[0] as EventItem)[1]);
    assert.deepEqual(events.map(({ user, transaction }) => [user, transaction]), [
      [{ id: USER_ID }, "DELETE /api/workspaces/[workspaceId]/delete"],
      [undefined, "GET /share/monthly/[token]"],
      [undefined, "POST /api/chat/sandbox/sql"],
      [{ id: USER_ID }, "/api/workspaces/[workspaceId]/delete"],
      [undefined, undefined],
      [undefined, undefined],
      [undefined, "GET /_not-found"],
      [undefined, "DELETE /api/workspaces/[workspaceId]/delete"],
      [undefined, "DELETE /api/workspaces/[workspaceId]/delete"],
      [undefined, "GET /api/workspaces"],
      [undefined, "GET /api/workspaces"],
      [undefined, undefined],
    ]);
    assert.ok(events.every(({ request }) => request === undefined));
    assert.ok(events.every(({ exception }) => exception?.values?.length === 1));
    assert.doesNotMatch(JSON.stringify(sent), new RegExp(`${PRIVATE}|${SPOOFED_ID}|${jwt}`, "u"));
  } finally {
    await Sentry.close(1000);
    process.env = environment;
  }
});

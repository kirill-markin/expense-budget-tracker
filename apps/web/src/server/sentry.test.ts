import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Envelope, EventItem } from "@sentry/core";
import * as Sentry from "@sentry/nextjs";

import { configureSentry, stageNextSourceMapPairs } from "../../configureSentry";
import { captureNextProxyError, captureNextRequestError, initNextServerSentry } from "./sentry";

const DEBUG_ID = "11111111-1111-1111-1111-111111111111";
const CODE_FILE = "app:///_next/server/chunks/fixture.cjs";
const PRIVATE = "synthetic-private-value";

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
  const offlineTransport = (): ReturnType<typeof Sentry.makeNodeTransport> => ({
    send: async (envelope) => {
      sent.push(envelope);
      return { statusCode: 200 };
    },
    flush: async () => true,
  });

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
      SENTRY_DSN: "https://00000000000000000000000000000000@127.0.0.1:1/1",
      SENTRY_RELEASE: "runtime-release",
      SENTRY_ENVIRONMENT: "local",
    });

    for (const [service, buildRelease] of [["web", "synthetic-build"], ["admin", ""]] as const) {
      process.env.SENTRY_BUILD_RELEASE = buildRelease;
      const priorEnvelopeCount = sent.length;
      initNextServerSentry(service, offlineTransport);
      assert.equal(Sentry.getClient()?.getOptions().release, buildRelease);
      const error = createError();
      captureNextRequestError(error, {
        path: `/synthetic?value=${PRIVATE}`,
        method: "GET",
        headers: { cookie: PRIVATE },
      }, { routerKind: "App Router", routePath: "/synthetic", routeType: "route", revalidateReason: undefined });
      captureNextProxyError(error);
      captureNextProxyError(createError());

      assert.equal(await Sentry.close(1000), true);
      assert.equal(sent.length - priorEnvelopeCount, 2);
      for (const [, items] of sent.slice(priorEnvelopeCount)) {
        const item = items[0] as EventItem;
        const event = item[1];
        assert.equal(event.release, buildRelease || undefined);
        assert.deepEqual(event.tags, { service });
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

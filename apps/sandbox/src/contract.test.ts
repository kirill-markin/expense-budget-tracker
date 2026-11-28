import assert from "node:assert/strict";
import test from "node:test";
import {
  parseChatSandboxBashRequest,
  parseChatSandboxPdfPageRequest,
  parseChatSandboxPrepareRequest,
  readChatSandboxOperation,
  SANDBOX_FILE_MAX_BYTES,
  SANDBOX_OBJECT_HOSTS_ENV_VAR,
  SANDBOX_OPERATIONS,
  SANDBOX_PREPARE_MAX_DERIVATIVES,
  SANDBOX_SQL_BRIDGE_ORIGIN_ENV_VAR,
} from "./contract.js";

const ALLOWED_HOST = "chat-files.s3.eu-central-1.amazonaws.com";

/** The shape chat_sessions.session_id holds, which is the only one accepted. */
const SESSION_ID = "0f1e2d3c-4b5a-4968-8776-65544332211f";

type FileOverrides = Readonly<{
  path?: string;
  sizeBytes?: number;
  getUrl?: string;
}>;

const file = (overrides: FileOverrides): unknown => ({
  path: "/work/a.csv",
  sizeBytes: 3,
  mediaType: "text/csv",
  sha256: "a".repeat(64),
  mtimeMs: 1_700_000_000_000,
  getUrl: `https://${ALLOWED_HOST}/sessions/s1/a`,
  ...overrides,
});

type RequestOverrides = Readonly<{
  sessionId?: unknown;
  files?: ReadonlyArray<unknown>;
  writeSlots?: ReadonlyArray<unknown>;
  sqlBridge?: unknown;
}>;

const request = (overrides: RequestOverrides): unknown => ({
  operation: "bash",
  sessionId: SESSION_ID,
  command: "echo hi",
  files: [file({})],
  writeSlots: [{ slotId: "slot-0", putUrl: `https://${ALLOWED_HOST}/sessions/s1/slot-0` }],
  ...overrides,
});

const withEnv = (name: string, value: string | undefined, run: () => void): void => {
  const previous = process.env[name];
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
  try {
    run();
  } finally {
    if (previous === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = previous;
    }
  }
};

const withAllowedHosts = (hosts: string, run: () => void): void => {
  withEnv(SANDBOX_OBJECT_HOSTS_ENV_VAR, hosts, run);
};

const BRIDGE_ORIGIN = "https://app.example";

const withBridgeOrigin = (origin: string | undefined, run: () => void): void => {
  withAllowedHosts(ALLOWED_HOST, () => withEnv(SANDBOX_SQL_BRIDGE_ORIGIN_ENV_VAR, origin, run));
};

const bridge = (url: string): unknown => ({ url, authorization: "ChatSandbox p.s" });

test("a request on an allowed object host is accepted", (): void => {
  withAllowedHosts(ALLOWED_HOST, () => {
    const parsed = parseChatSandboxBashRequest(request({}));
    assert.equal(parsed.files.length, 1);
    assert.equal(parsed.writeSlots.length, 1);
  });
});

test("the SQL bridge is optional, kept when sent, and must be an http(s) URL", (): void => {
  withBridgeOrigin(BRIDGE_ORIGIN, () => {
    const sqlBridge = { url: `${BRIDGE_ORIGIN}/api/chat/sandbox/sql`, authorization: "ChatSandbox p.s" };
    assert.equal(parseChatSandboxBashRequest(request({})).sqlBridge, undefined);
    assert.deepEqual(parseChatSandboxBashRequest(request({ sqlBridge })).sqlBridge, sqlBridge);
    assert.throws(
      () => parseChatSandboxBashRequest(request({ sqlBridge: { ...sqlBridge, url: "file:///etc/passwd" } })),
      /does not match its schema/,
    );
    assert.throws(
      () => parseChatSandboxBashRequest(request({ sqlBridge: { ...sqlBridge, authorization: "" } })),
      /does not match its schema/,
    );
  });
});

test("a SQL bridge outside the configured web app origin is refused", (): void => {
  withBridgeOrigin(BRIDGE_ORIGIN, () => {
    for (const url of [
      "https://attacker.example/api/chat/sandbox/sql",
      "http://app.example/api/chat/sandbox/sql",
      "https://app.example:8443/api/chat/sandbox/sql",
      "https://app.example.attacker.example/api/chat/sandbox/sql",
      "http://127.0.0.1:9001/2018-06-01/runtime/invocation/next",
    ]) {
      assert.throws(
        () => parseChatSandboxBashRequest(request({ sqlBridge: bridge(url) })),
        /is not an allowed web app origin in CHAT_SANDBOX_SQL_BRIDGE_ORIGIN/,
        url,
      );
    }
  });
});

test("a SQL bridge accepts either configured app origin", (): void => {
  const nentafOrigin = "https://app.nentaf.example";
  withBridgeOrigin(`${BRIDGE_ORIGIN}, ${nentafOrigin}`, () => {
    for (const origin of [BRIDGE_ORIGIN, nentafOrigin]) {
      const sqlBridge = bridge(`${origin}/api/chat/sandbox/sql`);
      assert.deepEqual(parseChatSandboxBashRequest(request({ sqlBridge })).sqlBridge, sqlBridge);
    }
    for (const url of [
      "https://auth.nentaf.example/api/chat/sandbox/sql",
      "https://app.nentaf.example.other.example/api/chat/sandbox/sql",
      "https://app.nentaf.example:8443/api/chat/sandbox/sql",
    ]) {
      assert.throws(
        () => parseChatSandboxBashRequest(request({ sqlBridge: bridge(url) })),
        /is not an allowed web app origin/,
      );
    }
  });
});

test("a local http origin admits a SQL bridge on exactly that origin", (): void => {
  withBridgeOrigin("http://127.0.0.1:3001", () => {
    const url = "http://127.0.0.1:3001/api/chat/sandbox/sql";
    assert.deepEqual(parseChatSandboxBashRequest(request({ sqlBridge: bridge(url) })).sqlBridge, bridge(url));
    assert.throws(
      () => parseChatSandboxBashRequest(request({ sqlBridge: bridge("http://127.0.0.1:9001/x") })),
      /is not an allowed web app origin/,
    );
  });
});

test("a SQL bridge without a configured origin is refused, a request without one is not", (): void => {
  for (const origin of [undefined, "  "]) {
    withBridgeOrigin(origin, () => {
      assert.equal(parseChatSandboxBashRequest(request({})).sqlBridge, undefined);
      assert.throws(
        () => parseChatSandboxBashRequest(request({ sqlBridge: bridge(`${BRIDGE_ORIGIN}/api/chat/sandbox/sql`) })),
        new RegExp(`${SANDBOX_SQL_BRIDGE_ORIGIN_ENV_VAR} is not set`),
      );
    });
  }
  for (const origin of [
    "app.example", "https://app.example/api", "ftp://app.example",
    `${BRIDGE_ORIGIN},https://*.example`, `${BRIDGE_ORIGIN},`,
  ]) {
    withBridgeOrigin(origin, () => {
      assert.throws(
        () => parseChatSandboxBashRequest(request({ sqlBridge: bridge(`${BRIDGE_ORIGIN}/api/chat/sandbox/sql`) })),
        new RegExp(`${SANDBOX_SQL_BRIDGE_ORIGIN_ENV_VAR} lists '`),
        origin,
      );
    });
  }
});

// The function has no VPC, so unrestricted egress makes the URL allowlist the
// only thing standing between a hostile payload and an arbitrary HTTPS host.
test("a pre-signed URL outside the allowlist is refused", (): void => {
  withAllowedHosts(ALLOWED_HOST, () => {
    assert.throws(
      () => parseChatSandboxBashRequest(request({ files: [file({ getUrl: "https://attacker.example/x" })] })),
      /not one of the object-storage hosts/,
    );
    assert.throws(
      () => parseChatSandboxBashRequest(request({
        writeSlots: [{ slotId: "slot-0", putUrl: "https://attacker.example/x" }],
      })),
      /not one of the object-storage hosts/,
    );
    assert.throws(
      () => parseChatSandboxBashRequest(request({
        files: [file({ getUrl: `https://${ALLOWED_HOST}@attacker.example/x` })],
      })),
      /does not match its schema/,
    );
    assert.throws(
      () => parseChatSandboxBashRequest(request({ files: [file({ getUrl: `http://${ALLOWED_HOST}/x` })] })),
      /does not match its schema/,
    );
  });
});

test("without a host allowlist no request is accepted", (): void => {
  withAllowedHosts("  ", () => {
    assert.throws(
      () => parseChatSandboxBashRequest(request({})),
      new RegExp(`${SANDBOX_OBJECT_HOSTS_ENV_VAR} is not set`),
    );
  });
});

test("a file set the two mounts cannot represent is refused", (): void => {
  withAllowedHosts(ALLOWED_HOST, () => {
    assert.throws(
      () => parseChatSandboxBashRequest(request({
        files: [file({ path: "/work/a" }), file({ path: "/work/a/b" })],
      })),
      /both as a file and as the parent directory/,
    );
    assert.throws(
      () => parseChatSandboxBashRequest(request({ files: [file({}), file({})] })),
      /is listed twice/,
    );
    assert.throws(
      () => parseChatSandboxBashRequest(request({
        writeSlots: [
          { slotId: "slot-0", putUrl: `https://${ALLOWED_HOST}/one` },
          { slotId: "slot-0", putUrl: `https://${ALLOWED_HOST}/two` },
        ],
      })),
      /repeats the slotId/,
    );
    assert.throws(
      () => parseChatSandboxBashRequest(request({ files: [file({ path: "/work/../etc/passwd" })] })),
      /does not match its schema/,
    );
    assert.throws(
      () => parseChatSandboxBashRequest(request({ files: [file({ path: "/etc/passwd" })] })),
      /does not match its schema/,
    );
  });
});

/** Files just inside the per-file bound, so only the aggregate can refuse them. */
const largeFiles = (mount: string, count: number): ReadonlyArray<unknown> =>
  Array.from({ length: count }, (_unused, index) => file({
    path: `${mount}/f${String(index)}.bin`,
    sizeBytes: SANDBOX_FILE_MAX_BYTES,
  }));

test("a /work set larger than one command may seed is refused", (): void => {
  withAllowedHosts(ALLOWED_HOST, () => {
    // Six files of 100 MB: each legal on its own, 629145600 bytes together.
    assert.throws(
      () => parseChatSandboxBashRequest(request({ files: largeFiles("/work", 6) })),
      /\/work would hold 629145600 bytes, past the 536870912 byte limit/,
    );
    // Five of them fit, so the refusal is the aggregate and not the per-file bound.
    assert.equal(parseChatSandboxBashRequest(request({ files: largeFiles("/work", 5) })).files.length, 5);
  });
});

// The converse of the governing invariant: anything the sandbox accepts back,
// it must be able to re-save. A file over the per-file bound was seedable and
// then refused on every attempt to modify it, freezing it with no way out.
test("a file larger than one command may save is refused", (): void => {
  withAllowedHosts(ALLOWED_HOST, () => {
    for (const mount of ["/work", "/files"]) {
      assert.throws(
        () => parseChatSandboxBashRequest(request({
          files: [file({ path: `${mount}/big.bin`, sizeBytes: SANDBOX_FILE_MAX_BYTES + 1 })],
        })),
        /104857601 bytes exceeds the 104857600 byte limit for one stored file/,
        `${mount} must refuse a file past the per-file bound`,
      );
    }
    assert.equal(
      parseChatSandboxBashRequest(request({
        files: [file({ path: "/work/big.bin", sizeBytes: SANDBOX_FILE_MAX_BYTES })],
      })).files.length,
      1,
    );
  });
});

// /files is read into memory and never evicted, so without an aggregate ceiling
// a `grep -r /files` over enough originals exhausts the function and the kernel
// kills the process serving the chat session mid-command. Each mount is counted
// on its own: a /files set at its own ceiling must not be refused for /work.
test("a /files set larger than one command may read is refused", (): void => {
  withAllowedHosts(ALLOWED_HOST, () => {
    assert.throws(
      () => parseChatSandboxBashRequest(request({ files: largeFiles("/files", 6) })),
      /\/files files total 629145600 bytes/,
    );

    // Each mount is counted on its own, so a /files set at its own ceiling must
    // not be refused because of /work, or the other way round.
    const bothAtTheirCeiling = parseChatSandboxBashRequest(request({
      files: [...largeFiles("/files", 5), ...largeFiles("/work", 5)],
    }));
    assert.equal(bothAtTheirCeiling.files.length, 10);
  });
});

// One session id is one child process, so a caller that reused an id across two
// chats would serve both from one process. The sandbox cannot tell that from
// correct use, so it refuses anything that is not the id it expects.
test("a sessionId that is not a chat session id is refused", (): void => {
  withAllowedHosts(ALLOWED_HOST, () => {
    for (const sessionId of ["s1", "", `${SESSION_ID} `, SESSION_ID.toUpperCase(), 7]) {
      assert.throws(
        () => parseChatSandboxBashRequest(request({ sessionId })),
        /does not match its schema/,
        `sessionId ${JSON.stringify(sessionId)} must be refused`,
      );
    }
    assert.equal(parseChatSandboxBashRequest(request({})).sessionId, SESSION_ID);
  });
});

// The URL parser drops an explicit default port, so the two sides of the
// comparison have to be normalized the same way or an allowlist spelled with
// one would match nothing at all.
test("the host allowlist and the URL agree on a default port", (): void => {
  withAllowedHosts(`${ALLOWED_HOST}:443`, () => {
    const parsed = parseChatSandboxBashRequest(request({
      files: [file({ getUrl: `https://${ALLOWED_HOST}/sessions/s1/a` })],
    }));
    assert.equal(parsed.files.length, 1);
  });
  withAllowedHosts(ALLOWED_HOST, () => {
    const parsed = parseChatSandboxBashRequest(request({
      files: [file({ getUrl: `https://${ALLOWED_HOST}:443/sessions/s1/a` })],
    }));
    assert.equal(parsed.files.length, 1);
  });
  // A non-default port still has to match, and an entry that is not a host at
  // all is an operator error rather than an allowlist that quietly matches
  // nothing.
  withAllowedHosts("localhost:9000", () => {
    const onPort = {
      files: [file({ getUrl: "https://localhost:9000/a" })],
      writeSlots: [{ slotId: "slot-0", putUrl: "https://localhost:9000/slot-0" }],
    };
    assert.equal(parseChatSandboxBashRequest(request(onPort)).files.length, 1);
    assert.throws(
      () => parseChatSandboxBashRequest(request({
        ...onPort,
        files: [file({ getUrl: "https://localhost/a" })],
      })),
      /not one of the object-storage hosts/,
    );
  });
  withAllowedHosts("https://bucket.example/prefix", () => {
    assert.throws(
      () => parseChatSandboxBashRequest(request({})),
      /carries more than a host and a port/,
    );
  });
});

type DocumentRequestOverrides = Readonly<{
  source?: unknown;
  writeSlots?: ReadonlyArray<unknown>;
  page?: unknown;
}>;

const prepareRequest = (overrides: DocumentRequestOverrides): unknown => ({
  operation: "prepare",
  source: file({ path: "/files/statement.pdf" }),
  writeSlots: [{ slotId: "slot-0", putUrl: `https://${ALLOWED_HOST}/sessions/s1/slot-0` }],
  ...overrides,
});

const pdfPageRequest = (overrides: DocumentRequestOverrides): unknown => ({
  operation: "pdf_page",
  source: file({ path: "/files/statement.pdf" }),
  page: 2,
  ...overrides,
});

// The host allowlist is the whole boundary for a function with unrestricted
// egress, so each operation has to be checked on its own: a new one that parsed
// its payload without reaching the allowlist would be a hole no schema sees.
test("a document operation refuses a pre-signed URL outside the allowlist", (): void => {
  withAllowedHosts(ALLOWED_HOST, () => {
    assert.equal(parseChatSandboxPrepareRequest(prepareRequest({})).writeSlots.length, 1);
    assert.equal(parseChatSandboxPdfPageRequest(pdfPageRequest({})).page, 2);
    assert.throws(
      () => parseChatSandboxPrepareRequest(prepareRequest({
        source: file({ getUrl: "https://attacker.example/x" }),
      })),
      /not one of the object-storage hosts/,
    );
    assert.throws(
      () => parseChatSandboxPrepareRequest(prepareRequest({
        writeSlots: [{ slotId: "slot-0", putUrl: "https://attacker.example/x" }],
      })),
      /not one of the object-storage hosts/,
    );
    assert.throws(
      () => parseChatSandboxPdfPageRequest(pdfPageRequest({
        source: file({ getUrl: "https://attacker.example/x" }),
      })),
      /not one of the object-storage hosts/,
    );
  });
});

// The caller mints the slots before it can know how many parts the source has,
// so both ends of that bound are the contract's and not the caller's guess.
test("a prepare request with no slots, or more than one source may need, is refused", (): void => {
  withAllowedHosts(ALLOWED_HOST, () => {
    assert.throws(
      () => parseChatSandboxPrepareRequest(prepareRequest({ writeSlots: [] })),
      /does not match its schema/,
    );
    assert.throws(
      () => parseChatSandboxPrepareRequest(prepareRequest({
        writeSlots: Array.from({ length: SANDBOX_PREPARE_MAX_DERIVATIVES + 1 }, (_unused, index) => ({
          slotId: `slot-${String(index)}`,
          putUrl: `https://${ALLOWED_HOST}/sessions/s1/slot-${String(index)}`,
        })),
      })),
      /does not match its schema/,
    );
    assert.throws(
      () => parseChatSandboxPrepareRequest(prepareRequest({
        writeSlots: [
          { slotId: "slot-0", putUrl: `https://${ALLOWED_HOST}/one` },
          { slotId: "slot-0", putUrl: `https://${ALLOWED_HOST}/two` },
        ],
      })),
      /repeats the slotId/,
    );
  });
});

// A page outside the document is answered by the operation with the real page
// count, below the first page as much as past the last, so only what a page
// number cannot be at all is refused here: a schema rejection is raised out of
// the handler and carries no page count the model could use.
test("a pdf_page request with a page that is not a whole number is refused", (): void => {
  withAllowedHosts(ALLOWED_HOST, () => {
    for (const page of [1.5, "2", null]) {
      assert.throws(
        () => parseChatSandboxPdfPageRequest(pdfPageRequest({ page })),
        /does not match its schema/,
        `page ${JSON.stringify(page)} must be refused`,
      );
    }
    for (const page of [0, -1, 10_000]) {
      assert.equal(parseChatSandboxPdfPageRequest(pdfPageRequest({ page })).page, page);
    }
  });
});

// The handler routes on this before any schema runs, and each operation reaches
// different code with a different set of pre-signed URLs, so an unknown
// operation must not read as the one that happens to be checked first.
test("only the operations this sandbox serves can be read from a payload", (): void => {
  assert.deepEqual(
    SANDBOX_OPERATIONS.map((operation) => readChatSandboxOperation({ operation })),
    ["bash", "prepare", "pdf_page"],
  );
  for (const payload of [{ operation: "sql" }, { operation: "" }, {}, null, "bash"]) {
    assert.throws(
      () => readChatSandboxOperation(payload),
      /names no operation this sandbox serves/,
      `${JSON.stringify(payload)} must be refused`,
    );
  }
});

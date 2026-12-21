import assert from "node:assert/strict";
import test from "node:test";
import { ECB_RECENT_URL } from "./config";
import { isRecentEcbProviderError, recoverEcbRates } from "./fetchers/ecb";
import { parseEcbXml } from "./fetchers/ecbParsing";

const DATE = "2026-04-02";
const XML = `<Envelope><Cube><Cube time="${DATE}"><Cube currency="USD" rate="1.2"/></Cube></Cube></Envelope>`;

test("ECB recovery rejects invalid publications without attempting SDMX or persistence", async (t) => {
  const invalid = [
    "",
    "<html>Unavailable</html>",
    XML.slice(0, -5),
    XML.replace(DATE, "2026-02-29"),
    XML.replace("USD", "CAD"),
    ...["0", "-1", "Infinity", "NaN", "1.2x"].map((value) => XML.replace("1.2", value)),
  ];
  const requests: string[] = [];
  for (const body of invalid) {
    const fetch = t.mock.method(globalThis, "fetch", async (url: string) => {
      requests.push(url);
      return new Response(body);
    });
    await assert.rejects(recoverEcbRates({
      expectedDate: DATE, staleCurrencies: [{ currency: "EUR", latestStoredDate: "2026-04-01" }],
    }), (error) => {
      assert.ok(error instanceof Error && isRecentEcbProviderError(error));
      assert.ok(error.cause instanceof Error);
      return true;
    });
    fetch.mock.restore();
  }
  assert.deepEqual(requests, invalid.map(() => ECB_RECENT_URL));
});

test("ECB filters later dates and rejects missing publications inside an update", () => {
  const later = XML.replace(DATE, "2026-04-08");
  assert.deepEqual(parseEcbXml(later, ["USD"], DATE, DATE).rates, []);
  const gap = XML.replace("</Cube></Envelope>", '<Cube time="2026-04-08"><Cube currency="USD" rate="1.3"/></Cube></Cube></Envelope>');
  assert.throws(() => parseEcbXml(gap, ["USD"], DATE, "2026-04-08"), /missing publication for 2026-04-07/);
});

test("ECB retries transient failures and accepts a valid feed before publication", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(XML));
  fetch.mock.mockImplementationOnce(async () => new Response("", { status: 503 }));
  assert.equal(await recoverEcbRates({
    expectedDate: "2026-04-07", staleCurrencies: [{ currency: "EUR", latestStoredDate: DATE }],
  }), 0);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(warn.mock.callCount(), 1);
});

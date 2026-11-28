import assert from "node:assert/strict";
import test from "node:test";

import { initI18n } from "@/i18n/i18nConfig";
import { getMessages } from "@/i18n/serverT";
import { DEFAULT_USER_SETTINGS } from "@/lib/locale";
import { readSettingsError, SETTINGS_ERROR_CODE_HEADER } from "@/lib/settingsErrors";
import {
  postEnableMonthlyCategoryShareRouteWithDeps,
  putMonthlyCategoryShareIndexingRouteWithDeps,
  putMonthlyCategoryShareItemsRouteWithDeps,
  putMonthlyCategoryShareSettingsRouteWithDeps,
  type MonthlyCategoryShareRouteDependencies,
} from "@/server/api/monthlyCategoryShareSettings";
import type { MonthlyCategoryShareSettingsResponse } from "@/server/community/monthlyCategoryShareTypes";
import { createInvalidMonthlyShareMonthRangeError } from "@/server/community/monthlyCategoryShares";

const createResponsePayload = (): MonthlyCategoryShareSettingsResponse => ({
  settings: {
    enabled: false,
    indexingEnabled: false,
    displayLabel: "",
    monthFrom: "2026-01",
    monthTo: null,
  },
  dashboardUrl: "http://localhost/share/monthly/token",
  jsonUrl: "http://localhost/api/share/monthly/token?monthFrom=2026-01&monthTo=2027-12",
  selectedItems: [],
  availableSpendCategories: ["Food"],
});

const createDependencies = (
  overrides: Partial<MonthlyCategoryShareRouteDependencies>,
): MonthlyCategoryShareRouteDependencies => ({
  getMonthlyCategoryShareSettings: overrides.getMonthlyCategoryShareSettings ?? (async () => {
    throw new Error("Unexpected getMonthlyCategoryShareSettings call");
  }),
  updateMonthlyCategoryShareSettings: overrides.updateMonthlyCategoryShareSettings ?? (async () => {
    throw new Error("Unexpected updateMonthlyCategoryShareSettings call");
  }),
  replaceMonthlyCategoryShareItems: overrides.replaceMonthlyCategoryShareItems ?? (async () => {
    throw new Error("Unexpected replaceMonthlyCategoryShareItems call");
  }),
  enableMonthlyCategoryShare: overrides.enableMonthlyCategoryShare ?? (async () => {
    throw new Error("Unexpected enableMonthlyCategoryShare call");
  }),
  disableMonthlyCategoryShare: overrides.disableMonthlyCategoryShare ?? (async () => {
    throw new Error("Unexpected disableMonthlyCategoryShare call");
  }),
  updateMonthlyCategoryShareIndexing: overrides.updateMonthlyCategoryShareIndexing ?? (async () => {
    throw new Error("Unexpected updateMonthlyCategoryShareIndexing call");
  }),
  rotateMonthlyCategoryShareToken: overrides.rotateMonthlyCategoryShareToken ?? (async () => {
    throw new Error("Unexpected rotateMonthlyCategoryShareToken call");
  }),
  getUserSettings: overrides.getUserSettings ?? (async () => {
    throw new Error("Unexpected getUserSettings call");
  }),
});

const createJsonRequest = (
  path: string,
  method: string,
  body: unknown,
  cookie: string | null,
): Request => {
  const headers = new Headers({ "content-type": "application/json" });
  headers.set("x-user-id", "user-1");
  headers.set("x-workspace-id", "workspace-1");
  if (cookie !== null) {
    headers.set("cookie", cookie);
  }
  return new Request(`http://localhost${path}`, {
    method,
    headers,
    body: JSON.stringify(body),
  });
};

test("postEnableMonthlyCategoryShareRouteWithDeps rejects a phrase from the wrong locale", async (): Promise<void> => {
  let enableCalled = false;
  const response = await postEnableMonthlyCategoryShareRouteWithDeps(
    createJsonRequest(
      "/api/community/monthly-category-share/enable",
      "POST",
      { confirmationPhrase: "make public" },
      "locale=ru",
    ),
    createDependencies({
      getUserSettings: async () => ({
        locale: "ru",
        numberFormat: "1,234.56",
        dateFormat: "YYYY-MM-DD",
        autoFilterDelayMinutes: 2,
        theme: "system",
        lowercase: false,
      }),
      enableMonthlyCategoryShare: async () => {
        enableCalled = true;
        return createResponsePayload();
      },
    }),
  );

  assert.equal(response.status, 400);
  assert.equal(response.headers.get(SETTINGS_ERROR_CODE_HEADER), "confirmation_phrase_mismatch");
  assert.equal(await response.text(), "Confirmation phrase does not match");
  assert.equal(enableCalled, false);
});

test("putMonthlyCategoryShareIndexingRouteWithDeps identifies a mismatched phrase", async (): Promise<void> => {
  const response = await putMonthlyCategoryShareIndexingRouteWithDeps(
    createJsonRequest(
      "/api/community/monthly-category-share/indexing",
      "PUT",
      { indexingEnabled: true, confirmationPhrase: "make public" },
      "locale=en",
    ),
    createDependencies({
      getUserSettings: async () => ({
        locale: "en",
        numberFormat: "1,234.56",
        dateFormat: "YYYY-MM-DD",
        autoFilterDelayMinutes: 2,
        theme: "system",
        lowercase: false,
      }),
    }),
  );

  assert.equal(response.status, 400);
  assert.equal(response.headers.get(SETTINGS_ERROR_CODE_HEADER), "confirmation_phrase_mismatch");
  assert.equal(await response.text(), "Confirmation phrase does not match");
});

test("both sharing confirmations accept canonically equivalent accents and require exact case and spaces", async (): Promise<void> => {
  let accepted = 0;
  const dependencies = createDependencies({
    getUserSettings: async () => ({ ...DEFAULT_USER_SETTINGS, locale: "pt-BR" }),
    enableMonthlyCategoryShare: async () => {
      accepted += 1;
      return createResponsePayload();
    },
    updateMonthlyCategoryShareIndexing: async (_userId, _workspaceId, indexingEnabled) => {
      assert.equal(indexingEnabled, true);
      accepted += 1;
      return createResponsePayload();
    },
  });
  const messages = getMessages("pt-BR");
  const requestLink = (confirmationPhrase: string): Promise<Response> =>
    postEnableMonthlyCategoryShareRouteWithDeps(createJsonRequest(
      "/api/community/monthly-category-share/enable", "POST", { confirmationPhrase }, null,
    ), dependencies);
  const requestIndexing = (confirmationPhrase: string): Promise<Response> =>
    putMonthlyCategoryShareIndexingRouteWithDeps(createJsonRequest(
      "/api/community/monthly-category-share/indexing", "PUT", { indexingEnabled: true, confirmationPhrase }, null,
    ), dependencies);
  const confirmations = [
    { phrase: messages["publicShare.confirmPublicLinkPhrase"], request: requestLink },
    { phrase: messages["publicShare.confirmSearchIndexingPhrase"], request: requestIndexing },
  ];

  for (const { phrase, request } of confirmations) {
    const decomposed = phrase.normalize("NFD");
    assert.notEqual(decomposed, phrase);
    for (const mismatch of [phrase.toUpperCase(), `${phrase} `, decomposed.replace(/\p{M}/gu, "")]) {
      const response = await request(mismatch);
      assert.equal(response.status, 400);
      assert.equal(response.headers.get(SETTINGS_ERROR_CODE_HEADER), "confirmation_phrase_mismatch");
    }
    assert.equal((await request(decomposed)).status, 200);
  }
  assert.equal(accepted, 2);
});

test("monthly share settings identify reversed months in full and partial updates", async (): Promise<void> => {
  const path = "/api/community/monthly-category-share";
  const { t } = initI18n("es", getMessages("es"));
  const fullUpdate = await putMonthlyCategoryShareSettingsRouteWithDeps(
    createJsonRequest(path, "PUT", { monthFrom: "2026-02", monthTo: "2026-01" }, "locale=es"),
    createDependencies({}),
  );
  const partialUpdate = await putMonthlyCategoryShareSettingsRouteWithDeps(
    createJsonRequest(path, "PUT", { monthTo: "2026-01" }, "locale=es"),
    createDependencies({
      updateMonthlyCategoryShareSettings: async () => {
        throw createInvalidMonthlyShareMonthRangeError();
      },
    }),
  );

  for (const response of [fullUpdate, partialUpdate]) {
    assert.equal(response.status, 400);
    assert.equal(response.headers.get(SETTINGS_ERROR_CODE_HEADER), "invalid_month_range");
    assert.equal(await response.clone().text(), "monthTo must be the same as or after monthFrom");
    assert.equal(await readSettingsError(response, t), "The end month must be the same as or after the start month.");
  }
});

test("postEnableMonthlyCategoryShareRouteWithDeps accepts the localized public-link phrase", async (): Promise<void> => {
  const originalCorsOrigin = process.env.CORS_ORIGIN;
  delete process.env.CORS_ORIGIN;
  let receivedContext: ReadonlyArray<string> | null = null;
  try {
    const response = await postEnableMonthlyCategoryShareRouteWithDeps(
      createJsonRequest(
        "/api/community/monthly-category-share/enable",
        "POST",
        { confirmationPhrase: "make public" },
        "locale=en",
      ),
      createDependencies({
        getUserSettings: async () => ({
          locale: "en",
          numberFormat: "1,234.56",
          dateFormat: "YYYY-MM-DD",
          autoFilterDelayMinutes: 2,
          theme: "system",
          lowercase: false,
        }),
        enableMonthlyCategoryShare: async (userId, workspaceId, appOrigin) => {
          receivedContext = [userId, workspaceId, appOrigin];
          return createResponsePayload();
        },
      }),
    );

    assert.equal(response.status, 200);
    assert.deepEqual(receivedContext, ["user-1", "workspace-1", "http://localhost"]);
    assert.deepEqual(await response.json(), createResponsePayload());
  } finally {
    if (originalCorsOrigin === undefined) {
      delete process.env.CORS_ORIGIN;
    } else {
      process.env.CORS_ORIGIN = originalCorsOrigin;
    }
  }
});

test("putMonthlyCategoryShareItemsRouteWithDeps rejects income selections in V1", async (): Promise<void> => {
  let replaceCalled = false;
  const response = await putMonthlyCategoryShareItemsRouteWithDeps(
    createJsonRequest(
      "/api/community/monthly-category-share/items",
      "PUT",
      {
        items: [
          { direction: "income", category: "Salary", accessLevel: "monthly_values" },
        ],
      },
      "locale=en",
    ),
    createDependencies({
      replaceMonthlyCategoryShareItems: async () => {
        replaceCalled = true;
        return createResponsePayload();
      },
    }),
  );

  assert.equal(response.status, 400);
  assert.equal(await response.text(), "items[].direction must be 'spend'");
  assert.equal(replaceCalled, false);
});

test("putMonthlyCategoryShareItemsRouteWithDeps requires explicit item access levels", async (): Promise<void> => {
  let replaceCalled = false;
  const response = await putMonthlyCategoryShareItemsRouteWithDeps(
    createJsonRequest(
      "/api/community/monthly-category-share/items",
      "PUT",
      {
        items: [
          { direction: "spend", category: "Food" },
        ],
      },
      "locale=en",
    ),
    createDependencies({
      replaceMonthlyCategoryShareItems: async () => {
        replaceCalled = true;
        return createResponsePayload();
      },
    }),
  );

  assert.equal(response.status, 400);
  assert.equal(await response.text(), "items[].accessLevel must be 'category_only' or 'monthly_values'");
  assert.equal(replaceCalled, false);
});

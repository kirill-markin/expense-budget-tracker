import assert from "node:assert/strict";
import test from "node:test";

import { ApiRouteError } from "@/server/api/errors";
import { parseUserSettingsBody, parseWorkspaceSettingsBody } from "@/server/api/settings";

test("parseUserSettingsBody accepts enabling and disabling lowercase", (): void => {
  for (const lowercase of [true, false]) {
    const result = parseUserSettingsBody({ lowercase });
    assert.equal(result.lowercase, lowercase);
    assert.equal(result.hasLowercase, true);
  }
});

test("parseUserSettingsBody preserves an absent lowercase preference", (): void => {
  const result = parseUserSettingsBody({ theme: "dark" });
  assert.equal(result.lowercase, undefined);
  assert.equal(result.hasLowercase, false);
});

test("parseUserSettingsBody rejects non-boolean lowercase preferences", (): void => {
  for (const lowercase of ["true", "false", 1, 0, null, {}]) {
    assert.throws(() => parseUserSettingsBody({ lowercase }), (error: unknown): boolean => {
      assert.ok(error instanceof ApiRouteError);
      assert.equal(error.status, 400);
      return true;
    });
  }
});

test("parseUserSettingsBody accepts the space-dot number format", (): void => {
  const result = parseUserSettingsBody({ numberFormat: "1 234.56" });

  assert.equal(result.numberFormat, "1 234.56");
  assert.equal(result.hasNumberFormat, true);
  assert.equal(result.hasAutoFilterDelayMinutes, false);
});

test("parseUserSettingsBody rejects an unsupported number format", (): void => {
  assert.throws(
    () => parseUserSettingsBody({ numberFormat: "1_234.56" }),
    (error: unknown): boolean => {
      assert.ok(error instanceof ApiRouteError);
      assert.equal(error.status, 400);
      assert.match(error.publicMessage, /^Invalid numberFormat\./);
      return true;
    },
  );
});

test("parseUserSettingsBody accepts supported auto filter delay values", (): void => {
  const supportedValues: ReadonlyArray<number> = [1, 2, 5, 10, 30];

  for (const value of supportedValues) {
    const result = parseUserSettingsBody({ autoFilterDelayMinutes: value });

    assert.equal(result.autoFilterDelayMinutes, value);
    assert.equal(result.hasAutoFilterDelayMinutes, true);
  }
});

test("parseUserSettingsBody accepts null auto filter delay", (): void => {
  const result = parseUserSettingsBody({ autoFilterDelayMinutes: null });

  assert.equal(result.autoFilterDelayMinutes, null);
  assert.equal(result.hasAutoFilterDelayMinutes, true);
});

test("parseUserSettingsBody preserves absent auto filter delay", (): void => {
  const result = parseUserSettingsBody({ dateFormat: "YYYY-MM-DD" });

  assert.equal(result.autoFilterDelayMinutes, undefined);
  assert.equal(result.hasAutoFilterDelayMinutes, false);
});

test("parseUserSettingsBody rejects unsupported auto filter delay values", (): void => {
  const invalidValues: ReadonlyArray<unknown> = [0, -1, 3, "2", true, { value: 2 }];

  for (const value of invalidValues) {
    assert.throws(
      () => parseUserSettingsBody({ autoFilterDelayMinutes: value }),
      (error: unknown): boolean => {
        assert.ok(error instanceof ApiRouteError);
        assert.equal(error.status, 400);
        assert.match(error.publicMessage, /^Invalid autoFilterDelayMinutes\./);
        return true;
      },
    );
  }
});

test("parseUserSettingsBody preserves the saved locale ID for Simplified Chinese", (): void => {
  for (const locale of ["zh", "zh-Hans"]) {
    const result = parseUserSettingsBody({ locale });
    assert.equal(result.locale, "zh");
    assert.equal(result.hasLocale, true);
  }
});

test("parseUserSettingsBody stores the canonical locale ID for the new script and region tags", (): void => {
  for (const [locale, expected] of [["zh-hant", "zh-Hant"], ["pt-br", "pt-BR"]]) {
    const result = parseUserSettingsBody({ locale });
    assert.equal(result.locale, expected);
    assert.equal(result.hasLocale, true);
  }
});

test("parseUserSettingsBody rejects unregistered regional preferences", (): void => {
  assert.throws(
    () => parseUserSettingsBody({ locale: "es-MX" }),
    (error: unknown): boolean => {
      assert.ok(error instanceof ApiRouteError);
      assert.equal(error.status, 400);
      assert.match(error.publicMessage, /^Invalid locale\./);
      return true;
    },
  );
});

test("workspace Filtered opt-in and category selection can be updated independently", (): void => {
  for (const filteredModeEnabled of [true, false]) {
    const result = parseWorkspaceSettingsBody({ filteredModeEnabled });
    assert.equal(result.filteredModeEnabled, filteredModeEnabled);
    assert.equal(result.hasFilteredCategories, false);
  }

  for (const filteredCategories of [["Groceries"], [], null]) {
    const result = parseWorkspaceSettingsBody({ filteredCategories });
    assert.equal(result.filteredModeEnabled, undefined);
    assert.equal(result.hasFilteredCategories, true);
    assert.deepEqual(result.filteredCategories, filteredCategories);
  }

  for (const filteredModeEnabled of ["false", null]) {
    assert.throws(
      () => parseWorkspaceSettingsBody({ filteredModeEnabled }),
      (error: unknown): boolean => error instanceof ApiRouteError && error.status === 400,
    );
  }
});

test("workspace Filtered category edits accept a change without replacing the selection", (): void => {
  const filteredCategoryChanges = { add: ["", "Dining"], remove: ["Groceries"] };
  const result = parseWorkspaceSettingsBody({ filteredModeEnabled: true, filteredCategoryChanges });

  assert.equal(result.filteredModeEnabled, true);
  assert.equal(result.hasFilteredCategories, false);
  assert.deepEqual(result.filteredCategoryChanges, filteredCategoryChanges);
  const removeEmptyCategory = { add: [], remove: [""] };
  assert.deepEqual(
    parseWorkspaceSettingsBody({ filteredCategoryChanges: removeEmptyCategory }).filteredCategoryChanges,
    removeEmptyCategory,
  );

  for (const input of [
    { filteredCategoryChanges, filteredCategories: null },
    { filteredCategoryChanges: { add: [], remove: [] } },
    { filteredCategoryChanges: { add: ["Dining"], remove: ["Dining"] } },
    { filteredCategoryChanges: { add: [null], remove: [] } },
  ]) {
    assert.throws(
      () => parseWorkspaceSettingsBody(input),
      (error: unknown): boolean => error instanceof ApiRouteError && error.status === 400,
    );
  }
});

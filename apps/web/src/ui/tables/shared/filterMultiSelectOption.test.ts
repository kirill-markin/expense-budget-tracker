import assert from "node:assert/strict";
import test from "node:test";

import { createFilterOptionMatcher, type FilterMultiSelectOption } from "./filterMultiSelectOption";

test("Turkish option search uses locale-independent casing for codes", (): void => {
  const currency: FilterMultiSelectOption = { value: "IDR", label: "IDR", searchCode: "IDR" };
  const kind: FilterMultiSelectOption = { value: "income", label: "Gelir", searchCode: "income" };

  assert.equal(createFilterOptionMatcher("idr", "tr")(currency), true);
  assert.equal(createFilterOptionMatcher("INCOME", "tr")(kind), true);
  assert.equal(createFilterOptionMatcher("GELİR", "tr")(kind), true);
});

test("Turkish option search preserves dotted and dotless I for names", (): void => {
  const name: FilterMultiSelectOption = { value: "Işık", label: "Işık" };

  assert.equal(createFilterOptionMatcher("ışık", "tr")(name), true);
  assert.equal(createFilterOptionMatcher("işık", "tr")(name), false);
});

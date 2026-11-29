import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

import { readWorkspaceSettingsFixture } from "./fixtures/workspaceSettings";

test("enters Demo from a fresh session when workspace settings cannot load", { tag: "@no-database" }, async ({ page }) => {
  await page.goto("/transactions", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("workspace-load-error")).toBeVisible();
  await expect(page.getByTestId("transactions-filters-trigger")).toHaveCount(0);
  await expect(page.getByTestId("mode-all")).toHaveCount(0);
  await expect(page.getByTestId("mode-filtered")).toHaveCount(0);

  const demoTransactions = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/transactions"
    && response.request().method() === "GET",
  );
  await page.getByTestId("workspace-load-error-demo").click();
  await expect(page.getByTestId("mode-demo")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("workspace-load-error")).toHaveCount(0);
  await expect(page.getByTestId("transactions-filters-trigger")).toBeVisible();
  expect((await demoTransactions).ok()).toBe(true);
});

test("Select All removes stale selections and preserves concurrent category additions", { tag: "@workspace" }, async ({ page, request, baseURL }) => {
  if (baseURL === undefined) {
    throw new Error("Local Demo Playwright baseURL is required");
  }
  const { initial, save } = await readWorkspaceSettingsFixture(request, baseURL, "/api/workspace-settings");
  const { filteredModeEnabled, filteredCategories } = await initial.json() as Readonly<{
    filteredModeEnabled: boolean;
    filteredCategories: ReadonlyArray<string> | null;
  }>;
  const staleCategory = `stale-${randomUUID()}`;
  const concurrentCategory = `concurrent-${randomUUID()}`;

  await save({ filteredModeEnabled: true, filteredCategories: [staleCategory] });
  try {
    await page.goto("/settings", { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("filtered-mode-select-all")).toBeEnabled();
    await expect(page.getByTestId(`filtered-mode-category-${staleCategory}`)).toHaveCount(0);
    await page.getByTestId("filtered-mode-select-all").click();
    await save({ filteredCategories: [staleCategory, concurrentCategory] });

    const saved = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/workspace-settings"
      && response.request().method() === "PUT",
    );
    await page.getByTestId("filtered-mode-save").click();
    const response = await saved;
    expect(response.ok()).toBe(true);
    const selection = await response.json() as Readonly<{ filteredCategories: ReadonlyArray<string> }>;
    expect(selection.filteredCategories).toContain(concurrentCategory);
    expect(selection.filteredCategories).not.toContain(staleCategory);
  } finally {
    await save({ filteredModeEnabled, filteredCategories });
  }
});

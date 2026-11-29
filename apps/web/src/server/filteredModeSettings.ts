import { cache } from "react";

import { queryAs } from "@/server/db";

export type FilteredModeSettings = Readonly<{
  filteredModeEnabled: boolean;
  filteredCategories: ReadonlyArray<string> | null;
}>;

export type FilteredCategoryChanges = Readonly<{
  add: ReadonlyArray<string>;
  remove: ReadonlyArray<string>;
}>;

type FilteredModeSettingsPatch = Partial<FilteredModeSettings> & Readonly<{
  filteredCategoryChanges?: FilteredCategoryChanges;
}>;

type FilteredModeSettingsRow = Readonly<{
  filtered_mode_enabled: boolean | null;
  filtered_categories: ReadonlyArray<string> | null;
}>;

const FILTERED_MODE_COLUMNS = `
  filtered_mode_enabled,
  CASE WHEN filtered_categories IS NOT NULL THEN ARRAY(
    SELECT category FROM unnest(filtered_categories) AS selection(category)
    WHERE category ~ '[^[:space:]]'
  ) END AS filtered_categories
`;

const readFilteredModeSettings = (
  row: FilteredModeSettingsRow | undefined,
  workspaceId: string,
): FilteredModeSettings => {
  if (row === undefined) {
    throw new Error(`workspace_settings row missing for workspace ${workspaceId}`);
  }

  const categories = row.filtered_categories;
  return {
    filteredModeEnabled: row.filtered_mode_enabled ?? (categories !== null && categories.length > 0),
    filteredCategories: categories,
  };
};

export const getFilteredModeSettings = cache(async (
  userId: string,
  workspaceId: string,
): Promise<FilteredModeSettings> => {
  const result = await queryAs(
    userId,
    workspaceId,
    `SELECT ${FILTERED_MODE_COLUMNS} FROM workspace_settings WHERE workspace_id = $1`,
    [workspaceId],
  );
  return readFilteredModeSettings(result.rows[0] as FilteredModeSettingsRow | undefined, workspaceId);
});

export const getFilteredModeCategories = async (
  userId: string,
  workspaceId: string,
): Promise<ReadonlyArray<string>> => {
  const result = await queryAs(
    userId,
    workspaceId,
    `SELECT category
     FROM (
       SELECT category FROM ledger_entries WHERE workspace_id = $1
       UNION
       SELECT category FROM budget_lines WHERE workspace_id = $1
       UNION
       SELECT category FROM budget_adjustments WHERE workspace_id = $1
     ) AS categories
     WHERE category ~ '[^[:space:]]'
     ORDER BY category`,
    [workspaceId],
  );
  return result.rows.map((row: { category: string }): string => row.category);
};

export const updateFilteredModeSettings = async (
  userId: string,
  workspaceId: string,
  patch: FilteredModeSettingsPatch,
): Promise<FilteredModeSettings> => {
  const assignments: Array<string> = [];
  const params: Array<string | boolean | ReadonlyArray<string> | null> = [workspaceId];
  if (patch.filteredModeEnabled !== undefined) {
    params.push(patch.filteredModeEnabled);
    assignments.push(`filtered_mode_enabled = $${params.length}`);
  }
  if (patch.filteredCategories !== undefined) {
    params.push(patch.filteredCategories);
    assignments.push(`filtered_categories = $${params.length}`);
  }
  if (patch.filteredCategoryChanges !== undefined) {
    // The UPDATE applies edits to the current row even if chat saved while the draft was open.
    const add = params.push(patch.filteredCategoryChanges.add);
    const remove = params.push(patch.filteredCategoryChanges.remove);
    assignments.push(`filtered_categories = NULLIF(
      ARRAY(
        SELECT category FROM unnest(filtered_categories) AS saved(category)
        WHERE (category = ANY($${remove}::text[])) IS NOT TRUE
      ) || ARRAY(
        SELECT DISTINCT category FROM unnest($${add}::text[]) AS edits(category)
        WHERE (category = ANY(filtered_categories)) IS NOT TRUE
        ORDER BY category
      ),
      '{}'::text[]
    )`);
  }
  if (assignments.length === 0) {
    throw new Error(`No Filtered mode settings to update for workspace ${workspaceId}`);
  }

  const result = await queryAs(
    userId,
    workspaceId,
    `UPDATE workspace_settings SET ${assignments.join(", ")} WHERE workspace_id = $1
     RETURNING ${FILTERED_MODE_COLUMNS}`,
    params,
  );
  return readFilteredModeSettings(result.rows[0] as FilteredModeSettingsRow | undefined, workspaceId);
};

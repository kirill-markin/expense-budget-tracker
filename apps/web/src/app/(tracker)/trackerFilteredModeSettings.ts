import { headers } from "next/headers";
import { unstable_rethrow } from "next/navigation";
import { cache } from "react";

import { isDemoMode } from "@/lib/demoMode";
import { getFilteredModeSettings, type FilteredModeSettings } from "@/server/filteredModeSettings";
import { log } from "@/server/logger";
import { extractUserIdFromHeaders, extractWorkspaceIdFromHeaders } from "@/server/userId";

export const unavailableFilteredModeSettings: FilteredModeSettings = {
  filteredModeEnabled: false,
  filteredCategories: null,
};

// Next.js can render page segments without their layout, including in the RSC payload.
export const loadTrackerFilteredModeSettings = cache(async (): Promise<FilteredModeSettings | null> => {
  if (await isDemoMode()) return unavailableFilteredModeSettings;

  const headersList = await headers();
  const userId = extractUserIdFromHeaders(headersList);
  const workspaceId = extractWorkspaceIdFromHeaders(headersList);
  try {
    return await getFilteredModeSettings(userId, workspaceId);
  } catch (error) {
    unstable_rethrow(error);
    log({
      domain: "tracker",
      action: "workspace_load_failed",
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
});

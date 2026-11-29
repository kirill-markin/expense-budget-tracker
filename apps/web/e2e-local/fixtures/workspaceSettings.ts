import type { APIRequestContext, APIResponse } from "@playwright/test";

import { CSRF_COOKIE_NAME } from "../../src/lib/csrf";

type SettingsPath = "/api/user-settings" | "/api/workspace-settings";
type SettingsPatch = Readonly<{
  locale?: string;
  filteredModeEnabled?: boolean;
  filteredCategories?: ReadonlyArray<string> | null;
}>;

export const readWorkspaceSettingsFixture = async (
  request: APIRequestContext,
  baseURL: string,
  path: SettingsPath,
): Promise<Readonly<{
  initial: APIResponse;
  save: (data: SettingsPatch) => Promise<void>;
}>> => {
  const initial = await request.get(path);
  if (!initial.ok()) {
    throw new Error(`Could not read ${path} from the migrated workspace test database: HTTP ${initial.status()}`);
  }
  const csrfCookie = initial.headersArray()
    .filter(({ name }) => name.toLowerCase() === "set-cookie")
    .map(({ value }) => value.split(";", 1)[0])
    .find((cookie) => cookie.startsWith(`${CSRF_COOKIE_NAME}=`));
  if (csrfCookie === undefined) {
    throw new Error(`Missing CSRF cookie in the initial ${path} response`);
  }
  const save = async (data: SettingsPatch): Promise<void> => {
    const response = await request.put(path, {
      headers: {
        Origin: baseURL,
        Cookie: csrfCookie,
        "X-CSRF-Token": csrfCookie.slice(CSRF_COOKIE_NAME.length + 1),
      },
      data,
    });
    if (!response.ok()) {
      throw new Error(`Could not save ${path} in the workspace test database: HTTP ${response.status()}: ${await response.text()}`);
    }
  };
  return { initial, save };
};

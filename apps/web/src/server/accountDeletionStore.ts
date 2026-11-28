import { query } from "@/server/db/pool";

export type AccountDeletionState = "available" | "deleted" | "unavailable";

export const isAccountDeletionMigrationPending = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "42883";

export const getAccountDeletionState = async (userId: string): Promise<AccountDeletionState> => {
  try {
    const result = await query("SELECT public.is_account_deleted($1) AS deleted", [userId]);
    const deleted = result.rows[0]?.deleted;
    if (typeof deleted !== "boolean") throw new Error("Account deletion status returned no boolean");
    return deleted ? "deleted" : "available";
  } catch (error) {
    // The ECS rollout precedes the migration. The control stays hidden during that window.
    if (isAccountDeletionMigrationPending(error)) return "unavailable";
    throw error;
  }
};

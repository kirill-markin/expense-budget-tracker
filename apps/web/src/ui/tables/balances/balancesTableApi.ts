import {
  ACCOUNT_METADATA_ACCOUNT_TYPE_VALUES,
  ACCOUNT_METADATA_GROUP_VALUES,
  ACCOUNT_METADATA_LIQUIDITY_VALUES,
  type AccountMetadataAccountType,
  type AccountMetadataGroup,
  type AccountMetadataLiquidity,
} from "@expense-budget-tracker/agent-shared";
import { z } from "zod";

import { fetchWithCsrf } from "@/lib/csrf";
import { buildLiveDataUrl, fetchLiveData } from "@/lib/liveDataFetch";
import { readBrowserDataResponse } from "@/lib/sentryBrowser";

import type { AccountRow, BalancesSummaryResult } from "@/server/balances/getBalancesSummary";

const balancesSummarySchema: z.ZodType<BalancesSummaryResult> = z.object({
  accounts: z.array(z.object({
    accountId: z.string(),
    currency: z.string(),
    liquidity: z.enum(ACCOUNT_METADATA_LIQUIDITY_VALUES),
    accountType: z.enum(ACCOUNT_METADATA_ACCOUNT_TYPE_VALUES),
    accountGroup: z.enum(ACCOUNT_METADATA_GROUP_VALUES),
    status: z.enum(["active", "inactive"]),
    balance: z.number(),
    balanceReport: z.number().nullable(),
    lastTransactionTs: z.string().nullable(),
    overdue: z.boolean(),
  })),
  totals: z.array(z.object({
    currency: z.string(),
    balance: z.number(),
    balancePositive: z.number(),
    balanceNegative: z.number(),
    balanceReport: z.number().nullable(),
    hasUnconvertible: z.boolean(),
    unconvertibleCurrencies: z.array(z.string()),
  })),
  conversionWarnings: z.array(z.object({ currency: z.string(), reason: z.string() })),
});

export const saveAccountMetadata = async (
  accountId: string,
  liquidity: AccountMetadataLiquidity,
  accountType: AccountMetadataAccountType,
): Promise<void> => {
  const response = await fetchWithCsrf("/api/account-metadata", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accountId, liquidity, accountType }),
  });
  await readBrowserDataResponse(response, "Database update failed",
    (body) => `Failed to save account metadata: ${response.status} ${body}`, async () => undefined);
};

export const saveAccountGroup = async (accountId: string, accountGroup: AccountMetadataGroup): Promise<void> => {
  const response = await fetchWithCsrf("/api/account-metadata/account-group", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accountId, accountGroup }),
  });
  await readBrowserDataResponse(response, "Database update failed",
    (body) => `Failed to save account group: ${response.status} ${body}`, async () => undefined);
};

export const fetchBalancesSummary = async (
  refreshToken: string,
): Promise<BalancesSummaryResult> => {
  const response = await fetchLiveData(buildLiveDataUrl("/api/balances-summary", new URLSearchParams(), refreshToken));
  return readBrowserDataResponse(response, "Database query failed",
    (body) => `Balances summary refresh failed: ${response.status} ${body}`,
    async (success) => balancesSummarySchema.parse(await success.json()));
};

export const withAccountLiquidity = (
  accounts: ReadonlyArray<AccountRow>,
  accountId: string,
  liquidity: AccountMetadataLiquidity,
): ReadonlyArray<AccountRow> =>
  accounts.map((account) => account.accountId === accountId ? { ...account, liquidity } : account);

export const withAccountType = (
  accounts: ReadonlyArray<AccountRow>,
  accountId: string,
  accountType: AccountMetadataAccountType,
): ReadonlyArray<AccountRow> =>
  accounts.map((account) => account.accountId === accountId ? { ...account, accountType } : account);

export const withAccountGroup = (
  accounts: ReadonlyArray<AccountRow>,
  accountId: string,
  accountGroup: AccountMetadataGroup,
): ReadonlyArray<AccountRow> =>
  accounts.map((account) => account.accountId === accountId ? { ...account, accountGroup } : account);

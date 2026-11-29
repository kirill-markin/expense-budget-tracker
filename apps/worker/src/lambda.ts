/**
 * AWS Lambda entrypoint for the FX pipeline.
 *
 * Invoked by EventBridge schedule rules. It ingests raw source rates first and
 * then rebuilds the query-ready all-pairs daily FX table in one coherent pass.
 * The rebuild also runs when sources fail, so a failed day still gets its rows
 * from the carry-forward; the run then throws to surface the dead sources.
 */

import { runWithCoverage as runEcbWithCoverage } from "./fetchers/ecb";
import { run as runCbr } from "./fetchers/cbr";
import { run as runNbs } from "./fetchers/nbs";
import { run as runNbu } from "./fetchers/nbu";
import { run as runUsdt } from "./fetchers/usdt";
import { run as runKucoin } from "./fetchers/kucoin";
import { endPool } from "./db";
import { logError, reportFxCoverageWarning } from "./logger";
import { rebuildDailyRates } from "./rebuildDailyRates";
import type { FetcherOutcome } from "./types";

type FxResponse = Readonly<{ statusCode: number; body: string }>;
type InvocationReporting = Readonly<{ canCaptureLoggedIssue: () => boolean }>;

export async function handler(
  _event?: unknown,
  _context?: unknown,
  reporting?: InvocationReporting,
): Promise<FxResponse> {
  let response: FxResponse;
  let staleEcbCurrencies: readonly string[] = [];
  try {
    const fetchers = [
      {
        name: "ecb",
        run: async () => {
          const ecb = await runEcbWithCoverage();
          staleEcbCurrencies = ecb.staleCurrencies;
          return ecb.result;
        },
      },
      { name: "cbr", run: runCbr },
      { name: "nbs", run: runNbs },
      { name: "nbu", run: runNbu },
      { name: "usdt", run: runUsdt },
      { name: "kucoin", run: runKucoin },
    ] as const;

    const settled = await Promise.allSettled(fetchers.map((f) => f.run()));

    const results: Record<string, FetcherOutcome> = {};
    for (let i = 0; i < fetchers.length; i++) {
      const s = settled[i];
      results[fetchers[i].name] =
        s.status === "fulfilled"
          ? { status: "ok", result: s.value }
          : { status: "error", error: String(s.reason) };
    }

    const errors = Object.entries(results).filter(([, v]) => v.status === "error");
    if (errors.length > 0) {
      logError({ action: "fetchers_failed", failures: Object.fromEntries(errors) });
    }
    console.log("All fetchers complete:", JSON.stringify(results));

    const rebuildResult = await rebuildDailyRates();
    console.log("Daily FX rebuild complete:", JSON.stringify(rebuildResult));

    if (errors.length === fetchers.length) {
      throw new Error(`All fetchers failed: ${errors.map(([k]) => k).join(", ")}`);
    }
    if (errors.length > 0) {
      throw new Error(`Fetchers failed: ${errors.map(([k]) => k).join(", ")}`);
    }

    response = {
      statusCode: 200,
      body: JSON.stringify({
        fetchers: results,
        rebuild: rebuildResult,
      }),
    };
  } finally {
    await endPool();
  }

  reportFxCoverageWarning({ staleCurrencies: staleEcbCurrencies, canCaptureLoggedIssue: reporting?.canCaptureLoggedIssue });
  return response;
}

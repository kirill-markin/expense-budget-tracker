import { getEcbRecoveryDate, runEcbRecovery } from "./ecbRecovery";
import { canDeferEcbFailure, run as runEcb } from "./fetchers/ecb";
import { run as runCbr } from "./fetchers/cbr";
import { run as runNbs } from "./fetchers/nbs";
import { run as runNbu } from "./fetchers/nbu";
import { run as runUsdt } from "./fetchers/usdt";
import { run as runKucoin } from "./fetchers/kucoin";
import { endPool } from "./db";
import { logError } from "./logger";
import { rebuildDailyRates } from "./rebuildDailyRates";
import type { FetcherOutcome } from "./types";

type FxResponse = Readonly<{ statusCode: number; body: string }>;
type InvocationReporting = Readonly<{ canCaptureLoggedIssue: () => boolean }>;

function isScheduledEvent(event: unknown): boolean {
  return typeof event === "object" && event !== null &&
    "source" in event && event.source === "aws.events" &&
    "detail-type" in event && event["detail-type"] === "Scheduled Event";
}

export async function handler(
  event?: unknown,
  _context?: unknown,
  reporting?: InvocationReporting,
): Promise<FxResponse> {
  try {
    const recoveryDate = getEcbRecoveryDate(event);
    if (recoveryDate !== undefined) {
      const recovery = await runEcbRecovery(recoveryDate, reporting?.canCaptureLoggedIssue);
      return { statusCode: 200, body: JSON.stringify(recovery) };
    }

    const fetchers = [
      { name: "ecb", run: runEcb },
      { name: "cbr", run: runCbr },
      { name: "nbs", run: runNbs },
      { name: "nbu", run: runNbu },
      { name: "usdt", run: runUsdt },
      { name: "kucoin", run: runKucoin },
    ] as const;

    const settled = await Promise.allSettled(fetchers.map((f) => f.run()));

    const results: Record<string, FetcherOutcome> = {};
    let scheduledEcbProviderFailure = false;
    for (let i = 0; i < fetchers.length; i++) {
      const s = settled[i];
      if (fetchers[i].name === "ecb" && s.status === "rejected") {
        scheduledEcbProviderFailure = isScheduledEvent(event) && canDeferEcbFailure(s.reason);
      }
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

    // Keep carry-forward available even when a source fails.
    const rebuildResult = await rebuildDailyRates();
    console.log("Daily FX rebuild complete:", JSON.stringify(rebuildResult));

    if (errors.length === fetchers.length) {
      throw new Error(`All fetchers failed: ${errors.map(([k]) => k).join(", ")}`);
    }
    const deferToRecovery = errors.length === 1 && scheduledEcbProviderFailure;
    if (errors.length > 0 && !deferToRecovery) {
      throw new Error(`Fetchers failed: ${errors.map(([k]) => k).join(", ")}`);
    }

    return {
      statusCode: 200,
      body: JSON.stringify({
        fetchers: results,
        rebuild: rebuildResult,
      }),
    };
  } finally {
    await endPool();
  }
}

import type { App } from "aws-cdk-lib";

const websiteAnalyticsPolicyKeys = new Set([
  "websiteAnalyticsVisitorPolicy",
  "websiteAnalyticsConsentExemptCountries",
  "websiteAnalyticsDailyHashCountries",
  "websiteAnalyticsAggregateCountries",
]);

export function applyLocalContext(app: App, source: string): void {
  const context: Record<string, unknown> = JSON.parse(source);
  for (const [key, value] of Object.entries(context)) {
    if (websiteAnalyticsPolicyKeys.has(key) && typeof value !== "string") {
      throw new Error(`CDK context ${key} must be a string`);
    }
    if (value) app.node.setContext(key, value);
  }
}

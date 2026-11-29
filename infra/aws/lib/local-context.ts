import type { App } from "aws-cdk-lib";

export function applyLocalContext(app: App, source: string): void {
  const context: Record<string, unknown> = JSON.parse(source);
  for (const [key, value] of Object.entries(context)) {
    if (key === "websiteAnalyticsVisitorPolicy" && typeof value !== "string") {
      throw new Error("CDK context websiteAnalyticsVisitorPolicy must be a string");
    }
    if (value) app.node.setContext(key, value);
  }
}

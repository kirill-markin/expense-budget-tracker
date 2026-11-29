import { parseVisitorPolicyRules } from "@expense-budget-tracker/agent-shared/website-analytics-policy";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { z } from "zod";
import { createCollector } from "./websiteAnalytics/collector.js";
import { createDailyKeyStore } from "./websiteAnalytics/dailyKey.js";
import { parseSecretKey, trustedEdgePeer } from "./websiteAnalytics/edge.js";
import { log } from "./websiteAnalytics/log.js";
import { createCachedSecret, requireSetting } from "./websiteAnalytics/secrets.js";
import type { StoredFact } from "./websiteAnalytics/contracts.js";

const parseKey = (value: string): Buffer => {
  const key = parseSecretKey(value);
  if (key === undefined) throw new Error("Analytics key must be 32 bytes encoded as unpadded base64url");
  return key;
};

const signingSecret = z.object({ visitorSigningKey: z.string() });
const dailyKeyClient = new DynamoDBClient({});
const dailyKeyStore = (env: NodeJS.ProcessEnv) => createDailyKeyStore(
  dailyKeyClient,
  requireSetting(env, "ANALYTICS_DAILY_KEY_TABLE"),
  requireSetting(env, "ANALYTICS_DAILY_KEY_RECORD_ID"),
  Date.now,
);

const createRuntime = (env: NodeJS.ProcessEnv) => {
  const rules = parseVisitorPolicyRules(env.ANALYTICS_VISITOR_POLICY, {
    consentExempt: env.ANALYTICS_CONSENT_EXEMPT_COUNTRIES,
    dailyHash: env.ANALYTICS_DAILY_HASH_COUNTRIES,
    aggregate: env.ANALYTICS_AGGREGATE_COUNTRIES,
  });
  const cidrs = requireSetting(env, "ANALYTICS_EDGE_CIDRS").split(",").map((cidr) => cidr.trim());
  const allowEdgePeer = trustedEdgePeer(cidrs);
  const getEdgeProof = createCachedSecret(requireSetting(env, "ANALYTICS_EDGE_SECRET_ARN"), parseKey);
  const getVisitorKey = createCachedSecret(requireSetting(env, "ANALYTICS_SIGNING_SECRET_ARN"), (value) =>
    parseKey(signingSecret.parse(JSON.parse(value)).visitorSigningKey));
  const { getDailyHashKey } = dailyKeyStore(env);
  const queueUrl = requireSetting(env, "ANALYTICS_QUEUE_URL");
  const sqs = new SQSClient({});
  const publish = async (fact: StoredFact): Promise<void> => {
    const result = await sqs.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: JSON.stringify(fact) }), {
      abortSignal: AbortSignal.timeout(2_000),
    });
    if (!result.MessageId) throw new Error("Analytics queue did not acknowledge the message");
  };

  return { allowEdgePeer, getEdgeProof, rules, publish, getVisitorKey, getDailyHashKey };
};

let runtime: ReturnType<typeof createRuntime> | undefined;

export const handler = createCollector({
  loadRuntime: () => process.env.ANALYTICS_ENABLED === "true" ? (runtime ??= createRuntime(process.env)) : undefined,
  fetchCatalog: fetch,
  now: Date.now,
  recordOutcome: (outcome) => log({ action: "collector_outcome", ...outcome }),
});

export const dailyKeyExpiryHandler = async (): Promise<{ advanced: boolean }> => {
  try {
    const advanced = await dailyKeyStore(process.env).expire();
    log({ action: "daily_key_expiry_succeeded", advanced });
    return { advanced };
  } catch {
    throw new Error("website_analytics_daily_key_expiry_failed");
  }
};

import { parseCountryAllowlist } from "@expense-budget-tracker/agent-shared/website-analytics-policy";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { z } from "zod";
import { createCollector } from "./websiteAnalytics/collector.js";
import { parseSecretKey, trustedEdgePeer } from "./websiteAnalytics/edge.js";
import { log } from "./websiteAnalytics/log.js";
import { createCachedSecret, requireSetting } from "./websiteAnalytics/secrets.js";
import type { StoredFact } from "./websiteAnalytics/contracts.js";

const parseKey = (value: string): Buffer => {
  const key = parseSecretKey(value);
  if (key === undefined) throw new Error("Analytics key must be 32 bytes encoded as unpadded base64url");
  return key;
};

const signingSecret = z.strictObject({ visitorSigningKey: z.string(), dailyHashKey: z.string() });

const createRuntime = (env: NodeJS.ProcessEnv) => {
  const cidrs = requireSetting(env, "ANALYTICS_EDGE_CIDRS").split(",").map((cidr) => cidr.trim());
  const allowEdgePeer = trustedEdgePeer(cidrs);
  const getEdgeProof = createCachedSecret(requireSetting(env, "ANALYTICS_EDGE_SECRET_ARN"), parseKey);
  const getSigningKeys = createCachedSecret(requireSetting(env, "ANALYTICS_SIGNING_SECRET_ARN"), (value) => {
    const { visitorSigningKey, dailyHashKey } = signingSecret.parse(JSON.parse(value));
    if (visitorSigningKey === dailyHashKey) throw new Error("Analytics signing and daily hash keys must be distinct");
    return { visitor: parseKey(visitorSigningKey), dailyHash: parseKey(dailyHashKey) };
  });
  const rules = {
    consentExempt: parseCountryAllowlist(env.ANALYTICS_CONSENT_EXEMPT_COUNTRIES),
    dailyHash: parseCountryAllowlist(env.ANALYTICS_DAILY_HASH_COUNTRIES),
    aggregate: parseCountryAllowlist(env.ANALYTICS_AGGREGATE_COUNTRIES),
  };
  for (const country of rules.aggregate) {
    if (rules.dailyHash.has(country)) throw new Error("Analytics cookieless country modes must be disjoint");
  }

  const queueUrl = requireSetting(env, "ANALYTICS_QUEUE_URL");
  const sqs = new SQSClient({});
  const publish = async (fact: StoredFact): Promise<void> => {
    const result = await sqs.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: JSON.stringify(fact) }), {
      abortSignal: AbortSignal.timeout(2_000),
    });
    if (!result.MessageId) throw new Error("Analytics queue did not acknowledge the message");
  };

  return {
    allowEdgePeer, getEdgeProof, rules, publish,
    getVisitorKey: async (): Promise<Buffer> => (await getSigningKeys()).visitor,
    getDailyHashKey: async (): Promise<Buffer> => (await getSigningKeys()).dailyHash,
  };
};

let runtime: ReturnType<typeof createRuntime> | undefined;

export const handler = createCollector({
  loadRuntime: () => process.env.ANALYTICS_ENABLED === "true" ? (runtime ??= createRuntime(process.env)) : undefined,
  fetchCatalog: fetch,
  now: Date.now,
  recordOutcome: (outcome) => log({ action: "collector_outcome", ...outcome }),
});

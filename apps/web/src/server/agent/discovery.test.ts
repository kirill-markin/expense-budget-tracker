import assert from "node:assert/strict";
import test from "node:test";
import type { AgentEnvelope } from "@expense-budget-tracker/agent-shared";
import { GET as getAgentDiscoveryMirror } from "@/app/.well-known/agent.json/route";
import { GET as getAgentDiscovery } from "@/app/api/agent/route";
import { getSettingsAgentDiscoveryUrl } from "@/server/agent/discovery";

test("hosted web discovery and the Settings link use Nentaf's configured endpoints", async (t): Promise<void> => {
  const api = "https://api.nentaf.example/v1";
  const mcp = "https://mcp.nentaf.example/mcp";
  t.mock.property(process, "env", {
    ...process.env,
    AUTH_MODE: "cognito",
    AUTH_DOMAIN: "auth.nentaf.example",
    CORS_ORIGIN: "https://app.nentaf.example",
    PUBLIC_API_BASE_URL: api,
    PUBLIC_MCP_URL: mcp,
  });
  const request = new Request("http://internal:8080/api/agent", {
    headers: { Host: "app.example.com", "x-forwarded-host": "app.example.com" },
  });
  const discovery = await getAgentDiscovery(request);
  const mirror = await getAgentDiscoveryMirror(request);
  assert.equal(discovery.status, 200);
  assert.equal(mirror.status, 200);
  const envelope: AgentEnvelope = await discovery.json();
  assert.deepEqual(await mirror.json(), envelope);
  assert.equal(envelope.data.apiBaseUrl, api);
  assert.equal(envelope.data.authBaseUrl, "https://auth.nentaf.example");
  assert.deepEqual(envelope.data.mcp, { url: mcp, transport: "streamable-http" });
  assert.equal(getSettingsAgentDiscoveryUrl(), `${api}/`);
});

import type { Stack } from "aws-cdk-lib";

export type BrowserDomains = Readonly<{
  appDomain: string;
  authDomain: string;
  adminDomain: string;
}>;

export type NentafDomains = BrowserDomains & Readonly<{
  apiDomain: string;
  mcpDomain: string;
  certificateArn: string;
  apiCertificateArn: string;
  mcpCertificateArn: string;
  legacyBrowserLoginCutover: boolean;
}>;

const contextString = (stack: Stack, key: string): string => {
  const value = stack.node.tryGetContext(key);
  if (value === undefined) return "";
  if (typeof value !== "string") throw new Error(`CDK context ${key} must be a string`);
  return value.trim();
};

export const readNentafDomains = (
  stack: Stack,
  legacyDomain: string,
  originSharedSecret: string,
): NentafDomains | undefined => {
  const domain = contextString(stack, "nentafDomainName");
  const certificateArn = contextString(stack, "nentafCertificateArn");
  const apiCertificateArn = contextString(stack, "nentafApiCertificateArn");
  const mcpCertificateArn = contextString(stack, "nentafMcpCertificateArn");
  const cutover = contextString(stack, "nentafLegacyBrowserLoginCutover");
  if (cutover !== "" && cutover !== "false" && cutover !== "true") {
    throw new Error("nentafLegacyBrowserLoginCutover must be true or false");
  }
  const values = [domain, certificateArn, apiCertificateArn, mcpCertificateArn];
  if (values.every((value) => value === "")) {
    if (cutover === "true") throw new Error("nentafLegacyBrowserLoginCutover requires configured Nentaf domains");
    return undefined;
  }
  if (values.some((value) => value === "")) {
    throw new Error("Nentaf requires nentafDomainName, nentafCertificateArn, nentafApiCertificateArn and nentafMcpCertificateArn together");
  }
  if (originSharedSecret.trim() === "") {
    throw new Error("Nentaf requires originSharedSecret for the shared ALB");
  }
  const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
  if (domain.length > 247 || !domain.includes(".") || !domain.split(".").every((label) => dnsLabel.test(label))) {
    throw new Error("nentafDomainName must be a lowercase DNS name without a scheme, wildcard, port or trailing dot");
  }
  const legacy = legacyDomain.toLowerCase();
  if (domain === legacy || domain.endsWith(`.${legacy}`) || legacy.endsWith(`.${domain}`)) {
    throw new Error("nentafDomainName and domainName must have disjoint browser cookie domains");
  }
  return {
    appDomain: `app.${domain}`,
    authDomain: `auth.${domain}`,
    adminDomain: `admin.${domain}`,
    apiDomain: `api.${domain}`,
    mcpDomain: `mcp.${domain}`,
    certificateArn,
    apiCertificateArn,
    mcpCertificateArn,
    legacyBrowserLoginCutover: cutover === "true",
  };
};

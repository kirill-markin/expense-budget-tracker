import assert from "node:assert/strict";
import test from "node:test";
import { App, Stack } from "aws-cdk-lib";
import { readNentafDomains } from "./nentaf-domains";

const complete = {
  nentafDomainName: "nentaf.example",
  nentafCertificateArn: "alb-certificate",
  nentafApiCertificateArn: "rest-certificate",
  nentafMcpCertificateArn: "mcp-certificate",
};
const legacyDomain = "example.com";
const fixture = (context: Readonly<Record<string, string>>): Stack => new Stack(new App({ context }));

test("Nentaf opt-in requires all three certificates and trusted origin authentication", (): void => {
  assert.equal(readNentafDomains(fixture({}), legacyDomain, ""), undefined);
  for (const key of Object.keys(complete)) {
    const incomplete = fixture({ ...complete, [key]: " " });
    assert.throws(() => readNentafDomains(incomplete, legacyDomain, "fixture-auth"), /requires nentafDomainName/);
  }
  assert.throws(() => readNentafDomains(fixture(complete), legacyDomain, " "), /requires originSharedSecret/);
});

test("Nentaf rejects wildcards, URL syntax and overlapping browser cookie domains", (): void => {
  for (const nentafDomainName of ["https://nentaf.example", "*.nentaf.example", "nentaf.example:443"]) {
    const stack = fixture({ ...complete, nentafDomainName });
    assert.throws(() => readNentafDomains(stack, legacyDomain, "fixture-auth"), /must be a lowercase DNS name/);
  }
  for (const nentafDomainName of [legacyDomain, `new.${legacyDomain}`]) {
    const stack = fixture({ ...complete, nentafDomainName });
    assert.throws(() => readNentafDomains(stack, legacyDomain, "fixture-auth"), /disjoint browser cookie domains/);
  }
});

test("legacy browser cutover is a separate opt-in that requires Nentaf domains", (): void => {
  for (const value of [undefined, "false", "true"]) {
    const stack = fixture(value === undefined ? complete : { ...complete, nentafLegacyBrowserLoginCutover: value });
    assert.equal(readNentafDomains(stack, legacyDomain, "fixture-auth")?.legacyBrowserLoginCutover, value === "true");
  }
  assert.throws(
    () => readNentafDomains(fixture({ nentafLegacyBrowserLoginCutover: "true" }), legacyDomain, ""),
    /requires configured Nentaf domains/u,
  );
});

import type { APIGatewayProxyEvent } from "aws-lambda";
import { timingSafeEqual } from "node:crypto";
import { BlockList, isIP, SocketAddress } from "node:net";
import type { VisitorConsent } from "./contracts.js";

export const EDGE_PROOF_HEADER = "x-nentaf-analytics-origin";
export const SECRET_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

// ISO 3166-1 alpha-2, excluding Cloudflare's unresolved XX and T1 signals.
const countries: ReadonlySet<string> = new Set((
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ "
  + "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR "
  + "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP "
  + "KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT "
  + "MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW "
  + "SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ "
  + "UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW"
).split(" "));

type HeaderReader = (name: string) => readonly string[];

export const requestHeaders = (event: APIGatewayProxyEvent): HeaderReader => (name) => {
  const multiple = Object.entries(event.multiValueHeaders)
    .filter(([key]) => key.toLowerCase() === name)
    .flatMap(([, values]) => values ?? []);
  if (multiple.length !== 0) return multiple;

  return Object.entries(event.headers)
    .filter(([key]) => key.toLowerCase() === name)
    .flatMap(([, value]) => value === undefined ? [] : [value]);
};

export const singleHeader = (headers: HeaderReader, name: string): string | undefined => {
  const values = headers(name);
  return values.length === 1 ? values[0] : undefined;
};

export const privacyOptOut = (headers: HeaderReader): boolean =>
  ["sec-gpc", "dnt"].some((name) => {
    const values = headers(name);
    return values.length > 0 && (values.length !== 1 || values[0] !== "0");
  });

export const parseSecretKey = (value: string): Buffer | undefined => {
  if (!SECRET_KEY_PATTERN.test(value)) return undefined;
  const key = Buffer.from(value, "base64url");
  return key.toString("base64url") === value ? key : undefined;
};

export const edgeProofMatches = (provided: Buffer, expected: Buffer): boolean => timingSafeEqual(provided, expected);

const parseIp = (address: string): SocketAddress | undefined => {
  if (address.includes("%")) return undefined;
  const version = isIP(address);
  if (version === 0) return undefined;
  return new SocketAddress({ address, family: version === 4 ? "ipv4" : "ipv6" });
};

export const trustedEdgePeer = (cidrs: readonly string[]): ((address: string) => boolean) => {
  const ranges = new BlockList();
  for (const cidr of cidrs) {
    const [address, prefix, ...extra] = cidr.split("/");
    const network = address === undefined ? undefined : parseIp(address);
    const bits = Number(prefix);
    if (network === undefined || prefix === undefined || !/^\d{1,3}$/u.test(prefix) || extra.length !== 0
      || bits < 1 || bits > (network.family === "ipv4" ? 32 : 128)) {
      throw new Error("Analytics edge CIDR configuration contains an invalid network");
    }
    ranges.addSubnet(network.address, bits, network.family);
  }

  return (address: string): boolean => {
    const peer = parseIp(address);
    return peer !== undefined && ranges.check(peer.address, peer.family);
  };
};

type CookielessMode = "daily_hash" | "aggregate" | "off";
export type VisitorPolicy = Readonly<{ schemaVersion: 1; consentRequired: boolean; cookielessMode: CookielessMode }>;
export type PolicyRules = Readonly<{
  consentExempt: ReadonlySet<string>;
  dailyHash: ReadonlySet<string>;
  aggregate: ReadonlySet<string>;
}>;
export type DailyHashInput = Readonly<{ address: string; userAgent: string }>;

export const parseCountryAllowlist = (value: string | undefined): ReadonlySet<string> => {
  const allowed = new Set(value ? value.split(",").map((code) => code.trim()) : []);
  if (Array.from(allowed).some((code) => !countries.has(code))) {
    throw new Error("Analytics country allowlists must contain uppercase ISO 3166-1 alpha-2 codes");
  }
  return allowed;
};

export const dailyHashInput = (headers: HeaderReader): DailyHashInput | undefined => {
  const address = singleHeader(headers, "cf-connecting-ip");
  const userAgent = singleHeader(headers, "user-agent");
  if (address === undefined || userAgent === undefined || userAgent.length === 0
    || Buffer.byteLength(userAgent) > 1_024 || /[\x00-\x1f\x7f]/u.test(userAgent)) return undefined;

  const ip = parseIp(address);
  return ip === undefined ? undefined : { address: ip.address, userAgent };
};

export const resolveVisitorPolicy = (headers: HeaderReader, rules: PolicyRules): VisitorPolicy => {
  const country = singleHeader(headers, "cf-ipcountry");
  if (country === undefined || !countries.has(country)) {
    return { schemaVersion: 1, consentRequired: true, cookielessMode: "off" };
  }

  let cookielessMode: CookielessMode = "off";
  if (rules.aggregate.has(country)) cookielessMode = "aggregate";
  if (rules.dailyHash.has(country) && dailyHashInput(headers) !== undefined) cookielessMode = "daily_hash";
  return { schemaVersion: 1, consentRequired: !rules.consentExempt.has(country), cookielessMode };
};

export const permitsIdentity = (consent: VisitorConsent, policy: VisitorPolicy): boolean =>
  consent === "granted" || !policy.consentRequired;

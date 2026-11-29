import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import * as path from "node:path";

export type CloudflareCidrs = Readonly<{ v4: string[]; v6: string[] }>;

export function readCloudflareCidrs(): CloudflareCidrs {
  const input = JSON.parse(readFileSync(path.join(__dirname, "../cloudflare-ips.json"), "utf8")) as {
    ipv4_cidrs?: unknown;
    ipv6_cidrs?: unknown;
  };
  const validate = (ranges: unknown, version: 4 | 6): string[] => {
    if (!Array.isArray(ranges) || ranges.length === 0 || !ranges.every((value: unknown): value is string => {
      if (typeof value !== "string") return false;
      const [address, prefix, ...extra] = value.split("/");
      return isIP(address) === version && prefix !== undefined && /^\d{1,3}$/u.test(prefix)
        && Number(prefix) >= 1 && Number(prefix) <= (version === 4 ? 32 : 128) && extra.length === 0;
    })) throw new Error(`Invalid Cloudflare IPv${version} CIDRs in cloudflare-ips.json`);
    return ranges;
  };
  return { v4: validate(input.ipv4_cidrs, 4), v6: validate(input.ipv6_cidrs, 6) };
}

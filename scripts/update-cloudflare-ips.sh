#!/usr/bin/env bash
# Fetch current Cloudflare edge IP ranges and update infra/aws/cloudflare-ips.json.
#
# Run periodically (CI cron or manually) to keep the ALB security group in sync.
# If the file changes, commit and deploy to apply new rules.
#
# No env vars or credentials required — the Cloudflare /ips endpoint is public.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TARGET="${SCRIPT_DIR}/../infra/aws/cloudflare-ips.json"

RESPONSE=$(curl -sf --max-time 10 "https://api.cloudflare.com/client/v4/ips")

SUCCESS=$(echo "$RESPONSE" | python3 -c 'import sys,json; print(json.load(sys.stdin)["success"])')
if [[ "$SUCCESS" != "True" ]]; then
  echo "ERROR: Cloudflare API returned success=false" >&2
  echo "$RESPONSE" >&2
  exit 1
fi

VALIDATED=$(echo "$RESPONSE" | python3 -c '
import ipaddress, sys, json

data = json.load(sys.stdin)["result"]
out = dict()
for key in ("ipv4_cidrs", "ipv6_cidrs"):
    ranges = sorted(data[key])
    version = 4 if key == "ipv4_cidrs" else 6
    if not ranges or any(ipaddress.ip_network(cidr).version != version for cidr in ranges):
        raise ValueError(f"Cloudflare returned invalid {key}")
    out[key] = ranges
print(json.dumps(out, indent=2))
')
printf "%s\n" "$VALIDATED" > "$TARGET"

echo "Updated $(wc -l < "$TARGET" | tr -d ' ') lines in cloudflare-ips.json"

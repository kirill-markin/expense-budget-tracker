#!/usr/bin/env bash
set -euo pipefail

: "${AWS_PROFILE:?Set AWS_PROFILE to the deployment account profile}"
: "${AWS_REGION:?Set AWS_REGION to the deployment region}"
: "${WEBSITE_ANALYTICS_COVERAGE_ARN:?Set WEBSITE_ANALYTICS_COVERAGE_ARN from the WebsiteAnalyticsCoverageFunctionArn stack output}"

case "${1:-}:$#" in
  status:1) payload='{"action":"status"}' ;;
  open:2) payload=$(jq -cn --arg start "$2" '{action:"open",coveredFrom:$start}') ;;
  close:3) payload=$(jq -cn --arg start "$2" --arg end "$3" '{action:"close",coveredFrom:$start,coveredUntil:$end}') ;;
  *)
    echo "Usage: bash $0 status | open START_UTC | close START_UTC END_UTC (YYYY-MM-DDTHH:mm:ss.sssZ)" >&2
    exit 2
    ;;
esac

response=$(mktemp)
trap 'rm -f "$response"' EXIT
result=$(aws --profile "$AWS_PROFILE" --region "$AWS_REGION" lambda invoke \
  --function-name "$WEBSITE_ANALYTICS_COVERAGE_ARN" \
  --cli-binary-format raw-in-base64-out --payload "$payload" --output json "$response")
if ! jq -e '.StatusCode == 200 and (.FunctionError | not)' <<<"$result" >/dev/null; then
  jq -r '.errorMessage // "Coverage Lambda invocation failed"' "$response" >&2
  exit 1
fi
jq -e 'select(has("interval"))' "$response"

# Nentaf website analytics deployment

The hosted stack provisions a Regional REST API at `https://api.nentaf.com/analytics`, under the existing Nentaf API domain. The public Lambda validates Cloudflare's peer address and the zone's dedicated proof before consulting forwarded visitor metadata. It publishes a validated fact to encrypted SQS. A capped private writer stores facts in RDS. Retention and coverage each use a separate login. The private functions reach RDS and Secrets Manager through the dedicated worker security group.

## Dormant deploy

Keep the website's product analytics switch off. Deploy from `main` using [Deploy to AWS](../.github/workflows/deploy.yml). Use the existing Nentaf domain and certificate settings. This deploy runs migrations `0094` and `0095` through the migration task. The Nentaf admin task gets `ADMIN_WEBSITE_ANALYTICS_ENABLED=true` and checks the schema before loading the report. With no coverage interval, it shows unmeasured periods.

| GitHub Actions variable | CDK context | Initial value |
| --- | --- | --- |
| `CDK_WEBSITE_ANALYTICS_ENABLED` | `websiteAnalyticsEnabled` | `false` or unset |
| `CDK_WEBSITE_ANALYTICS_RETENTION_ENABLED` | `websiteAnalyticsRetentionEnabled` | `false` or unset |
| `CDK_WEBSITE_ANALYTICS_VISITOR_POLICY` | `websiteAnalyticsVisitorPolicy` | `configured` or unset |
| `CDK_WEBSITE_ANALYTICS_CONSENT_EXEMPT_COUNTRIES` | `websiteAnalyticsConsentExemptCountries` | Empty |
| `CDK_WEBSITE_ANALYTICS_DAILY_HASH_COUNTRIES` | `websiteAnalyticsDailyHashCountries` | Empty |
| `CDK_WEBSITE_ANALYTICS_AGGREGATE_COUNTRIES` | `websiteAnalyticsAggregateCountries` | Empty |

The country settings accept comma-separated uppercase ISO alpha-2 codes. Keep daily-hash and aggregate lists disjoint. Approve any future country entry for its specific mode before configuring it. The initial policy requires consent for a persistent token and leaves cookieless collection off. Product opt-out and privacy signals apply independently of these lists.

The `flashcards` policy requires all three country lists to be empty. Keep `configured` for the initial activation checks. Enable `flashcards` only after the per-day key lifecycle is deployed.

Read the stack outputs after migration finishes.

| Output | Purpose |
| --- | --- |
| `WebsiteAnalyticsApiId`, `WebsiteAnalyticsStage`, `WebsiteAnalyticsUrl`, `WebsiteAnalyticsWebAclArn` | Inspect the isolated gateway and Web ACL |
| `WebsiteAnalyticsCollectorFunctionArn` | Confirm collector state and perform an emergency stop |
| `WebsiteAnalyticsDailyKeyExpiryFunctionArn` | Check the scheduled UTC key cleanup and its logs |
| `WebsiteAnalyticsWriterFunctionArn`, `WebsiteAnalyticsRetentionFunctionArn` | Inspect the private writer and retention worker |
| `WebsiteAnalyticsCoverageFunctionArn` | Invoke the private coverage command |
| `WebsiteAnalyticsQueueName`, `WebsiteAnalyticsDeadLetterQueueName` | Check lag and failed deliveries without fetching message bodies |

## Provision the edge

1. In the deploy account and region, create Secrets Manager secret `expense-tracker/website-analytics-edge-proof` with a plaintext SecretString comprising 32 random bytes encoded as unpadded base64url. Transfer the same value through the approved secret channel to the Nentaf zone controller. Use the AWS-managed Secrets Manager key for this secret.
2. Create `expense-tracker/website-analytics-signing-keys` in the same account and region with a JSON SecretString containing distinct `visitorSigningKey` and `dailyHashKey` strings of the same encoding. Use the AWS-managed Secrets Manager key. Keep the existing visitor signing key during rollout to preserve cached tokens. Keep the legacy `dailyHashKey` field for compatibility with the previous collector during rollback. Add overlapping-key verification or website recovery before routine visitor key rotation.
3. Use the existing proxied `api.nentaf.com` record and preserve the origin Host. In the Nentaf Cloudflare zone, add a request-header **Set** action for `X-Nentaf-Analytics-Origin`, with an exact host match and a path match for `/analytics/visitor` or `/analytics/events`. The action must overwrite caller-provided values and run for preflights. Match those paths in a cache-bypass rule. Confirm Cloudflare supplies `CF-Connecting-IP` and `CF-IPCountry` using its native visitor address and IP geolocation settings. Check for conflicting Origin Rules, Workers, and header or cache transforms. Keep secret values out of logs, traces, deploy variables, and source control.

On the enabled deployment, the CloudFormation execution role reads the edge proof from Secrets Manager for the WAF rule. WAF checks it before the shared rate limit. Treat inspection of that Web ACL as credential access because WAF can return the configured match string. Restrict it to the deployment and designated operator roles. Rotate the edge proof with collection stopped. Deploy once to remove the proof rule, update Secrets Manager and Cloudflare, then redeploy with collection enabled and repeat the ingress checks. This refreshes the WAF match and the collector's cached configuration.

On an approved operator shell with `AWS_PROFILE` and `AWS_REGION` set, generate the keys directly into Secrets Manager.

```bash
node -e 'const {randomBytes}=require("node:crypto"); const key=()=>randomBytes(32).toString("base64url"); process.stdout.write(JSON.stringify({visitorSigningKey:key(),dailyHashKey:key()}))' |
  aws --profile "$AWS_PROFILE" --region "$AWS_REGION" secretsmanager create-secret \
    --name expense-tracker/website-analytics-signing-keys --secret-string file:///dev/stdin
```

Generate the edge proof with `node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))'`, routing output directly to a protected secret input for both services. When using a file, restrict it to the operator, pass it to Secrets Manager with `--secret-string file://...`, and remove it after both destinations are configured. The three `expense-tracker/product-events-{writer,retention,coverage}-db-password` secrets are generated by CDK as `{username,password}`. The migration task sets the corresponding Postgres logins.

## Verify the dormant deployment

Set `API_ID`, `STAGE`, and `COLLECTOR_ARN` to the stack outputs. Use the matching deployment account profile and region. A role with existing read access to AWS can check the settings without reading secret values.

```bash
set -euo pipefail
aws --profile "$AWS_PROFILE" --region "$AWS_REGION" apigateway get-rest-api --rest-api-id "$API_ID" |
  jq -e '.disableExecuteApiEndpoint == true and .endpointConfiguration.types == ["REGIONAL"] and ((.binaryMediaTypes // []) | length) == 0'
aws --profile "$AWS_PROFILE" --region "$AWS_REGION" apigateway get-base-path-mapping \
  --domain-name api.nentaf.com --base-path analytics |
  jq -e --arg id "$API_ID" --arg stage "$STAGE" '.restApiId == $id and .stage == $stage'
aws --profile "$AWS_PROFILE" --region "$AWS_REGION" apigateway get-stage --rest-api-id "$API_ID" --stage-name "$STAGE" |
  jq -e '(.cacheClusterEnabled != true and .tracingEnabled != true and (.webAclArn | length) > 0)
    and (.methodSettings | length == 6 and all(.[]; .cachingEnabled == false and .dataTraceEnabled == false and .loggingLevel == "OFF"))
    and (.accessLogSettings.format | fromjson | keys == ["latency", "method", "requestId", "route", "status"])'
aws --profile "$AWS_PROFILE" --region "$AWS_REGION" lambda get-function-configuration --function-name "$COLLECTOR_ARN" |
  jq -e '(.VpcConfig.VpcId // "") == "" and .Environment.Variables.ANALYTICS_ENABLED == "false"'
```

Confirm the returned Web ACL matches `WebsiteAnalyticsWebAclArn`. Inspect its rules and both IP sets with the AWS control plane. Confirm sampling is off for all rules and the Web ACL, and its logging configuration is absent. Check the access-log fields and the absence of header values, IPs, query arguments, and bodies in retained logs. Run the existing `smoke_nentaf` deploy checks for the authenticated endpoints. Probe the default execute-api hostname and the direct Regional origin with the custom Host/SNI, bypassing the Cloudflare proxy. Both must refuse requests. Through Cloudflare, `GET /analytics/visitor` with the exact marketing Origin must return `503 analytics_disabled` and `Cache-Control: no-store`.

## Daily key rollout and recovery

CDK wires the same dedicated DynamoDB table and fixed record ID into the collector and the expiry function in every website analytics deployment. The expiry rule runs every five minutes, including when collection and Postgres retention are off. Keep the table out of backup policies, streams and exports.

The collector creates one random 32-byte key on the first eligible cookieless event of a UTC day. It uses the key only while the occurrence, trusted receipt and processing UTC days match. The first eligible event after midnight replaces the old key. During idle periods, the first successful scheduled run after midnight advances the record's minimum day and removes the old key. An expiry call for a day already recorded leaves that day's key intact. Native DynamoDB TTL would delete the entire record asynchronously, including the day that fences stale requests. [DynamoDB TTL](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/TTL.html)

1. Deploy the day-key lifecycle under `configured` with the website producer off. Verify `ANALYTICS_DAILY_KEY_TABLE` and `ANALYTICS_DAILY_KEY_RECORD_ID` match on both functions and that the enabled five-minute rule targets the expiry function. Confirm a `daily_key_expiry_succeeded` log entry and the `DailyKeyExpiryRuns` metric. Check the error and missed-run alarms.
2. Complete the configured-policy ingress checks below. Then deploy with `CDK_WEBSITE_ANALYTICS_VISITOR_POLICY=flashcards`, the collector and retention enabled, and all three country lists empty. Keep the website producer off and report coverage closed. Verify that a synthetic cookieless view on a registered page returns 202 and reaches the writer. To check an idle UTC rollover, send a view before midnight and wait for a successful expiry with `advanced: true`. With approved DynamoDB access, project only `day` and use a count filtered on `attribute_not_exists(#keys)` to confirm removal before the next day's first view.
3. For operational rollback, turn off the website producer and collector using the stop procedure below. Keep the key table and expiry job in place. To resume consented collection, deploy `configured` with all three country lists empty, preserve the visitor signing key, and verify ingress. For a full code revert, disable collection and select `configured` with all three country lists empty before deploying the revert. Use that policy throughout the revert. Restore the daily-key lifecycle before resuming cookieless collection, on or after the next UTC day following table deletion.

## Activate and record coverage

1. Keep the website switch off. Invoke coverage `status` with the command below. An empty deployment returns `{"interval":null}`. Invoke only the retention Lambda synchronously with `{}` and check that it returns `{"purged":0}` for an empty deployment. These checks verify the migration and dedicated private database path. Each invocation requires an operator scoped to the corresponding function's `lambda:InvokeFunction`. Keep any missing access as a launch blocker.
2. Set `CDK_WEBSITE_ANALYTICS_RETENTION_ENABLED=true`, run Deploy from `main`, and confirm the scheduled success metric. Check the live canonical website catalog, the signed-out consent and opt-out behavior, and the privacy disclosure before enabling the collector.
3. With country settings empty and the website switch still off, set `CDK_WEBSITE_ANALYTICS_ENABLED=true` and run Deploy again. Verify trusted `GET /visitor` returns consent required, cookieless off, exact CORS and no-store. Repeat the GET with a dummy caller-supplied proof through Cloudflare to confirm the zone overwrites it. Check invalid Origin, malformed preflight, privacy signal, ungranted visitor minting, and oversized body refusals. Confirm the response cache status is BYPASS or DYNAMIC. Use one operator-consented synthetic view on a registered page, observe a 202 and a successful private writer batch with no lag or DLQ message. Keep the synthetic event's occurrence before coverage opens, so it is excluded from the report.
4. For the Flashcards policy, complete the transition and synthetic check in the daily-key rollout above. Enable the website producer after the checks pass. Record the actual UTC launch time and use it with `open`. Verify signed-out delivery and visitor ID issuance under the deployed policy, then check the admin report. An outage creates a coverage gap even if the collector later recovers.

Export `WEBSITE_ANALYTICS_COVERAGE_ARN` from `WebsiteAnalyticsCoverageFunctionArn`. The operator needs `lambda:InvokeFunction` on that ARN. The command reports the latest interval and takes timestamps with UTC millisecond precision. It serializes writes and refuses overlaps, future times, and mismatched close attempts.

```bash
bash scripts/website-analytics-coverage.sh status
bash scripts/website-analytics-coverage.sh open "$LAUNCH_UTC"
bash scripts/website-analytics-coverage.sh close "$LAUNCH_UTC" "$OUTAGE_START_UTC"
bash scripts/website-analytics-coverage.sh open "$RECOVERY_UTC"
```

## Stop and investigate

Turn the website producer off, set `CDK_WEBSITE_ANALYTICS_ENABLED=false`, and run Deploy. For an urgent stop, an operator who already has `lambda:PutFunctionConcurrency` on the collector can set its reserved concurrency to zero. Restore the CDK value of 12 only after the disabled deploy is verified. Close coverage at the actual time collection became unavailable or the producer was turned off. Leave the writer running to drain accepted events and leave scheduled retention on for stored facts. Open a new coverage interval only after verifying recovery.

Use the `ExpenseBudgetTracker/WebsiteAnalytics` metrics and the existing alerts topic. Check gateway throttling, collector unavailability, writer failures and invalid messages, queue age and DLQ depth, missed retention runs, repeated 1,000-row purges and key expiry failures. CloudWatch request logs contain route metadata and counter outcomes. For an incident, inspect counts before considering any handling of DLQ messages.

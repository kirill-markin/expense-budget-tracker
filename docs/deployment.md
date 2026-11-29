# Deployment

## Local (Docker Compose)

### Prerequisites

- Docker and Docker Compose

### Start

```bash
make up
```

This runs `docker compose -f infra/docker/compose.yml up -d`. The compose file itself defaults to a local development stack (`AUTH_MODE=none`, `ALLOW_INSECURE_NO_AUTH=true`, `CORS_ORIGIN=http://localhost:3000`), so the stack is unauthenticated and published on loopback only; running `docker compose` directly behaves the same, since the make targets add no environment of their own. It starts:

1. **postgres** — Postgres 18 with health check.
2. **migrate** — init container that runs `scripts/migrate.sh` (all migrations + views).
3. **web** — Next.js app on `http://localhost:3000`.
4. **worker** — TypeScript FX rate fetcher on a daily schedule.

### Configuration

Copy [`infra/docker/.env.example`](../infra/docker/.env.example) to `infra/docker/.env` to change anything. Compose resolves each variable from the shell environment first, then that file, then the defaults in the compose file — written as `${VAR:-default}`, except `AUTH_MODE` and `ALLOW_INSECURE_NO_AUTH`, which use `${VAR-default}` so an explicit empty value is not replaced. Operator configuration wins over the development defaults for any non-empty value.

`AUTH_MODE=cognito` is not a supported configuration of this compose stack. That mode makes the web app require the `DB_HOST`/`DB_PASSWORD` pair (`apps/web/src/instrumentation.ts`), while the `web` service here wires `DATABASE_URL` instead; `infra/docker/.env` cannot supply the missing pair either, because Compose reads that file for variable interpolation and the service has no `env_file`. The authenticated deployment lives in AWS — see [`infra/aws/README.md`](../infra/aws/README.md). The standalone `auth` service is kept out of the default stack by the `cognito` profile because starting it requires real Cognito credentials, and doing so still does not give the web app an authenticated stack.

Chat telemetry is always stored in the local `llm_telemetry_spans` table. To also export it to an OTLP collector, set `OTEL_EXPORTER_OTLP_ENDPOINT` and, if the collector needs authentication, `OTEL_EXPORTER_OTLP_HEADERS` in `infra/docker/.env`; see [`docs/llm-telemetry.md`](./llm-telemetry.md).

### Stop

```bash
make down
```

### Other commands

| Command | Description |
|---|---|
| `make dev` | Start in foreground (logs visible) |
| `make build` | Rebuild container images (not `auth`, which is in the `cognito` profile: use `COMPOSE_PROFILES=cognito make build`) |
| `make lint` | Run web + worker linters |

## Self-hosting outside AWS

To run the whole product on your own machine behind an edge proxy that authenticates people, use the standalone stack in [`infra/docker/compose.selfhost.yml`](../infra/docker/compose.selfhost.yml) and follow [`docs/self-hosting.md`](./self-hosting.md). It is a different auth mode (`AUTH_MODE=proxy_jwt`) from both the local stack above and AWS, and it must not be started without reading that guide: the edge configuration, the paths that have to bypass it, and the revocation procedure are all there.

## AWS (CDK)

Full AWS deployment guide is in [`infra/aws/README.md`](../infra/aws/README.md).
Chat telemetry is documented in [`docs/llm-telemetry.md`](./llm-telemetry.md).
Use the [login incident runbook](./auth-incident-response.md) to diagnose auth failures on either domain.
Use the [website analytics runbook](./website-analytics-deployment.md) for the Nentaf collector and coverage controls.

We recommend deploying into a **dedicated AWS account** (the AWS equivalent of a GCP project) for complete isolation of resources, billing, and IAM. See step 1 in the AWS README for setup instructions.

Summary: CDK stack deploys VPC, ECS Fargate (web, auth, and [admin](./admin-app.md) apps), RDS Postgres (private), ALB with Cognito auth + Cloudflare Origin Certificate, WAF, Lambda for FX fetchers, CloudWatch monitoring, and S3 access logs. Docker images are built by CDK (via `fromAsset`) and pushed to the CDK bootstrap ECR repo. DNS is managed via Cloudflare (domain registration, CNAMEs to ALB for the root, `app.*`, `auth.*`, and `admin.*`, CDN, edge SSL). Open registration: anyone can sign up with email, each user gets an isolated workspace via RLS.

### Bootstrap and CI/CD

Both bootstrap and CI/CD use the same method: `cdk deploy`. CDK builds Docker images, pushes them to the bootstrap ECR repo, and creates/updates all infrastructure in one pass. `/api/live` is used only for ECS/ALB liveness. Database migrations run as a one-off ECS task after deploy, and `/api/health` is checked after deploy to confirm DB readiness.

**Bootstrap (first deploy, one-time):** `scripts/bootstrap.sh`

```bash
export AWS_PROFILE=expense-tracker
bash scripts/bootstrap.sh --region eu-central-1
```

The script runs `cdk bootstrap` (prepares the AWS account), then `cdk deploy` (creates everything), then runs database migrations, then checks `/api/health` through the ALB DNS name to confirm DB readiness, then invokes the FX fetcher Lambda to seed exchange rates. After the first deploy, set the OpenAI secret in Secrets Manager and restart ECS — see step 7 in [`infra/aws/README.md`](../infra/aws/README.md#7-post-deploy).

**CI/CD (all subsequent deploys):** `.github/workflows/deploy.yml`

Triggered on a push to `main` that touches the `paths:` list in `.github/workflows/deploy.yml`, and manually via `workflow_dispatch`; a push touching nothing in that list produces no Deploy run. Runs the same `cdk deploy` to update infrastructure and images, then runs migrations when needed, then checks `https://app.<domain>/api/health` through Cloudflare to confirm DB readiness, then invokes the FX fetcher Lambda when worker code changes.

Schema changes in this pipeline must remain backward-compatible for at least one deploy. If a change requires “migrate before new web code serves traffic”, use a separate two-phase rollout instead of the default pipeline.

The chat runtime now keeps all conversation state in Postgres and the app process. OpenAI Conversations, hosted code interpreter containers, and provider-managed recovery are not part of the deployed architecture anymore. Existing environments must run migration `0032_chat_runtime_local_loop.sql` before relying on the new chat stack.

### Sentry errors and source maps

The hosted `main` deployment uses the GitHub Actions variable `SENTRY_WEB_DSN` for the browser and web server (`nentaf-web`). For admin, auth and Lambda (`nentaf-backend`), store the raw DSN in an AWS Secrets Manager secret in the deployment account and region. Set the GitHub Actions variable `SENTRY_BACKEND_DSN_SECRET_ARN` to its full ARN and the GitHub Actions secret `SENTRY_BACKEND_DSN` to the same DSN for project routing validation. The CloudFormation execution role needs `secretsmanager:GetSecretValue` on the secret. Keep both DSN values in sync on rotation and deploy a new image release to refresh running services and Lambdas. Remove both backend settings to disable backend reporting and uploads.

When either project is enabled, the encrypted `SENTRY_AUTH_TOKEN` is required. BuildKit supplies it to the image upload steps. CI checks each DSN against the project ID in the EU Sentry release. The release links to the exact GitHub deployment commit and is finalized after web readiness. Each Lambda image embeds its own release SHA.

The website analytics writer, retention and coverage functions have outbound access restricted to Postgres and Secrets Manager, so direct Sentry delivery is unavailable from those functions. Their existing CloudWatch monitoring covers production failures.

After the packaged Lambda jobs pass on both architectures and AWS reports readiness, verify the deployed SHA and its linked GitHub commit in Sentry. For a controlled check, trigger a synthetic exception in a non-production deployment and use the Sentry API to verify the project, service, environment, release, redacted payload and source-mapped application frame. Then verify the production alert rules filter on the production environment.

Self-hosted Compose supports optional error reporting for web and auth. Set your own `SENTRY_WEB_DSN` and/or `SENTRY_BACKEND_DSN` in its env file. Set `SENTRY_ENVIRONMENT` and `SENTRY_RELEASE` if needed, then rebuild and restart. Compose skips source map uploads.

### Parallel Nentaf hosts

1. Set `CDK_NENTAF_DOMAIN_NAME` and the three `CDK_NENTAF_*CERTIFICATE_ARN` secrets. Use an ALB certificate covering the exact app, auth and admin names, and Regional ACM certificates for the exact REST and MCP names. The existing `CDK_ORIGIN_SHARED_SECRET` is required.
2. Run Deploy with `smoke_nentaf` off. Wait for the stack, migrations and legacy smoke tests to pass. Use the existing ALB DNS output for app, auth and admin, and the `NentafApiCustomDomain` and `NentafMcpCustomDomain` outputs for REST and MCP.
3. Before exposing Nentaf DNS, configure Cloudflare Full (Strict) TLS, the existing `x-origin-auth` value on the three exact ALB hosts, and cache bypass on all five exact product hosts. Apply bypass regardless of cookies or authorization. Machine API keys and MCP bearer tokens can return private data without cookies. Keep the original Host header on origin requests. Install the [per-IP MCP rate limit](../scripts/cloudflare/mcp-rate-limit-rule.json) for the Nentaf MCP hostname in the Nentaf zone before publishing its DNS record.
4. Dispatch Deploy with `smoke_nentaf` on to check both domains after migration readiness. The agent smoke checks Nentaf's private responses without cookies. The read-only probes check the Nentaf login redirects and MCP issuer, resource metadata and challenge. Check RDS connections, pool errors, and memory during the overlap before enabling redirects.

Machine discovery on each hosted app and REST API advertises that domain's API, auth and MCP endpoints. Existing integrations can keep using the legacy endpoints.

After a real account signs in successfully on both domains and the Nentaf website is ready, set the GitHub Actions variable `CDK_NENTAF_LEGACY_BROWSER_LOGIN_CUTOVER` to `true` and dispatch Deploy with `smoke_nentaf` on. For local CDK context, set `nentafLegacyBrowserLoginCutover` to the string `"true"`. Ordinary legacy browser login links for the app and admin then get a temporary redirect to Nentaf sign-in. Legacy OAuth and already-open OTP forms continue on the legacy auth host. Verify both browser login hops, existing integrations and public share links after deployment. Unset the variable and redeploy to restore legacy browser sign-in.

Apply any later Cloudflare browser forwarding after the updated web and auth services are serving the legacy domain. Use temporary redirects for GET and HEAD document navigations on the intended website and browser hosts. Keep the legacy auth host, app assets under `/_next/`, the exact `/api` and `/.well-known` paths, and both prefixes with a trailing slash at their legacy origins.
Keep the app and admin redirects at `307` so each navigation reaches Cloudflare for the session-dependent checks. The marketing redirects can become `301` after verification. During browser cutover, the Playwright matrix uses Nentaf and the Agent API smoke still exercises both domains.

On the exact legacy app host, also exclude these GET and HEAD requests from forwarding. Send them to the legacy origin with cache bypass.

- Exact path `/` when the `signed-out` query argument is `1`, or exact path `/settings` when `delete-account` is `1`. Match the argument independently of locale or other query arguments so the OTP return stays on the account domain.
- Exact path `/account-deleted` and requests with the exact cookie `__Host-account-deletion-receipt=1`. This lets other tabs reach the receipt when they reload their current page after deletion.
- Requests with the exact cookie `__Host-browser-logout` set to `logout` or `delete-account`. The app retains this host-only marker until it verifies a new local sign-in, up to 400 days. It also covers tabs restored after the short-lived deletion receipt expires.

With different accounts already signed in on both domains, verify legacy sign-out opens an OTP form, then verify deletion reauthentication returns to legacy Settings only after OTP. Repeat from a legacy tab opened before the rollout. Check that an ordinary legacy entry still forwards. Disable Cloudflare forwarding before rolling back the origin changes.

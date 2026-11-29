# syntax=docker/dockerfile:1
# --- Stage 1: Install dependencies ---
FROM node:26.13.1-alpine AS npm
RUN npm install --global npm@12.2.3

FROM npm AS deps
WORKDIR /workspace
# apps/sandbox/package.json is deliberately missing from the list below: it
# would pull just-bash's 91 MB vendored CPython tree into every image, and the
# sandbox ships as a Lambda bundle instead. `npm ci` reconciles the lockfile
# without it.
COPY .npmrc package.json package-lock.json ./
COPY apps/auth/package.json apps/auth/package.json
COPY apps/sql-api/package.json apps/sql-api/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/agent-shared/package.json packages/agent-shared/package.json
COPY packages/sentry-policy/package.json packages/sentry-policy/package.json
COPY infra/aws/package.json infra/aws/package.json
RUN npm ci

# --- Stage 2: Build ---
FROM npm AS builder
WORKDIR /workspace
COPY --from=deps /workspace/node_modules ./node_modules
COPY . .
# The direct Next.js build skips the web workspace's prebuild hook.
RUN npm run build:shared
ARG NEXT_PUBLIC_SENTRY_DSN
ARG SENTRY_RELEASE
ARG SENTRY_ENVIRONMENT
ARG SENTRY_ORG
ARG SENTRY_PROJECT
ARG SENTRY_URL
RUN cd apps/web && node scripts/copy-pdfjs-assets.mjs
RUN --mount=type=secret,id=SENTRY_AUTH_TOKEN,env=SENTRY_AUTH_TOKEN \
    if [ -n "$SENTRY_PROJECT" ] && [ -z "$SENTRY_AUTH_TOKEN" ]; then \
        echo "Web source map upload requires the SENTRY_AUTH_TOKEN build secret." >&2; exit 1; \
    fi && cd apps/web && SENTRY_CLI_NO_TELEMETRY=1 ../../node_modules/.bin/next build

# --- Stage 3: Production runner ---
FROM node:26.13.1-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

# RDS certificates are signed by Amazon's own CA which is NOT in the
# standard Node.js trust store. Download the official AWS RDS CA bundle
# so that NODE_EXTRA_CA_CERTS (set in CDK) lets Node.js verify the
# RDS certificate without disabling validation (rejectUnauthorized:false).
# Bundle URL: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html
# Docker ADD from URL creates files as root:root with 600 permissions.
# chmod so the non-root nextjs user can read it at runtime.
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /app/rds-global-bundle.pem

COPY --from=builder /workspace/apps/web/public ./apps/web/public
COPY --from=builder --chown=nextjs:nodejs /workspace/apps/web/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /workspace/apps/web/.next/static ./apps/web/.next/static

WORKDIR /app/apps/web

USER nextjs

EXPOSE 8080
ENV PORT=8080
ENV HOSTNAME="0.0.0.0"

# Shell form: HOSTNAME= overrides the ECS Fargate-injected HOSTNAME
# (ECS sets HOSTNAME to the task ID, breaking Next.js localhost binding).
# See https://github.com/vercel/next.js/issues/58657
CMD HOSTNAME="0.0.0.0" node server.js

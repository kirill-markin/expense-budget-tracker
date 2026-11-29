# syntax=docker/dockerfile:1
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

FROM npm AS builder

WORKDIR /workspace

COPY --from=deps /workspace/node_modules ./node_modules
COPY . .
RUN SENTRY_CLI_NO_TELEMETRY=1 npm run build --workspace expense-tracker-auth
ARG SENTRY_RELEASE
ARG SENTRY_ENVIRONMENT
ARG SENTRY_ORG
ARG SENTRY_PROJECT
ARG SENTRY_URL
RUN --mount=type=secret,id=SENTRY_AUTH_TOKEN,env=SENTRY_AUTH_TOKEN \
    if [ -n "$SENTRY_PROJECT" ]; then \
        if [ -z "$SENTRY_AUTH_TOKEN" ]; then \
            echo "Auth source map upload requires the SENTRY_AUTH_TOKEN build secret." >&2; exit 1; \
        fi; \
        node_modules/.bin/sentry-cli sourcemaps upload apps/auth/dist \
            --release "$SENTRY_RELEASE" --url-prefix '~/apps/auth/dist' \
            --ext js --ext map --ignore '*.d.ts.map' --no-rewrite --strict --wait-for 120 || exit 1; \
    fi && find apps/auth/dist -type f -name '*.map' -delete

FROM npm AS prod-deps

WORKDIR /workspace

COPY .npmrc package.json package-lock.json ./
COPY apps/auth/package.json apps/auth/package.json
COPY apps/sql-api/package.json apps/sql-api/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/agent-shared/package.json packages/agent-shared/package.json
COPY packages/sentry-policy/package.json packages/sentry-policy/package.json
COPY infra/aws/package.json infra/aws/package.json
RUN npm ci --omit=dev

FROM node:26.13.1-alpine

WORKDIR /app/apps/auth

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 auth

ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /app/rds-global-bundle.pem

COPY --from=prod-deps /workspace/node_modules /app/node_modules
COPY --from=builder /workspace/packages/agent-shared/package.json /app/packages/agent-shared/package.json
COPY --from=builder /workspace/packages/agent-shared/dist /app/packages/agent-shared/dist
COPY --from=builder /workspace/packages/sentry-policy/package.json /app/packages/sentry-policy/package.json
COPY --from=builder /workspace/packages/sentry-policy/dist /app/packages/sentry-policy/dist
COPY --from=builder /workspace/apps/auth/package.json ./package.json
COPY --from=builder /workspace/apps/auth/dist ./dist

USER auth
EXPOSE 8081
CMD ["node", "dist/index.js"]

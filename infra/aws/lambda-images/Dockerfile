# syntax=docker/dockerfile:1
ARG AWS_NODE_BASE
FROM ${AWS_NODE_BASE} AS build
WORKDIR /workspace
RUN npm install --global npm@12.2.3
COPY . .
RUN npm ci && npm run build:shared
ARG FUNCTION
RUN SENTRY_CLI_NO_TELEMETRY=1 node infra/aws/lambda-images/build.mjs "${FUNCTION}"
ARG SENTRY_RELEASE
ARG SENTRY_ENVIRONMENT
ARG SENTRY_ORG
ARG SENTRY_PROJECT
ARG SENTRY_URL
RUN --mount=type=secret,id=SENTRY_AUTH_TOKEN,env=SENTRY_AUTH_TOKEN \
    if [ -n "$SENTRY_PROJECT" ]; then \
        if [ -z "$SENTRY_AUTH_TOKEN" ]; then \
            echo "Lambda source map upload requires the SENTRY_AUTH_TOKEN build secret." >&2; exit 1; \
        fi; \
        node_modules/.bin/sentry-cli sourcemaps upload /sentry-artifacts \
            --release "$SENTRY_RELEASE" --url-prefix "~/lambda/${FUNCTION}" \
            --ext mjs --ext map --no-rewrite --strict --wait-for 120; \
    fi

FROM ${AWS_NODE_BASE}
ARG FUNCTION
ARG SENTRY_RELEASE
ENV LAMBDA_IMAGE_FUNCTION=${FUNCTION}
ENV SENTRY_BUILD_RELEASE=${SENTRY_RELEASE}
COPY --from=build /output/ ${LAMBDA_TASK_ROOT}/
RUN chmod -R a-w ${LAMBDA_TASK_ROOT} && chmod -R a+rX ${LAMBDA_TASK_ROOT}
CMD ["index.handler"]

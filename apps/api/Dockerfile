# syntax=docker/dockerfile:1.7
#
# The API, from the repository root:
#
#   docker build -f apps/api/Dockerfile -t junction-api .                  # a server
#   docker build -f apps/api/Dockerfile --target lambda -t junction-api-lambda .   # behind the Lambda Web Adapter
#
# The server is the ENTRYPOINT and the arguments choose its entrypoints
# (`src/boot`). With none it migrates and serves the API; a release step
# migrates alone and exits, and the deployments name what they run:
#
#   docker run --rm -e DATABASE_URL=… junction-api --migrate
#   docker run … junction-api --http
#   docker run … junction-api --internal --dispatcher
#
# In Kubernetes those are the container's `args`. The CLI is in the image too:
# `docker run --entrypoint bun junction-api dist/cli/main.js …`.
#
# The runtime image carries the compiled API, the workspace packages it
# imports (their `dist` only), its production dependencies and its
# migrations. Nothing from the web apps, the SDK or the dev tooling.

ARG BUN_VERSION=1.2.19

# Every workspace's manifest, so a frozen install sees the lockfile's whole
# graph; the sources come after, so a code change does not reinstall.
FROM oven/bun:${BUN_VERSION} AS manifests
WORKDIR /repo
COPY package.json bun.lock turbo.json tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/loadgen/package.json packages/loadgen/
COPY packages/observability/package.json packages/observability/
COPY packages/sdk/package.json packages/sdk/
COPY packages/shared/package.json packages/shared/
COPY packages/typescript-config/package.json packages/typescript-config/
COPY packages/ui/package.json packages/ui/
COPY packages/versioning/package.json packages/versioning/
COPY packages/workflow/package.json packages/workflow/

FROM manifests AS build
ENV TURBO_TELEMETRY_DISABLED=1 \
    TURBO_NO_UPDATE_NOTIFIER=1
RUN bun install --frozen-lockfile
COPY . .
# turbo's own binary rather than through `bunx`: built for amd64 on an arm
# Mac, under emulation, the `bunx` wrapper at times never exited after turbo had.
RUN ./node_modules/.bin/turbo run build --filter=@junction/api...

# The API's production dependencies alone.
FROM manifests AS deps
RUN bun install --frozen-lockfile --production --filter @junction/api

FROM oven/bun:${BUN_VERSION}-slim AS server
WORKDIR /repo
ENV NODE_ENV=production
COPY --from=deps /repo/node_modules node_modules
COPY --from=build /repo/package.json ./
COPY --from=build /repo/apps/api/package.json apps/api/
COPY --from=build /repo/apps/api/dist apps/api/dist
COPY --from=build /repo/apps/api/drizzle apps/api/drizzle
COPY --from=build /repo/packages/observability/package.json packages/observability/
COPY --from=build /repo/packages/observability/dist packages/observability/dist
COPY --from=build /repo/packages/shared/package.json packages/shared/
COPY --from=build /repo/packages/shared/dist packages/shared/dist
COPY --from=build /repo/packages/versioning/package.json packages/versioning/
COPY --from=build /repo/packages/versioning/dist packages/versioning/dist
COPY --from=build /repo/packages/workflow/package.json packages/workflow/
COPY --from=build /repo/packages/workflow/dist packages/workflow/dist
WORKDIR /repo/apps/api
EXPOSE 3000
ENTRYPOINT ["bun", "dist/main.js"]

# The OpenTelemetry Collector's Lambda extension, for the image's architecture.
FROM --platform=$BUILDPLATFORM alpine:3.22 AS otel-collector
ARG TARGETARCH
ARG OTEL_COLLECTOR_LAYER=0.23.0
ADD https://github.com/open-telemetry/opentelemetry-lambda/releases/download/layer-collector%2F${OTEL_COLLECTOR_LAYER}/opentelemetry-collector-layer-${TARGETARCH}.zip /tmp/collector.zip
RUN unzip -q /tmp/collector.zip -d /opt/otel

# The same server as a Lambda function: the adapter runs as an extension,
# waits for the health check, and passes invocations through as HTTP, with
# responses streamed so server-sent events work. An invocation that is not
# HTTP (an async invoke carrying a wake) is POSTed to the pass-through path.
# Telemetry goes to the collector extension on localhost before each response
# ends, since the sandbox freezes after; the collector exports it upstream once
# the response has gone (`deploy/lambda/collector.yaml`, which needs
# JUNCTION_OTLP_UPSTREAM). The API by default; set JUNCTION_ENTRYPOINTS=internal
# on the function that takes wakes, and JUNCTION_PUSH_TARGET (that function)
# on every function that schedules them. Not `migrate`: migrations run from a
# release step, not on every cold start.
FROM server AS lambda
COPY --from=public.ecr.aws/awsguru/aws-lambda-adapter:0.9.1 /lambda-adapter /opt/extensions/lambda-adapter
COPY --from=otel-collector /opt/otel/extensions/collector /opt/extensions/collector
COPY deploy/lambda/collector.yaml /opt/collector-config/config.yaml
ENV PORT=8080 \
    AWS_LWA_PORT=8080 \
    AWS_LWA_READINESS_CHECK_PATH=/v1/health \
    AWS_LWA_INVOKE_MODE=response_stream \
    AWS_LWA_PASS_THROUGH_PATH=/v1/internal/wake \
    JUNCTION_BACKEND=push \
    JUNCTION_PUSH_SENDER=lambda \
    JUNCTION_REQUEST_DEADLINE_MS=840000 \
    JUNCTION_ENTRYPOINTS=http \
    OTEL_FLUSH_ON_RESPONSE=on \
    OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 \
    OTEL_METRICS_EXPORTER=otlp

# The load generator (`packages/loadgen`), for load tests run inside
# a cluster: the workflow test, and the tool workers it can send calls to.
#
#   docker build -f apps/api/Dockerfile --target loadgen -t junction-loadgen .
#   docker run junction-loadgen workflow --url … --runs 2000
#   docker run junction-loadgen tool-worker --url … --api-key … --tool-queue loadgen
# The API's build has already compiled the SDK and what it imports, which is
# all the load generator needs: it runs from source.
FROM build AS loadgen
WORKDIR /repo/packages/loadgen
ENTRYPOINT ["bun", "src/main.ts"]

# Last, because a build without --target builds the last stage: the server.
FROM server

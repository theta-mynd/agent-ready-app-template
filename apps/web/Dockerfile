# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM oven/bun:1.5.0 AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

FROM --platform=$BUILDPLATFORM oven/bun:1.5.0 AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NODE_ENV=production
RUN bun run --bun build

FROM oven/bun:1.5.0 AS prod-deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.5.0-distroless AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080
ENV PROTOCOL_HEADER=x-forwarded-proto
ENV HOST_HEADER=x-forwarded-host
ENV BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
COPY --from=builder /app/build ./build
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json
COPY certs/rds-global-bundle.pem /certs/rds-global-bundle.pem
COPY certs/azure-pg-root-ca.pem /certs/azure-pg-root-ca.pem
EXPOSE 8080
USER nonroot
ENTRYPOINT ["bun", "./build"]

# Local demo image of the SQL browser worker (same build as the S3 worker's, without worker-bridge:
# this worker has a single route and no bash entrypoint). The controlplane agent runs its entrypoint.
FROM oven/bun:1-alpine AS build
WORKDIR /w
COPY package.json bun.lock .npmrc ./
RUN bun install --frozen-lockfile --production
COPY src ./src
ARG TARGETARCH
RUN if [ "$TARGETARCH" = "arm64" ]; then t=bun-linux-arm64-musl; else t=bun-linux-x64-musl; fi; \
    bun build --compile --target="$t" ./src/index.ts --outfile /w/worker

FROM alpine:3.20
RUN apk add --no-cache libstdc++ libgcc ca-certificates
COPY --from=build /w/worker /usr/local/bin/worker
ENV NP_PACKAGE_NAME=sql-browser
USER 10001:10001
ENTRYPOINT ["worker"]

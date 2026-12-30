# syntax=docker/dockerfile:1
#
# services/postgresql-k8s worker image: the in-cluster Postgres service and the query explorer in one
# worker. The controlplane agent dials it over gRPC and hands it every command: the query explorer's
# three link actions (describe-database, run-query, run-statement) and the health check
# (describe-health) are run by the worker itself, and
# only on a worker given a connection resolver (SQL_BROWSER_RESOLVER), which runs nothing else; on a
# worker without one, everything else runs the service's bash entrypoint exactly as worker-bridge
# does. See worker/README.md.

# ── stage 1: compile the worker (worker/) to a static musl binary ──────────
# The same bun the worker is tested with (.github/workflows/worker.yml bun-version): move both together.
# It runs on the builder's own platform and cross-compiles for TARGETARCH, so a multi-platform build
# never runs bun under emulation (the dependencies are plain JavaScript, nothing native to rebuild).
FROM --platform=$BUILDPLATFORM oven/bun:1.4.2-alpine AS build
WORKDIR /w
COPY worker/package.json worker/bun.lock worker/.npmrc ./
RUN bun install --frozen-lockfile --production
COPY worker/src ./src
ARG TARGETARCH
RUN if [ "$TARGETARCH" = "arm64" ]; then t=bun-linux-arm64-musl; else t=bun-linux-x64-musl; fi; \
    bun build --compile --target="$t" ./src/index.ts --outfile /w/worker

# ── stage 2: worker-bridge's runtime, with our worker as its entrypoint ────
# The base brings what the bash service needs, as the bridge does: bash, jq, curl, ca-certificates,
# the np CLI on the default PATH, the libstdc++/libgcc a bun musl binary links, the app user (10001)
# with a writable HOME, NP_AGENT_PLUGIN=np-agent-v1 and ENTRYPOINT ["worker"]. Only its `worker`
# binary (the bridge) is replaced, by ours, which keeps the bridge's behaviour for every command that
# is not one of the query explorer's link actions.
FROM public.ecr.aws/nullplatform/scopes/worker-bridge:2.0.9

# Tooling the workflows call (the bridge base stays minimal on purpose):
# gomplate renders the chart values, openssl generates passwords, uuidgen
# (util-linux) names the psql client pods. bash, jq, np, base64 and curl ship
# in the base. psql is not needed here: queries run in a short-lived pod.
RUN apk add --no-cache gomplate openssl util-linux

# kubectl + helm: pinned official static binaries for the build arch, the
# same way scripts/k8s/ensure_tools installs them when missing.
ARG KUBECTL_VERSION=v1.31.14
ARG HELM_VERSION=v3.22.2
ARG TARGETARCH
RUN curl -fsSL -o /usr/local/bin/kubectl \
      "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${TARGETARCH}/kubectl" \
    && chmod +x /usr/local/bin/kubectl \
    && curl -fsSL "https://get.helm.sh/helm-${HELM_VERSION}-linux-${TARGETARCH}.tar.gz" \
      | tar -xz -C /usr/local/bin --strip-components=1 "linux-${TARGETARCH}/helm" \
    && kubectl version --client && helm version

# The worker in the bridge's place: the base's ENTRYPOINT ["worker"] starts it.
COPY --from=build /w/worker /usr/local/bin/worker

# Bake the service in and point the worker at its entrypoint + service path.
# --chown so the files belong to the uid this image runs as: `np` chmods the
# action script in place at runtime, and a root-owned tree would be read-only
# for the non-root user. Only the service: the worker's sources are compiled
# into the binary above.
COPY --chown=10001:10001 postgres-db /app/pkg/postgres-db
ENV NP_PACKAGE_NAME=postgres-db \
    NP_SERVICE_PATH=/app/pkg/postgres-db \
    NP_SCOPE_ENTRYPOINT=/app/pkg/postgres-db/entrypoint/entrypoint

# Hand HOME to the runtime user. The RUN steps above ran as root with HOME
# already set to /home/app by the base, so tools invoked at build time left
# root-owned config and cache dirs there (tofu: ~/.terraform.d, az: ~/.azure)
# that the non-root user could not write to at runtime.
RUN chown -R 10001:10001 /home/app

# Drop root for the runtime. Everything above installs as root, as usual; the
# base (worker-bridge 2.0.0+) ships the app user, np on PATH and a writable
# HOME, and leaves the switch to each image. Numeric on purpose: k8s
# admission with runAsNonRoot resolves USER to a numeric id to prove it
# isn't root, and a name doesn't satisfy that check.
USER 10001:10001

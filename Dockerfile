FROM node:24.24.0-bookworm-slim AS builder
WORKDIR /app

# Build info passed as build args instead of copying .git
ARG BUILD_COMMIT=unknown
ARG BUILD_DATE=unknown

# --no-install-recommends matters here, not just in the production stage below.
# apt installs the Recommends tier by default and resolves it recursively, so
# asking for three packages pulled in ~90 — including X11 and image libraries
# that have nothing to do with compiling isolated-vm, better-sqlite3 or bcrypt.
# On an arm64 Pi that download was the single slowest step of a deploy. What
# node-gyp actually needs arrives through Depends (g++ → g++-12 → gcc-12,
# libstdc++-12-dev), which this flag does not touch.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --strict-allow-scripts

COPY tsconfig.json ./
COPY src/ ./src/

RUN VERSION=$(node -p "require('./package.json').version") \
    && echo "{\"version\":\"${VERSION}\",\"commit\":\"${BUILD_COMMIT}\",\"buildDate\":\"${BUILD_DATE}\"}" > /tmp/build-info.json
RUN npm run build
RUN npm pkg delete scripts.prepare && npm prune --omit=dev --ignore-scripts && npm cache clean --force

# Generate Debian's public trust store without installing the OpenSSL CLI and
# its dependencies in production. Keep this stage isolated from npm scripts.
FROM debian:bookworm-slim AS trust
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Keep the builder's exact Node binary. Check its native modules against
# the Ubuntu LTS runtime on each target architecture below.
FROM ubuntu:24.04 AS production
WORKDIR /app

RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends util-linux libstdc++6 \
    && rm -rf /var/lib/apt/lists/*

# UID 1000 belongs to the operator in numeric-user deployments. Do not
# inherit the base image's home or supplementary groups for that UID.
RUN set -e; \
    if getent passwd ubuntu >/dev/null; then userdel -r ubuntu; fi; \
    if getent group ubuntu >/dev/null; then groupdel ubuntu; fi; \
    if getent passwd 1000 || getent group 1000; then exit 1; fi

# Preserve the CA bundle and the targets of the hashed certificate symlinks.
COPY --from=trust /usr/share/ca-certificates/ /usr/share/ca-certificates/
COPY --from=trust /etc/ssl/certs/ /etc/ssl/certs/
RUN mkdir -p /usr/lib/ssl /usr/local/libexec \
    && ln -s /etc/ssl/certs /usr/lib/ssl/certs \
    && ln -s /etc/ssl/certs/ca-certificates.crt /usr/lib/ssl/cert.pem

COPY --from=builder /usr/local/bin/node /usr/local/bin/node
# Docker runs its probe independently of the entrypoint. Keep it outside the app tree.
COPY scripts/backend-health.mjs /usr/local/libexec/aeolus-health.mjs
COPY scripts/backend-health.sh /usr/local/libexec/aeolus-health.sh

# Keep the existing numeric owner of data, keyring and broker volumes.
RUN chmod 0755 /usr/local/libexec && chmod 0444 /usr/local/libexec/aeolus-health.* \
    && groupadd -r -g 999 aeolus && useradd -r -u 999 -g aeolus -d /app -s /sbin/nologin aeolus

COPY package.json package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules/
COPY --from=builder /app/dist ./dist/
COPY --from=builder /tmp/build-info.json ./dist/build-info.json
COPY src/automations/sandbox-types.d.ts ./dist/automations/sandbox-types.d.ts
COPY src/automations/ui-types.d.ts ./dist/automations/ui-types.d.ts
# Optional radar collector sidecar uses the same deployed image and runtime deps.
COPY scripts/radar/ ./scripts/radar/

RUN mkdir -p /app/data /app/secrets && chown -R aeolus:aeolus /app && chmod 0700 /app/secrets

# Exercise the final filesystem, with the same permissions as the application.
USER aeolus
RUN node -e "require('assert/strict').equal(require('./package.json').engines.node, '>=' + process.versions.node + ' <25')" \
    && node --no-node-snapshot -e "require('bcrypt'); new (require('better-sqlite3'))(':memory:').close(); require('esbuild').transformSync('1 + 1')" \
    && node --no-node-snapshot -e "const isolate = new (require('isolated-vm').Isolate)(); \
        try { require('assert/strict').equal(isolate.createContextSync().evalSync('6 * 7'), 42); } \
        finally { isolate.dispose(); }" \
    && node --check /usr/local/libexec/aeolus-health.mjs && test ! -w /usr/local/libexec/aeolus-health.mjs \
    && sh -n /usr/local/libexec/aeolus-health.sh && test ! -w /usr/local/libexec/aeolus-health.sh \
    && for tool in npm npx yarn corepack wget openssl; do if command -v "$tool"; then exit 1; fi; done
USER root

COPY scripts/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# Exercise both startup paths on each target architecture. The check and its
# temporary volumes exist only for this build step.
RUN --network=none --mount=type=tmpfs,target=/tmp \
    --mount=type=bind,source=scripts/ci/test-backend-entrypoint.sh,target=/check-entrypoint.sh \
    sh /check-entrypoint.sh

# NOTE: the container starts as root so the entrypoint can repair the data
# volume's ownership, then immediately drops to the unprivileged "aeolus" user
# via setpriv before exec'ing the app. The Node process never runs as root.
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/bin/sh", "/usr/local/libexec/aeolus-health.sh"]
ENTRYPOINT ["docker-entrypoint.sh"]
# --no-node-snapshot is REQUIRED by isolated-vm on Node 20+ (its README marks this
# as mandatory). Without it the automation sandbox runs an unsupported V8 startup
# configuration, and the failure mode is silent rather than a crash. No compose
# file overrides this command, so the base stack, local showcase and hosted
# public demo all inherit the flag from here.
CMD ["node", "--no-node-snapshot", "--max-old-space-size=1024", "dist/index.js"]

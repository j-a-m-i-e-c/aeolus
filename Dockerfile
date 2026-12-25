FROM node:24.24.0-slim AS builder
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
# Verify the production tree on the target architecture, after pruning.
RUN node --no-node-snapshot -e "require('bcrypt'); new (require('better-sqlite3'))(':memory:').close(); new (require('isolated-vm').Isolate)().dispose()"

# Production stage
FROM node:24.24.0-slim AS production
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends wget ca-certificates gosu \
    && rm -rf /var/lib/apt/lists/*

# Non-root user
RUN groupadd -r aeolus && useradd -r -g aeolus -d /app -s /sbin/nologin aeolus

COPY package.json package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules/
COPY --from=builder /app/dist ./dist/
COPY --from=builder /tmp/build-info.json ./dist/build-info.json
COPY src/automations/sandbox-types.d.ts ./dist/automations/sandbox-types.d.ts
COPY src/automations/ui-types.d.ts ./dist/automations/ui-types.d.ts
# Optional radar collector sidecar uses the same deployed image and runtime deps.
COPY scripts/radar/ ./scripts/radar/

RUN mkdir -p /app/data /app/secrets && chown -R aeolus:aeolus /app && chmod 0700 /app/secrets

COPY scripts/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# NOTE: the container starts as root so the entrypoint can repair the data
# volume's ownership, then immediately drops to the unprivileged "aeolus" user
# via gosu before exec'ing the app. The Node process never runs as root.
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 -O /dev/null http://localhost:3001/api/health || exit 1
ENTRYPOINT ["docker-entrypoint.sh"]
# --no-node-snapshot is REQUIRED by isolated-vm on Node 20+ (its README marks this
# as mandatory). Without it the automation sandbox runs an unsupported V8 startup
# configuration, and the failure mode is silent rather than a crash. No compose
# file overrides this command, so the base stack, local showcase and hosted
# public demo all inherit the flag from here.
CMD ["node", "--no-node-snapshot", "--max-old-space-size=1024", "dist/index.js"]

# Operations reference

## Services and ports

| Service | Default port | Responsibility |
|---|---:|---|
| Mosquitto | `1883` | MQTT broker |
| Backend | `3001` | API, WebSocket, automations, connectors and storage |
| Frontend | `3000` | nginx serving the React application |

The standard Compose backend uses host networking for LAN access and Kasa discovery.
Before first start, restrict access to the setup network. The first successful
[setup](../how-to/first-run-setup.md) creates the administrator and the broker starts
in Open mode. Choose a broker policy in **Security → MQTT** before connecting clients.

## Backend configuration

| Variable | Default | Purpose |
|---|---|---|
| `MQTT_BROKER_URL` | `mqtt://localhost:1883` | Broker URL |
| `MQTT_TOPICS` | `#` | Comma-separated subscription filters |
| `MQTT_DISCOVERY_IGNORED_TOPIC_SUFFIXES` | `set,command,cmd,heartbeat,availability` | Excluded final topic levels. Empty selects the default in Compose and disables this filter on direct startup. See [topic conventions](../MICROCONTROLLERS.md#topic-conventions). |
| `MQTT_PUBLISH_USER_NAMESPACE` | `aeolus/pub/` | Raw HTTP publish prefix for non-admin users |
| `MQTT_PUBLISH_MAX_BYTES` | `262144` | Maximum payload bytes for raw HTTP publishes |
| `MQTT_PROVISIONING_VERIFY_BUDGET_MS` | `12000` | Time budget in ms for checking a managed broker change |
| `MQTT_PROVISIONING_VERIFY_POLL_MS` | `500` | Delay in ms between verification attempts |
| `MQTT_PROVISIONING_VERIFY_TIMEOUT_MS` | `3000` | Connection timeout in ms for each probe |
| `PORT` | `3001` | Backend listener. Compose sets this from `API_PORT`. |
| `FRONTEND_PORT` | `3000` | Same-host dashboard port, also published by Compose |
| `DB_PATH` | `./data/aeolus.db` | SQLite path. Compose fixes it at `/app/data/aeolus.db`. |
| `LOG_LEVEL` | `info` (`.env.example` and Compose) | pino level; source development may set `debug` |
| `NODE_ENV` | `production` (`.env.example` and Compose) | Runtime environment; source development may set `development` |
| `STATE_HISTORY_MAX` | `100` | History entries per device |
| `HISTORY_RECORD_INTERVAL` | `5000` | Minimum stored-history interval in ms |
| `MAX_CONFIRM_TIMEOUT_MS` | `5000` | Minimum allowed value for `REST_ACTION_TIMEOUT_MS` at startup. Individual confirmation waits use their own `timeoutMs` or the 5 s default. |
| `REST_ACTION_TIMEOUT_MS` | `7000` | Outer timeout in ms for the REST device action route. Check the device before retrying a timed-out command. |
| `RATE_LIMIT_RPM` | `1000` | Global requests per minute per IP |
| `CORS_ORIGINS` | empty | Extra exact dashboard origins, separated by commas. Compose passes `FRONTEND_PORT` for the same host automatically. See [browser sessions](../security/tokens-and-api.md#cors-and-rate-limits). |
| `TRUST_PROXY_HOPS` | `0` | Trusted reverse-proxy hops; `1` behind exactly one local HTTPS proxy |
| `TRUSTED_PROXY_ADDRESSES` | `loopback` | Addresses a trusted hop must come from (addresses, CIDR ranges, `loopback`, `linklocal`, `uniquelocal`). A peer outside the list cannot set `X-Forwarded-For`/`-Proto`, whatever the hop count. Invalid values stop startup |
| `BIND_ADDRESS` | unset | Interface the backend listens on; `127.0.0.1` behind a same-host proxy |
| `AEOLUS_SECRETS_DIR` | `secrets` beside the database directory (`/app/secrets` in containers) | Where the keyring lives. Must not be inside the database directory; startup refuses that |
| `AEOLUS_KEYRING_FILE` | `<AEOLUS_SECRETS_DIR>/keyring.json` | The keyring file. It must be writable by the backend; see [Secrets at rest](#secrets-at-rest) |
| `EXPOSED_API_REQUIRE_HTTPS` | `false` | Serve published Project APIs only when Express establishes HTTPS: direct TLS, or `X-Forwarded-Proto` from a hop trusted by `TRUST_PROXY_HOPS` |
| `EXPOSED_API_REQUESTS_PER_MINUTE` | `60` | Project API requests per key and per client per minute (1–600). In memory: resets on restart |
| `EXPOSED_API_CONCURRENT_PER_CLIENT` | `2` | Project API requests one client may have running at once (1–8) |
| `EXPOSED_API_TEST_URL` | unset | HTTPS origin of this installation through its reverse proxy, such as `https://aeolus.example.lan`, for the Endpoints test request when `EXPOSED_API_REQUIRE_HTTPS=true`. An origin only: no path, query or credentials. Without it, testing from the UI is unavailable in HTTPS-only mode |
| `EXPOSED_API_TEST_CA_FILE` | unset | PEM file of CA certificates to verify `EXPOSED_API_TEST_URL` with, for a proxy certificate from a private CA. Replaces the public CAs for the test request only |
| `AUTH_COOKIE_SECURE` | `auto` | Refresh-cookie `Secure` policy (`auto`, `true`, `false`) |
| `JWT_SECRET` | generated and stored | Optional explicit JWT signing key |
| `METRICS_TOKEN` | unset | Bearer token for `/metrics`. Until it is set, `/metrics` answers `503` and serves nothing |
| `AEOLUS_PROJECT_DIR` | process working directory | Mosquitto config root used to locate broker files in a custom runtime |
| `MQTT_PASSWORD_FILE` | `<project>/mosquitto/password_file` | Compose supplies `/mosquitto/config/password_file` |
| `MQTT_CONFIG_FILE` | `<project>/mosquitto/mosquitto.conf` | Compose supplies `/mosquitto/config/mosquitto.conf` |
| `AEOLUS_PUBLIC_DEMO` | `false` | Visitor mode for disposable installations. The base Compose stack excludes it. |
| `DEMO_SESSION_MINUTES` | `120` | Lifetime of a public-demo access token. No refresh cookie. |
| `DEMO_RESET_TIME` | `03:30` | Demo setting only. The [systemd timer](../../demo/operations/systemd/aeolus-demo-reset.timer) controls the actual hosted reset. |
| `AEOLUS_E2E` | unset | `true` only on the disposable E2E stack (`e2e/docker-compose.e2e.yml`). Adds `"e2e": true` to `/api/health` so the destructive Playwright suite will run; changes no behaviour. Never set it on a real installation |

Compose passes an explicit set of backend settings. Start with [`.env.example`](../../.env.example).
Use [the Compose file](../../docker-compose.yml) to check which values reach the
container. [Source defaults](../../src/config.ts) also apply to direct startup.
Only the dedicated demo overlays enable visitor mode. The local demo overlay
fixes the session length and reset time setting. The hosted runtime accepts overrides.

If you change `MQTT_PORT`, update `MQTT_BROKER_URL` and device settings to match.
Changing `API_PORT` does not change the browser URLs. For a different API port
or HTTPS, supply `VITE_API_URL` and `VITE_WS_URL` as frontend build arguments
and rebuild the frontend. See [production deployment](../production-deployment.md#3-https-via-reverse-proxy).

## Container startup and the data volume

The backend entrypoint (`scripts/docker-entrypoint.sh`) repairs the
data directory before the application starts. The container begins as root, so
the entrypoint can `chown` the data directory (`DB_PATH`'s parent, default
`/app/data`) to the unprivileged `aeolus` user. It also repairs ownership of
the secrets directory and any mounted Mosquitto configuration directory, and
sets the secrets directory mode to `0700`. It then uses `setpriv` from
`util-linux` to run Node with the `aeolus` user and group IDs and that
account's supplementary groups. The Node process itself never runs as root.

The backend must be launched with `--no-node-snapshot`, which `isolated-vm`
requires on Node 20 and later. The image `CMD` already carries it, so normal
Compose deployments need no action — but if you override the backend command or
run `node dist/index.js` by hand, carry the flag across. Omitting it does not
reliably fail: the backend usually starts and serves normally while the
automation sandbox runs an unsupported V8 configuration. See
[ADR-0010](../adr/0010-node-24-runtime.md).

Directory ownership matters because SQLite runs in WAL mode and must create
`-wal`/`-shm` sidecar files *in the data directory*. A named volume that was
first created root-owned by an earlier image or run stays root-owned — Docker
does not re-apply image ownership to an existing volume — which previously left
the unprivileged backend unable to write and crash-looping on
`SQLITE_READONLY_DIRECTORY`. The entrypoint self-heals that ownership on every
boot; the chown is skipped when ownership is already correct.

If the container is instead started as an explicit non-root user
(`docker run --user …`), the entrypoint assumes the operator has arranged
writable storage and execs directly. In that case `getDatabase()` still runs a
writability preflight and, if the directory is not writable, fails fast with an
actionable error naming the directory and process uid rather than an opaque
driver error.

## MQTT provisioning deployment boundary

Use **Security → MQTT** to manage the bundled broker. On startup the backend
reapplies the saved policy, defaulting to Open on a new installation. Manual
edits to the live files can be overwritten. An anonymous Compose health probe
can fail after authentication is enabled. Check the backend connection and
[verify the selected mode](../security/mqtt.md#change-verification) before
diagnosing a broker outage.

Compose supplies both live file paths and a writable `mosquitto_config` volume.
An init job seeds the volume from the tracked template. The reload sidecar
signals Mosquitto after file changes without needing a Docker socket. A custom
runtime needs both path variables set explicitly, writable broker files and a
working reload mechanism for dashboard provisioning.

## Demo simulator (Phase 2)

The demo simulator is a **separate process** that emulates MQTT hardware for the public demo and for integration tests. It speaks only MQTT to the broker: it holds no Aeolus credentials, opens no ports, and never touches the Aeolus database or command internals. It is **off by default** — a normal install never runs it.

Use a disposable local broker for simulation. The simulator publishes retained readings even without running the seeder. Keep the simulator and the showcase overlay away from the broker and storage used by real equipment.

```bash
make sim            # AEOLUS_SIMULATOR_ENABLED=true npm run sim
```

| Variable | Default | Purpose |
|---|---|---|
| `AEOLUS_SIMULATOR_ENABLED` | `false` | Master switch; the process exits unless set to `true` |
| `AEOLUS_SIMULATOR_SCENARIOS` | Showcase scenarios | Comma-separated scenario keys to load (e.g. `reference-water`) |
| `AEOLUS_SIMULATOR_LOG_LEVEL` | `LOG_LEVEL` or `info` | pino level for the simulator |
| `AEOLUS_SIMULATOR_MAX_DELAY_MS` | `15000` | Ceiling for any modelled ACK/state delay |
| `AEOLUS_SIMULATOR_MAX_PENDING_TIMERS` | `200` | Global cap on outstanding delayed operations |
| `AEOLUS_SIMULATOR_MAX_COMMAND_QUEUE` | `100` | Per-device command-queue depth before fail-fast |
| `AEOLUS_SIMULATOR_RANDOM_SEED` | unset | Seed for deterministic telemetry |

Simulated actuators are ordinary generic MQTT devices. Their acknowledgement capability is configured through the normal `PUT /api/devices/:id/mqtt-command-profile` path by a seed-time bootstrap (`demo/seed/simulator-bootstrap.mjs`), not by the simulator itself.

**Use a fresh, disposable Linux host.** The local showcase overlay shares the
standard stack's broker and storage. Each seed sets the global Data Store budget
to 200 MB, up to 100 collections and 100,000 records per collection. At capacity,
writing fixtures can evict history from unrelated collections. The preflight
check looks for other tabs and automations. It cannot protect that history.

Replace the example password with a unique one for the test installation.

```bash
make showcase                        # real Aeolus + simulated hardware
make showcase-seed PASS=your-password
```

To restart just the simulator and republish its initial state, run `make showcase-reset`. Add visitor restrictions only when those are what you are testing, with `make public-demo-local`. See [demo/README.md](../../demo/README.md).

The reference `reference-water` scenario is a conformance fixture, not a public tab. Its device models live in `src/simulator/`.

### Updating an existing showcase

Updating the local software leaves your dashboard in place. If you set
`AEOLUS_SIMULATOR_SCENARIOS`, remove retired keys from that list or unset it to
use the [current defaults](../../src/simulator/scenarios/index.ts) before running `make showcase`.

**Back up your edits before running `make showcase-seed` again.** It replaces
or removes automations tracked by `_showcase:seed-ledger`, including ones you
edited. It rebuilds declared tabs and panes, removes retired ones tracked by
the ledger and resets the currently declared collections and Shared State buckets.

Old device records, retained MQTT messages and history in retired collections
can remain after reseeding. Storage limits still apply. See
[showcase ownership](../../demo/README.md#showcase-ownership) for details.
`make reset` is a separate full reset.

## Public demo deployment (hardened)

The hosted demo (`demo.aeolus.com.au`) uses the standalone
`demo/compose/hosted-runtime.yml`. It is intentionally separate from the base
stack because the public demo must never use host networking or LAN discovery.

The deployment is split into two layers:

```text
demo/infrastructure/terraform (Terraform)
  -> Lightsail + static IP + SSH firewall + Cloudflare Tunnel/DNS/ingress

demo/operations/deploy + demo/compose/hosted-runtime.yml
  -> immutable Aeolus release + active/golden demo lifecycle
```

See the [hosted demo guide](../../demo/infrastructure/terraform/README.md).
**Fresh host limitation.** The public release check requires an existing seeded
`demo` user. On an empty database the session check fails before the guide's
seed step. Keep the host private and the reset timer disabled until initial
seeding, snapshot verification and the public checks can all complete.

### Runtime / build separation

The Lightsail host does **not** build Aeolus. `demo/compose/hosted-runtime.yml` is
runtime-only and consumes `AEOLUS_APP_IMAGE` / `AEOLUS_FRONTEND_IMAGE`. Local or
CI builds use the explicit `demo/compose/hosted-build.yml` overlay.

For an existing seeded deployment, run `transfer` mode from the operator PC.

```bash
./demo/operations/deploy/deploy-from-pc.sh
```

It builds images locally, streams them over source-restricted SSH, starts the
hardened stack without `--build`, and checks the release. If startup or internal
health checks fail, the script attempts to restore the previous source and image
configuration. A failed external check stops the release without that rollback.

The production stack enforces:

- bridge networking only;
- no public MQTT/backend/frontend/database ports;
- Cloudflare Tunnel as the sole application ingress;
- SSH as the only Lightsail public port, source-restricted by Terraform;
- `no-new-privileges`, dropped Linux capabilities and resource ceilings;
- no Docker socket mounts;
- active DB mounted into Aeolus, golden DB never mounted into Aeolus.

Cloudflare Tunnel/DNS/ingress are preferably managed by Terraform. Manual
Cloudflare dashboard configuration remains possible by setting
`manage_cloudflare=false`.

### Golden / active database and reset

```text
/opt/aeolus-demo/
├── app/
├── golden/aeolus-demo.db   # immutable, verified reset source
└── data/aeolus.db          # active disposable DB
```

**This step runs the seed again and can enable the nightly reset timer.**
Only proceed on a disposable, verified demo deployment after the public checks
have passed. Run on the demo host.

```bash
./demo/operations/deploy/seed-and-create-golden.sh
```

`demo/operations/create-golden.sh` stops DB writers, checkpoints SQLite WAL, runs an
integrity check, preserves the prior golden, and creates the new read-only snapshot.
Checksum and metadata sidecars are built as fresh temporary files and atomically
renamed into place so a previous `0444` sidecar is never truncated in place. The
new checksum is verified before the snapshot is accepted. On success, and on
interrupted/failure recovery, ownership of the active runtime database is restored
to the configured backend uid/gid before backend/simulator restart.

`demo/operations/reset.sh` requires the golden `.sha256` sidecar and refuses to stop
services or replace the active database unless verification succeeds. The systemd
timer in `demo/operations/systemd/` restores the demo around 03:30 Sydney each day.
The deployment script enables the timer only after verifying the golden snapshot
and the public checks, including a demo session. Golden creation can independently
enable it after local checks. Confirm the timer state after either operation.

To replace the disposable active database with the verified golden snapshot,
run the following from the operator machine.

```bash
./demo/operations/deploy/reset-remote.sh
```

Reset remains a presentation-quality mechanism, not a security boundary.

The golden database is bound to the demo's keyring (`AEOLUS_DEMO_SECRETS_DIR`), which a reset keeps. A golden created before the upgrade that encrypts stored secrets has no binding, and the backend refuses to start on it once the keyring is bound ([Secrets at rest](#secrets-at-rest)). After deploying that upgrade, recreate the golden with `seed-and-create-golden.sh` before the next reset.

### GitHub release workflow

`.github/workflows/deploy-demo.yml` no longer SSHes to the VM. A manually
dispatched workflow verifies the selected ref and publishes commit-addressed
backend/simulator + frontend images to GHCR. The operator then deploys those
images from a source-restricted PC in `registry` mode.

This keeps the Lightsail SSH firewall independent of GitHub-hosted runner IPs.
For the first deployment, GHCR is optional; local image transfer is simpler.

Terraform state under `demo/infrastructure/terraform` contains sensitive Cloudflare tunnel
material and is ignored by Git. Treat it as a secret.

## Logging

The backend uses pino structured logs.

A bounded in-memory log buffer supplies the dashboard log viewer. Container logs use size and file-count rotation in Docker Compose.

Logs must not contain credentials (`src/log-safety.ts`, tested end to end by `log-safety.integration.test.ts`):

- request bodies are never logged; a body the parser refuses (malformed JSON, too large) is logged as a category, method, path and request id, and the response carries the same request id with a fixed message;
- errors are logged as type, message, stack and scalar codes only, never the bodies, configs or headers attached to them;
- fields named like secrets (`password`, `apiKey`, `token`, `secret`, `authorization`, `body`) are censored;
- request paths, authored HTTP URLs and webhook targets are logged without query strings;
- a final pass over every line, before stdout and the log buffer, masks Project API keys, JWTs and bearer tokens.

Free-form secrets such as passwords have no recognisable shape, so the last pass cannot catch them; they are kept out by never logging bodies.

## Metrics

`GET /api/health` can return HTTP 200 while MQTT is disconnected. Check the
`mqtt` field for `connected` or `disconnected`. For backend memory use,
read `system.memoryUsageMb` from the authenticated `/api/metrics/summary`.

`prom-client` exposes:

- process and runtime metrics;
- HTTP metrics;
- MQTT throughput;
- device and automation counts;
- automation execution data;
- declared application events by outcome (`aeolus_declared_events_total`), trusted dispatch by outcome (`aeolus_event_dispatch_total`), messages over 64 KiB dropped on the event namespace (`aeolus_event_ingest_oversize_dropped_total`), and emits whose broker copy could not be published (`aeolus_event_broker_copy_failures_total{kind}`, `declared` or `legacy`; the error is logged at most once a minute, with the count since the last). These carry only an `outcome` or `kind` label, never an automation, event or subscription id; per-subscription delivery and drop counts are in the [event subscription API](api.md#event-subscriptions-admin-only).

Prometheus output is served at `/metrics`. The endpoint is closed until `METRICS_TOKEN` is set: without it every request gets `503` with `{"error":"Metrics are not available"}`. With it, a request needs `Authorization: Bearer <METRICS_TOKEN>` (compared in constant time); anything else gets `401`. A scrape configuration:

```yaml
scrape_configs:
  - job_name: aeolus
    authorization:
      credentials_file: /etc/prometheus/aeolus-metrics-token
    static_configs:
      - targets: ["aeolus.local:3001"]
```

With the Data Store enabled, the **Metrics** charts use two sets of records.
The **1h** view shows live rates and gauges for the available retention period.
Longer ranges show HTTP requests and automation runs **per window**. For example,
30 requests in a five-minute window appear as 30 requests. MQTT throughput
remains a rate in messages per second. A chart can sample up to 1,000 points
across a long range, so adding the visible points need not give a range total.

By default, Aeolus samples every 30 seconds, closes windows every five minutes
and keeps live samples for ten minutes. A sample at exactly 12:05 belongs to
the window ending at 12:05. The next window starts just after that boundary.
Counter changes go to the window containing the sample that measured them.
The individual requests or runs may have happened earlier. The first counter
reading after startup or a reset establishes a baseline.

Shutdown finishes an active sample and attempts to save elapsed windows.
On restart, Aeolus uses retained samples to catch up and checks the last saved
window for each series before writing. Storage limits, retention, write failures
and the shutdown deadline can leave gaps. Keep live samples long enough to
cover the aggregation interval and any expected delay.

Existing history is left in place. If multiple rows for the same window reach
the chart, it displays the newest returned row once. Earlier totals can still
include overlapping samples. Older live rows store rates without the original
sampling interval, so converting them uses the configured sampling interval.

## Health and diagnostics

- `/api/health` reports backend, broker, device and automation status.
- `/api/system` reports host details.
- `/api/system/logs` reports recent application logs.
- `/api/system/version` reports local build information without making a network request. An administrator can explicitly run `POST /api/system/version/check` to compare the installed semantic version with the latest published GitHub release.

Aeolus reports update availability but does not update itself from the dashboard. Upgrades are applied through the deployment environment.

## CI

### On pushes and pull requests

[CI](../../.github/workflows/ci.yml) runs on pushes to `main`, PRs targeting `main` and manual dispatch. It checks lint, dependencies, types and backend and dashboard coverage. The coverage run skips individual Docker-dependent groups. A separate serial integration job runs the entire integration directory with Docker and Mosquitto.

After backend and dashboard checks, a selected [Chromium suite](../TESTING.md#pushes-and-pull-requests) exercises editing, network permissions, iframe isolation, storage, Library installs and other workflows on the disposable stack. The job also checks the recovery rehearsal.

### On main pushes

Pushes to `main` and manual CI runs build the backend, dashboard and reloader images on both supported architectures. PRs that change build or dependency inputs also trigger [image checks](../TESTING.md#multi-platform-builds). The advisory report is informational. Review its result separately from the build.

### Full browser tests

The [full workflow](../../.github/workflows/e2e.yml) runs on **every PR to main** and on manual dispatch. It exercises the disposable stack in ordinary mode and then runs the public-demo check. PR runs use no retries and never upload Playwright reports. Logs and reports are subject to credential scanning.

### Daily when main changed

The scheduled run uses the same full workflow when `main` changed in the previous 24 hours. See the [test guide](../TESTING.md#daily-e2e) for the failure diagnostics and report policy.

## Build commands

```bash
npm ci
npx tsc --noEmit
npm run test:coverage:no-broker
npm run build

cd frontend
npm ci
npx tsc --noEmit -p tsconfig.json
npm run test:coverage
npm run build
```

## Backups and upgrades

Before changing a production installation:

1. back up the database and deployment configuration;
2. pull or build the new images;
3. start the backend and allow migrations to complete;
4. check health, logs and connector status;
5. verify the important physical paths.

The migration runner creates its own pre-migration database checkpoint, but this does not replace an off-host deployment backup. Back up the keyring as well as the database ([Secrets at rest](#secrets-at-rest)), and keep the secrets volume's backups separate from the database's: it holds the machine-access journal ([Machine access after a restore](#machine-access-after-a-restore)).

Migration 34 stores optional tab selections and reading warnings. It starts with no selections and preserves existing grants. Older servers refuse schema 34. Restore the pre-upgrade database to roll back, then review machine access and saved LAN approvals before reconnecting.

Migration 33 adds nullable columns to the device registry for field origins, the latest live report time and an optional reporting timeout. The upgrade keeps existing readings. It leaves the new columns empty because a previous registry update may have come from a local command preview. Older servers refuse schema 33. Use the checkpoint or a compatible pre-upgrade backup if you roll back. Keep the matching secrets volume and review the [restore procedure](../production-deployment.md#restore).

Migration 32 adds local HTTP permissions for Automation Projects. Older backends refuse this schema. Keep a verified pre-upgrade backup for rollback. Restoring a full database also restores the saved networks, site switch and project approvals from that backup. The machine-access journal does not track these permissions. Review **Security → Automation networking** before reconnecting a restored installation to device networks.

See [Production deployment](../production-deployment.md).

## Secrets at rest

The backend encrypts the credentials it stores (hardening H2): every connector `password` field (the Hue and Aeolus Remote API keys), the database JWT secret (used when `JWT_SECRET` is unset) and the backend and shared MQTT passwords. User passwords, refresh tokens, Project API keys and MQTT device passwords are stored only as hashes and are unchanged. The cryptography is described in [Tokens and API keys](../security/tokens-and-api.md#keyring).

**The keyring.** The root keys live in a keyring file in `AEOLUS_SECRETS_DIR`, on its own volume (`aeolus_secrets` in Compose), never in the database volume. The backend must be able to write it: it records its first binding there, and key rotation updates it. On the first start of a database that has no keyring binding and when no keyring exists, a keyring is created and the database is bound to it. From then on the database **will not start without that keyring**, and a replacement is never generated. Back it up with `aeolus-secrets backup` (passphrase-protected) and keep the backup off the host: see [Production deployment](../production-deployment.md#the-keyring-back-it-up-separately).

**The first start after upgrading** encrypts the existing secrets before any service reads them, keeping their values, so dashboard sessions, MQTT devices and connectors carry on unchanged:

1. A checkpoint copy of the database is written to `AEOLUS_SECRETS_DIR/pre-secrets-<time>.db` (private, outside the database directory). It holds the old plaintext.
2. Every secret is encrypted into a staging table and decrypted again to check it; plaintext is untouched.
3. One transaction replaces every value with its encrypted form and marks the database encrypted. A crash leaves either all plaintext (the next start repeats the migration) or all encrypted.
4. Every value is compared with the checkpoint, the checkpoint is deleted, and the database is compacted (`VACUUM`, WAL truncation).

The log reports what was encrypted, never a value. A connector that held the literal `********` instead of its key (an old bug) has the field cleared and asks for the key again.

**When startup refuses.** Each refusal names the cause and the command; nothing is changed.

| Cause | What to do |
|---|---|
| The keyring is missing | Restore it: `aeolus-secrets restore --in <keyring-backup>` |
| The keyring belongs to another installation, or lacks a key the database needs | Restore this installation's keyring backup (one that holds the named key ids) |
| The keyring is readable by other users (POSIX) | `chmod 600` the file and `chmod 700` its directory |
| The keyring has been bound before, but this database has no binding: an older backup from before encryption, restored over a bound installation, or a different database | If it is the database you intend to run: `aeolus-secrets adopt --db <path>`, then start (its secrets are then encrypted) |
| The database is encrypted, but a secret location holds plaintext: a deliberate restore or edit, or an older release has run against it | If deliberate: `aeolus-secrets migrate --db <path> --reencrypt-plaintext`. Plaintext is never accepted automatically |
| An encrypted value fails to decrypt (modified, moved to another record, or a different key) | Restore the matching keyring, or a database backup that belongs to it |

Run these commands with the backend stopped. In Compose:

```bash
docker compose stop backend
docker compose run --rm --no-deps backend node dist/cli/aeolus-secrets.js verify --db /app/data/aeolus.db
docker compose start backend
```

`verify` opens the database read-only and prints counts, locations and key ids, never a value. `migrate --db <path>` runs the same migration as startup, offline.

**Older releases.** A release before H2 cannot read encrypted values. Going back means restoring a database backup made before the upgrade, with the older release. There is no command that decrypts a database back to plaintext.

**Plaintext that encryption does not remove.** Encryption protects the live database and backups made after it. It does not erase earlier copies of the old values:

- database backups, volume snapshots and VM images made before the upgrade;
- `aeolus.db.pre-migration.*.bak` checkpoints beside the database from earlier schema migrations, and `hue-credentials.json.migrated` from the legacy Hue import (the first start lists any it finds; it does not delete them);
- the deleted stage-1 checkpoint and the old database and WAL pages: `VACUUM` and WAL truncation rewrite the files, but freed filesystem blocks, the filesystem journal, SSD and SD-card wear-levelled blocks, the page cache and swap can keep the old bytes. Deletion is not secure erasure.

Assume those copies still hold usable credentials. Replace any exposed credentials
using the relevant flags below. Rotate exposed Aeolus Remote keys on the publishing
installation and re-pair affected Hue bridges.

### Key rotation, pruning and credential rotation

Stop the backend first. These offline commands need exclusive database access.
Each requires `--db <path>` and the matching keyring. None prints a key or credential.
Rotate the root key in the standard Compose stack as follows.

```bash
docker compose stop backend
docker compose run --rm --no-deps backend node dist/cli/aeolus-secrets.js rotate --db /app/data/aeolus.db
docker compose start backend
```

**`rotate`** creates a new root key and re-encrypts every stored secret under it. The values do not change, so sessions, MQTT and connectors carry on. It runs in stages:

| Stage | What happens | After a crash here |
|---|---|---|
| R1 | The new key is added to the keyring as `pending` | The old key stays active. Startup logs a warning and runs normally; `rotate` resumes |
| R2 | One database transaction: every secret is re-encrypted and checked against its previous value, the binding records the new key, and a rotation marker is written | Nothing committed (as R1), or everything committed (as below) |
| R3 | The keyring marks the new key `active` and the old one `retired` | Startup checks every secret decrypts under the pending key and that the binding holds it, then promotes it |
| R4 | The marker is deleted | Startup deletes it |

Startup never promotes a key it has not verified. If the keyring and database disagree, for example secrets under a pending key with no marker, a marker naming another key, or one secret still under the old key, it refuses to start and names the locations. Restore a keyring backup and a database backup made together. Back up the keyring after every rotation: an older keyring backup cannot open the rotated database.

The retired key stays in the keyring, so database backups made before the rotation can still be restored. Rotation never removes a key.

`rotate` refuses, changing nothing, while an encrypted value sits outside the recognised secret locations, because it cannot re-encrypt what it cannot classify. Such locations include a connector field that is not one of its type's password fields (after a schema change, for example), a nested connector value, a connector of an unregistered type, a connector configuration that is not valid JSON, and a setting other than the three secret settings. The message names each location; remove or repair them first.

**`prune`** lists the retired keys that no stored secret uses and that were retired longer ago than the retention period (`--retention-days`, else `AEOLUS_KEY_RETENTION_DAYS`, default 400). `--force` ignores the retention period. Neither changes anything. A key still used by a stored secret is never removed, even with `--force`. Neither is a key named by an encrypted value outside the recognised locations, and if such a value names no readable key, `prune` refuses and removes nothing. Nor is a key that signs any segment of the machine-access journal, current or archived: `prune` refuses, removing nothing, when the current journal does not verify, when the keyring records a journal that is missing, or when an archived one cannot be read. Add `--confirm-unrecoverable-backups` to remove the listed keys: every database backup that needs them becomes unrecoverable. The binding is updated first, then the keyring, then `keyring.prev.json` is rewritten without them. Keyring backups made earlier still hold them.

**`rotate-credentials`** replaces the selected credential values. Choose one or
more flags. Check the prerequisites for **all** selected flags before proceeding.

| Flag | When to use it | Expected effect |
|---|---|---|
| `--jwt` | Aeolus manages the JWT signing secret. Refused if `JWT_SECRET` is set. | Deletes every refresh token immediately. At the next backend start, tokens signed with the old key fail and users must sign in again. |
| `--mqtt-backend` | Replace the backend's own broker password and hash. Ordinary restarts reuse the stored password. | The backend uses the new credential on restart in authenticated modes. Open mode checks no password. |
| `--mqtt-shared` | Shared Password mode only. | Retrieve the new value in **Security → MQTT** after restart and update every device using the shared login. |

For example, to replace only the backend's MQTT password in standard Compose,
run these steps in order, checking each result.

```bash
docker compose stop backend &&
  docker compose run --rm --no-deps backend node dist/cli/aeolus-secrets.js rotate-credentials --db /app/data/aeolus.db --mqtt-backend &&
  docker compose start backend
```

**`PENDING ACTIVATION`** means Aeolus has saved the new values. Old MQTT passwords
remain valid at the broker until the backend rewrites the files on startup and
Mosquitto reloads them. Check that MQTT reconnects and the intended clients can
authenticate. MQTT-only rotation leaves dashboard refresh sessions intact.

If the deployment supplies `JWT_SECRET`, replace it in the deployment settings
and recreate the backend so it receives the change. This invalidates old access
signatures. Existing [refresh sessions](../security/tokens-and-api.md) can still
obtain a new access token.

### A lost keyring

Stop the backend and preserve all keyring files in a secure location separate from the database. Keep the secrets directory unchanged while a recovery command runs. Normal startup never replaces a missing keyring.

Check for `keyring.prev.json` beside the configured keyring, even if `init` or a previous attempt created a new file. Destructive recovery refuses to overwrite any previous copy. Check it against the database with the read-only command below. Set `DB_PATH` and `AEOLUS_SECRETS_DIR` to the actual database and keyring directory first.

```sh
aeolus-secrets verify --db "$DB_PATH" --keyring "$AEOLUS_SECRETS_DIR/keyring.prev.json"
```

If verification succeeds, keep the originals safe, restore a copy to the configured keyring path with mode 600 and verify that file before starting the backend. If verification fails, check permissions and other backups. Move an uncertain copy to a separate secure location before attempting recovery. Binding and journal updates preserve an existing previous copy. Later rotation and pruning can replace it, so keep a separate backup. Use `aeolus-secrets restore --in <keyring-backup>` to restore an encrypted backup to an empty keyring path.

If the keys are truly gone, the encrypted secrets cannot be recovered. Review
the full impact before using `recover --db <path> --discard-undecryptable`.

- Aeolus creates a new keyring, binds the database to it, replaces the stored JWT
  signing secret and ends every refresh session. An external `JWT_SECRET` remains
  unchanged.
- **Dashboard sign-in is locked.** With the backend stopped, follow the
  [locked dashboard procedure](#machine-access-after-a-restore). Recovery of
  machine access alone cannot reopen sign-in.
- **Project API and event access is suspended.** Recovery with
  `access-recovery --db <path> --discard-untrusted-journal` revokes all API keys
  and route grants and withdraws all event approvals.
- Aeolus replaces the backend MQTT password and any stored shared password. Per-device MQTT
  credentials are unaffected.
- Connectors with encrypted credentials are disabled and those fields cleared.
  The report identifies the affected connectors so you can add them again.
- Aeolus records destroyed and replaced credentials in `system_settings.secrets_recovery`.
  Neither the report nor this record contains credential values.

Before it commits, every encrypted value left in the database must open with the new keyring. If one would not, for example a nested connector field it cannot identify, it refuses and changes nothing. It also refuses when the keyring is not lost, when `keyring.prev.json` is present, and when another installation's bound keyring is in place. Each step can be resumed after a crash. Afterwards, back up the new keyring, re-issue Aeolus Remote keys on the publishing installations, add the listed connectors again, pair Hue again, and give devices the new shared password. Database backups made before the recovery cannot be opened with the new keyring.

## Project APIs in operation

Published Project APIs ([reference](project-apis.md)) are served by the backend port at
`/api/exposed/v1/<slug>/...`.

- **Network.** The supported deployment is a private LAN or a VPN. Plain HTTP on a trusted
  LAN is an explicit development choice: API keys cross it unencrypted. Otherwise terminate
  TLS in a reverse proxy, set `TRUST_PROXY_HOPS=1` and `EXPOSED_API_REQUIRE_HTTPS=true`, and
  keep the backend port unreachable except through the proxy. The proxy must overwrite
  `X-Forwarded-Proto`, never pass on a client's. A Caddy example:

  ```text
  aeolus.example.lan {
      reverse_proxy /api/exposed/* 127.0.0.1:3001 {
          header_up X-Forwarded-Proto https
      }
  }
  ```

- **Backups.** Publications, snapshots, clients, key hashes, grants and the audit log are all
  in the SQLite database, so the normal database backup covers them. Keys cannot be
  recovered from a backup, only their hashes. Keep the current secrets volume so
  the journal can reapply later revocations. See [Machine access after a restore](#machine-access-after-a-restore).
- **Keys held by a reading installation.** An installation that reads another with the Aeolus
  Remote connector stores that key in its connector configuration, encrypted under its
  keyring ([Secrets at rest](#secrets-at-rest)). Its database backups contain a usable key only
  together with its keyring, or if made before it encrypted its secrets. Revoke the key on the
  publishing installation if either may have been exposed.
- **Rotation and revocation.** Rotate a key from the Endpoints view, choosing the new key's
  expiry and how long the old one overlaps; revoke a key the moment it may have leaked.
  Both take effect on the next request, without a restart.
- **Limits** are in memory and reset when the backend restarts.
- **Testing from the UI** sends the request from the backend through the same `/api/exposed`
  pipeline a client meets. In LAN mode it goes to the backend itself over loopback HTTP. With
  `EXPOSED_API_REQUIRE_HTTPS=true` that would be refused as plain HTTP, so the backend instead
  sends it to `EXPOSED_API_TEST_URL` through the proxy, verifying the proxy's certificate
  (public CAs, or `EXPOSED_API_TEST_CA_FILE`). The proxy must reach the backend from an
  address in `TRUSTED_PROXY_ADDRESSES` and set `X-Forwarded-Proto`; the backend adds no
  forwarding header of its own. Without a test URL, the test answers `409`
  (`test-url-required`) with a message naming the setting; a certificate failure answers
  `502` and is never retried over HTTP.

### Machine access after a restore

Every change that reduces Project API access (revoking or rotating a key, disabling a client, revoking a grant, a republish that ends grants, unpublishing, changing a published API's slug, disabling the automation that serves a published API, deleting an API, demoting or deleting its publisher), every change that ends an event subscription approval (withdrawing or rebinding it, or deleting either automation), and every change that reduces dashboard or MQTT authority (deleting or demoting a user, a password change or reset, signing out, removing an MQTT device credential), is first written to a journal on the secrets volume, `AEOLUS_SECRETS_DIR/access-journal/`, then committed to the database. The journal is protected with a key derived from the keyring and is never in a database backup. The database must run in WAL mode with `synchronous=FULL`; the backend sets and checks both, and refuses to start without them.

At each start, after the secrets checks, the backend compares the database with the journal before it serves any Project API request:

- **Consistent:** normal. A change interrupted by a crash is finished.
- **The database is older than revocations in the journal** (a database backup was restored): every missed revocation is applied again: deleted and demoted users, new passwords, ended sessions, removed MQTT credentials, Project API withdrawals and ended event subscription approvals. Then:
  - every refresh session is ended, so everyone signs in again;
  - the database signing secret is replaced when Aeolus manages it. Access tokens issued before this start are refused even with an external `JWT_SECRET`.
  - the broker password file is rewritten from the database without the removed MQTT credentials. The broker refuses them once it reloads the file (the backend requests the reload as at every start; it does not confirm it). In `open` mode the broker checks no password at all;
  - machine access is **suspended**.
- **The journal cannot be trusted** (missing, damaged, replaced, from another installation, older than the database, or signed with keys the keyring no longer holds), or the keyring was replaced by `recover`: **suspended**. The journal cannot show whether the database was restored, so the first such start also ends every refresh session and replaces the JWT secret, as above. It also **locks dashboard sign-in**: the database may hold admins deleted since, or old passwords, and nothing can show otherwise. While locked, sign-in, session refresh, first-run setup and demo sessions answer `503` for every account. Recovering machine access does not lift the lock. With the backend stopped, run `aeolus-secrets dashboard-recovery --db <path> --admin <username>` (it prompts for a new password, or reads `--password-file`): that account becomes the only administrator with the new password, every other account's password is locked and every other administrator becomes a user, and every session ends. Then sign in, delete the accounts that should not exist, and reset the others. The lock is also set by `recover` (lost keyring), and when a database older than a machine-access recovery is restored.
- **No journal yet, but keys, grants or event subscription approvals exist** (for example a database from before this feature): **suspended** until an administrator decides.

While suspended, every caller with a valid key and grant gets `503` with `Retry-After: 300`, and no endpoint handler runs; a bad key is still `401` and an ungranted route `404`. Dashboard users can sign in unless a separate dashboard lock is active (see above). Signed-in admins see a warning on every page, and **Review** (or the Endpoints section of any project) explains the cause and offers recovery.

**Before confirming recovery**, check the affected clients and event
subscriptions. Recovery revokes **all Project API keys and grants** and
**withdraws every approved event subscription**. It keeps the client and
binding records. An automation relying on these events will stop receiving
them until you bind and approve each subscription again.

Confirm via **Review** in the dashboard, or check the impact offline with
the backend stopped. `access-status` runs the same journal checks as startup
and can apply missed revocations. It reports counts of affected keys, grants
and event approvals.

```bash
docker compose stop backend
docker compose run --rm --no-deps backend node dist/cli/aeolus-secrets.js access-status --db /app/data/aeolus.db
```

Review the reported reason and required flags in the table below. If the
journal is trusted and the report calls for ordinary recovery, run the
following. Stop if recovery fails.

```bash
docker compose run --rm --no-deps backend node dist/cli/aeolus-secrets.js access-recovery --db /app/data/aeolus.db &&
  docker compose start backend
```

**After recovery**, sign in as an administrator. If the dashboard remains
locked, complete the separate dashboard recovery first.

1. Issue new keys, grant the intended routes and update each consumer, including
   Aeolus Remote connectors. Verify a read with the replacement key.
2. In each receiving project, open **Events → Bindings (admin)**. For each
   intended subscription, choose **Bind again**, select the producer, then
   **Review and approve** the contract. Check the delivery count when the next
   event arrives. See [Connect two automations](../how-to/connect-automation-events.md).

| Command | Does |
|---|---|
| `access-status --db <path>` | Checks the journal as a start would (finishing an interrupted change, re-applying missed revocations) and reports whether access is suspended, why, and what recovery would revoke |
| `access-recovery --db <path>` | Revokes all API keys and grants, withdraws all event approvals and lifts suspension. Requires suspension unless `--force` is supplied. |
| `… --discard-untrusted-journal` | Needed when the journal cannot be trusted: the old journal is moved aside (`access-journal.untrusted-<time>-<id>`, never deleted) and a new one started. Each step can be resumed after a crash, and every old key is revoked before any journal file changes |
| `… --force` | Recovers while not suspended: after restoring the database **and** the secrets volume from the same backup set, which the journal cannot detect |
| `access-init --db <path> --trust-current-state` | Only for an installation that has never had a journal. Starts the journal while keeping current keys, grants and event approvals. Use only if you know none was revoked and then restored. |

**Backups.**

- Back up the secrets volume separately. Keep the current secrets volume when [restoring the database](../production-deployment.md#restore). A full rollback of both volumes, including a whole-disk or VM snapshot, rolls back the journal too. Aeolus cannot detect that. Before reconnecting clients after such a rollback, run `access-recovery --db <path> --force` and review the restored dashboard accounts and MQTT credentials separately.
- `aeolus-secrets backup` exports the keys only. Losing the journal suspends machine access and may also lock dashboard sign-in.
- `prune` never removes a key the journal still needs.

While the journal cannot record a change, the change is refused with `503` and nothing happens: this includes renaming a published API and disabling an automation that serves one. Recover machine access first. **Operational safety:** until then, an automation that serves a published API cannot be disabled or deleted from Aeolus and keeps running, so if it controls hardware, be ready to recover machine access (or make the secrets volume writable and restart) promptly, or stop the device another way. Enabling is never journaled, so after a restore an automation disabled since the backup stays disabled even if it was enabled again later.

**`JWT_SECRET` set outside Aeolus.** The backend cannot change it, and does not claim to. After a detected restore it still ends every refresh session and refuses access tokens issued before that start, and every request checks the account's current role. To also end the old secret's signing authority (for example if the secret itself may have leaked), set a new `JWT_SECRET` and recreate the backend with the updated setting. A signing-key change alone leaves refresh sessions intact.

**Dashboard and credential changes while the journal is unusable.** Signing out, a password change, deleting or demoting a user without published Project APIs, and removing an MQTT credential are still made, without a journal record and with a warning in the log: refusing them would keep that authority usable now. A database restored to before such a change can bring it back. Demoting or deleting a user whose Project API approvals must be withdrawn is refused, as other machine-access changes are.

**Not covered.**

- Direct database edits bypass the journal. Use [the account recovery guide](../how-to/reset-admin-password.md) for forgotten passwords.
- The code of an earlier publication: a restored database serves the snapshot it recorded, to the grants that survived each republish.
- `aeolus-secrets rotate-credentials` runs offline and is not journaled. A database restored to before it brings back the earlier JWT secret and shared MQTT password, unless a journaled change made after the backup lets the restore be detected. After rotating a credential because it leaked, keep no database backup from before the rotation, or rotate again after restoring one.
- The shared MQTT password (`shared_password` mode) is a single credential: it is not journaled.

**Public demo.** The demo cannot publish or grant Project APIs, so its database never has journaled changes. `create-golden.sh` refuses a database that has any, and `reset.sh` fails if the backend suspends machine access after a reset.

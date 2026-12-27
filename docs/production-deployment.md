# Production Deployment Guide

A practical guide for running Aeolus on a Raspberry Pi in production. Covers authentication, MQTT security, TLS, firewalling, backups, monitoring, and updates.

Aeolus runs as four long-running services defined in `docker-compose.yml`, plus a one-shot Mosquitto config initializer:

| Service | Network | Port | Description |
|---------|---------|------|-------------|
| `mosquitto-config-init` | one-shot | — | Seeds the Docker-managed live Mosquitto config volume from the committed baseline on first creation |
| `aeolus-mosquitto` | bridge | `1883` | Eclipse Mosquitto MQTT broker |
| `aeolus-mosquitto-reloader` | shares Mosquitto's PID namespace | — | Sidecar that watches the shared Mosquitto config volume and sends `SIGHUP` to the broker when the password file or config changes |
| `aeolus-backend` | **host** | `3001` | Express API + automation engine + WebSocket |
| `aeolus-frontend` | bridge | `3000` → `8080` | React dashboard (nginx-unprivileged) |

> The backend uses `network_mode: host` so it can do UDP-broadcast discovery (Kasa) and reach LAN devices (Hue bridge) directly. That means the backend binds port `3001` straight onto the host rather than through Docker port mapping.

> The `seed` service is defined behind the `seed` Compose profile for one-shot demo seeding. It is **not** started by `docker compose up` — run it on demand (`make seed PASS=...`).

---

## 1. Authentication & First-Run Setup

Authentication is always on — there is no anonymous/disabled mode for the dashboard. On first launch (no admin exists yet), Aeolus serves a **Setup Page** on every route. Create the admin account there:

- Username (non-empty)
- Password (minimum 8 characters)

After setup you get a JWT-based session: a short-lived access token (15 min) held in memory plus an httpOnly refresh cookie (7 days). Non-admin users belong to groups with per-tab `read` / `interact` / `write` permissions.

For the full auth model — token flow, group permissions, user management API, and emergency admin recovery — see **[security reference](security/README.md)**.

### JWT secret

By default Aeolus generates a random 256-bit signing key on first run and stores it in the database, encrypted under the keyring. To pin it across rebuilds (recommended if you ever restore to a different machine), set `JWT_SECRET`. Changing the secret invalidates all existing sessions.

---

## 2. MQTT Broker Security

The committed `mosquitto/mosquitto.conf` ships with `allow_anonymous true` — fine for a trusted LAN during setup, but you should lock it down for production.

### Security modes in Aeolus

The **Security → MQTT Security** screen supports three modes:

| Level | Description |
|-------|-------------|
| **Open** | No authentication, for development or a tightly trusted network |
| **Shared Password** | One credential shared by external devices |
| **Per-Device** | A separate username and password for each device |

The backend provisioning service can write the Mosquitto configuration and password file, then reload the broker. The default Compose stack wires this up through the Docker-managed `mosquitto_config` volume (`MQTT_PASSWORD_FILE` / `MQTT_CONFIG_FILE`) and the `aeolus-mosquitto-reloader` sidecar, which `SIGHUP`s Mosquitto when the files change (`MQTT_RELOAD_STRATEGY=none`; the backend writes files and lets the sidecar reload). A one-shot init service seeds the runtime volume from the committed `mosquitto/mosquitto.conf` when the volume is first created. The tracked `mosquitto/` directory is source-only and is never recursively owned by a running container. No Docker socket is mounted; the reload happens over a shared PID namespace, not the Docker API.

> **MQTT security is built into the standard stack:** it includes the writable runtime config volume and reload sidecar needed for Open, Shared Password and Per-Device changes. All three modes are available from the dashboard without feature flags. The Docker socket is deliberately never mounted — do not expose it to make this feature work.

See [MQTT security](security/mqtt.md) for the credential model and provisioning API.

### Manual broker configuration

If you choose to manage Mosquitto manually instead of using the dashboard, edit the live Docker volume rather than the tracked `mosquitto/` source directory. Start the broker once so the config volume is created and seeded:

```bash
docker compose up -d mosquitto
```

Create or update a broker password inside the live config volume:

```bash
docker compose exec -u 0 mosquitto \
  mosquitto_passwd -b -c /mosquitto/config/password_file aeolus 'replace-this-password'
```

Add more users without `-c`, because `-c` recreates the file:

```bash
docker compose exec -u 0 mosquitto \
  mosquitto_passwd -b /mosquitto/config/password_file another-user 'another-password'
```

Copy the current live config out, edit it locally, then copy it back. This deliberately operates on runtime state rather than the committed template:

```bash
docker compose cp mosquitto:/mosquitto/config/mosquitto.conf ./mosquitto.runtime.conf
```

Set the relevant lines to:

```conf
listener 1883
allow_anonymous false
password_file /mosquitto/config/password_file
persistence true
persistence_location /mosquitto/data/
log_dest stdout
```

Then install it into the live volume and reload the broker:

```bash
docker compose cp ./mosquitto.runtime.conf mosquitto:/mosquitto/config/mosquitto.conf
docker compose exec -u 0 mosquitto kill -HUP 1
rm ./mosquitto.runtime.conf
```

Configure the backend credential in `.env`, URL-encoding reserved password characters:

```env
MQTT_BROKER_URL=mqtt://aeolus:replace-this-password@localhost:1883
```

Recreate the backend and inspect the logs:

```bash
docker compose up -d --force-recreate backend
docker logs aeolus-mosquitto --tail 50
docker logs aeolus-backend --tail 50
```

Back up the `mosquitto_config` Docker volume with the rest of the deployment state if you manage broker credentials manually.

---

## 3. HTTPS via Reverse Proxy

The default frontend build talks directly to `http://<host>:3001` and `ws://<host>:3001/ws`. When the dashboard itself is served over HTTPS, browsers will block those insecure requests. Build the frontend with secure API and WebSocket URLs before placing it behind a reverse proxy.

For a single origin such as `https://aeolus.local`, create `frontend/.env.production.local`:

```env
VITE_API_URL=https://aeolus.local
VITE_WS_URL=wss://aeolus.local/ws
```

Then rebuild the frontend:

```bash
docker compose build --no-cache frontend
docker compose up -d frontend
```

Keep that local environment file out of version control if it contains site-specific hostnames.

### Caddy example

```caddyfile
https://aeolus.local {
  tls internal

  handle /api/* {
    reverse_proxy localhost:3001
  }

  handle /ws {
    reverse_proxy localhost:3001
  }

  handle {
    reverse_proxy localhost:3000
  }
}
```

```bash
sudo systemctl reload caddy
```

### nginx example

```nginx
server {
    listen 443 ssl;
    server_name aeolus.local;

    ssl_certificate /etc/ssl/certs/aeolus.crt;
    ssl_certificate_key /etc/ssl/private/aeolus.key;

    location /api/ {
        proxy_pass http://localhost:3001;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /ws {
        proxy_pass http://localhost:3001;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location / {
        proxy_pass http://localhost:3000;
    }
}
```

Public tunnels should point at the reverse proxy, not only at the frontend container, so `/api` and `/ws` share the same protected origin. Restrict public access with the tunnel provider's identity controls as well as Aeolus authentication.

For either example, set `TRUST_PROXY_HOPS=1` in the project `.env` and recreate the backend. Caddy supplies the forwarded scheme/client address automatically; the nginx example above sets them explicitly. With exactly one trusted hop, `AUTH_COOKIE_SECURE=auto` sees the original HTTPS scheme and the rate limiter keys requests by the original client IP rather than by the proxy. Leave `TRUST_PROXY_HOPS=0` when clients connect to Aeolus directly.

**Only the proxy may set forwarded headers.** A hop is trusted only when it also comes from an address in `TRUSTED_PROXY_ADDRESSES` (default `loopback`, which covers a Caddy or nginx on the same host, as in both examples). Any other client's `X-Forwarded-For` and `X-Forwarded-Proto` are ignored, so a LAN host that reaches port 3001 directly cannot pose as a different client to the login rate limiter or claim HTTPS. If your proxy runs elsewhere (another host, or a container on a Docker bridge network), set `TRUSTED_PROXY_ADDRESSES` to its address or range, for example `172.18.0.0/16` or `uniquelocal`; until you do, Aeolus logs "Forwarded headers from a peer that is not a trusted proxy were ignored" and treats the proxy as the client.

Also set `BIND_ADDRESS=127.0.0.1` when the proxy is on the same host, so the backend is not reachable directly at all. With the default host networking the backend otherwise listens on every interface.

---

## 4. Firewall Rules

Use UFW to restrict access to the LAN only. Replace `192.168.1.0/24` with your actual subnet.

```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing

# Allow SSH (so you don't lock yourself out)
sudo ufw allow ssh

# Allow Aeolus ports from the LAN only
sudo ufw allow from 192.168.1.0/24 to any port 3000 proto tcp  # Frontend
sudo ufw allow from 192.168.1.0/24 to any port 3001 proto tcp  # Backend API
sudo ufw allow from 192.168.1.0/24 to any port 1883 proto tcp  # MQTT

# Deny those ports from anywhere else (implicit with default deny, but explicit is clearer)
sudo ufw deny 3000
sudo ufw deny 3001
sudo ufw deny 1883

sudo ufw enable
sudo ufw status verbose
```

> UFW processes rules in order. The `allow from LAN` rules match before the `deny` rules for LAN traffic, while WAN traffic hits the deny rules.

---

## 5. Backup & Restore

Aeolus application state such as configuration, automations, users, history and Data Store content lives in a single SQLite database (`better-sqlite3`, WAL mode) inside a Docker volume. Mosquitto is a separate service and can persist broker/security state (for example credentials) outside that database, so back up any deployment-specific broker files as well when you use them.

> **Data volume ownership.** The backend runs as an unprivileged user. The entrypoint repairs ownership when the directory has the wrong owner. It can miss individual files copied as root into an otherwise correctly owned directory. Check file and directory ownership before restarting. Stage restored files as the application user as shown below.

### Locate the database

These examples assume the standard Linux Compose project, a local Docker daemon,
and the SQLite CLI on the host. Run them from the same project directory with
the same project name and configuration used for deployment. Record the build
commit, image IDs, data and secrets volume names and snapshot time together.
Keep enough space for both the original volume and a restored copy.

```bash
docker inspect aeolus-backend --format '{{.Image}} {{range .Mounts}}{{.Destination}}={{.Name}} {{end}}'
```

### Safe backup

Use [SQLite online backup](https://sqlite.org/backup.html) even when the backend
is stopped. A file copy of the main database alone can miss committed writes in
the write-ahead log (WAL). Keep the old database, WAL and shared memory files
together. Never attach those sidecars to a different snapshot.

Save this as `~/scripts/backup-aeolus.sh` and run it before an upgrade. It needs
read access to the mounted database through sudo. It requires an existing source,
uses a private directory for each attempt and publishes the file only after
validation. Only take the final `aeolus.db` from a successful run. A structural
check alone cannot establish which installation the database belongs to.

```bash
#!/usr/bin/env bash
set -euo pipefail
umask 077
data=$(docker inspect aeolus-backend --format '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{.Source}}{{end}}{{end}}')
[[ "$data" == /* && "$data" != / ]] && sudo test -s "$data/aeolus.db" || exit 1
mkdir -p "$HOME/backups/aeolus"
dir=$(mktemp -d "$HOME/backups/aeolus/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXXXX")
cd "$dir"
sudo sqlite3 -batch -bail -readonly "$data/aeolus.db" '.backup snapshot.tmp'
sudo chown "$(id -u):$(id -g)" snapshot.tmp
chmod 600 snapshot.tmp
test "$(sqlite3 -batch -bail -readonly snapshot.tmp 'PRAGMA integrity_check')" = ok
sqlite3 -batch -bail -readonly snapshot.tmp 'SELECT max(id) FROM schema_migrations'
mv snapshot.tmp aeolus.db
printf 'Verified snapshot: %s/aeolus.db\n' "$dir"
```

Copy the verified snapshot off the host. Record the schema version printed above.
Treat failed attempts and backups as sensitive. Use a separate protected store
for the secrets volume, including its access journal, and for the external
credentials and broker configuration needed to recover the installation.

### The keyring: back it up separately

The backend's keyring of encryption keys lives on its own volume (`aeolus_secrets`), not in the database volume, so the database backups above do not include it, by design. A database bound to a keyring will not start without it. Make a passphrase-protected keyring backup once after the first start, and again whenever the keys are rotated, and keep it away from this host and away from the database backups (a password manager, a USB key):

```bash
umask 077
save="keyring-$(date -u +%Y%m%dT%H%M%SZ).json"
docker compose run --rm --no-deps backend node dist/cli/aeolus-secrets.js backup --out "/app/secrets/$save" &&
  docker compose cp "backend:/app/secrets/$save" "./$save"
```

The command prompts for the passphrase; it is never passed as an argument. To check that a database backup and a keyring belong together without starting anything: `aeolus-secrets verify --db <backup.db>`. To recreate a lost keyring: `aeolus-secrets restore --in keyring-backup.json`.

The stored credentials (connector API keys, the JWT secret, the MQTT passwords) are encrypted under the keyring, so a database backup is restorable only together with a keyring backup holding its keys, and a database backup alone does not reveal them. Backups made **before** the upgrade that encrypted them still hold them in plaintext: protect or expire those, and treat their credentials as exposed if one leaks. Restoring such a backup onto an installation whose keyring is already in use is refused until you confirm it with `aeolus-secrets adopt`. Details, recovery steps and what encryption does not erase: [Secrets at rest](reference/operations.md#secrets-at-rest).

### Automated nightly backup

Use the same script for scheduled backups. The job must be able to read the
Docker mount and use sudo non-interactively. Run a supervised backup first and
verify the off-host copy. Monitor free space and failed jobs. The script does
not prune backups. Set a retention policy for the snapshots and keep matching
keys for at least as long.

```bash
chmod +x ~/scripts/backup-aeolus.sh
crontab -e
```

```cron
0 3 * * * /home/pi/scripts/backup-aeolus.sh >> /home/pi/backups/backup.log 2>&1
```

### Restore

**Decide on a recovery point first.** Restoring replaces application history
after that point. Keep devices in a safe state and isolate traffic, including
MQTT and external connectors, before starting a restored backend. Scheduled
automations can run on startup. Rehearse with a disposable installation first.

1. Identify the backup, target build and current volumes. Check [rollback
   compatibility](#rollback). Use a verified standalone snapshot. Stop the stack
   and any other writers, retaining the old volumes. Keep a recovery copy of the
   current data and secrets separately. Never use `down -v` here.
2. Keep the **current** secrets volume, including its journal. A keyring export
   alone does not contain revocations. If the volume is lost, the keyring does
   not match or the journal is untrusted, stop and follow [Secrets at
   rest](reference/operations.md#secrets-at-rest) and [Machine access after a
   restore](reference/operations.md#machine-access-after-a-restore).
3. Stage the snapshot in a **new empty volume**. The following example assumes
   standard Compose with no additional override files. If you already use
   overrides, merge the volume mapping into your normal deployment configuration
   and verify the resulting mounts. Keep the same project and secrets volume.

```bash
# In a dedicated Bash shell. Set SNAPSHOT to the absolute verified file path first.
set -euo pipefail
: "${SNAPSHOT:?set SNAPSHOT to a verified standalone database}"
[[ "$SNAPSHOT" == /* && -f "$SNAPSHOT" && -s "$SNAPSHOT" ]]
docker compose stop
volume=$(docker volume create)
printf 'New recovery volume: %s\n' "$volume"
override=$(mktemp "$HOME/aeolus-recovery-XXXXXXXX")
printf 'volumes:\n  backend_data:\n    external: true\n    name: "%s"\n' "$volume" > "$override"
printf 'Keep this Compose override: %s\n' "$override"
compose=(docker compose -f docker-compose.yml -f "$override")
"${compose[@]}" run --rm --no-deps -T backend sh -ec '
  umask 077
  test "$DB_PATH" = /app/data/aeolus.db
  test -s /app/secrets/keyring.json
  existing=$(ls -A /app/data)
  test -z "$existing"
  set -C
  cat > /app/data/aeolus.db
  node -e "const db = require(\"better-sqlite3\")(process.env.DB_PATH, {readonly:true, fileMustExist:true})
    if (db.pragma(\"integrity_check\", {simple:true}) !== \"ok\") process.exit(1)
    console.log(db.prepare(\"SELECT max(id) AS version FROM schema_migrations\").get())
    db.close()"
  node dist/cli/aeolus-secrets.js verify --db /app/data/aeolus.db
' < "$SNAPSHOT"
```

**Stop on any error.** Keep the original volume intact. Never copy another
snapshot over a failed attempt. Check the schema against the intended release
and the keyring verification output, including any connector types it could not
examine. This verification does not validate the journal or run migrations.

4. Make the new volume mapping persistent in every service start, update and
   recovery command. A plain `docker compose up` without that mapping would
   select the old volume. With the same shell and chosen compatible images,
   start with `"${compose[@]}" up -d`. Inspect the mounts again and verify
   the new data volume and original secrets volume. Confirm health, expected
   records, sign-in, revocations, automation enablement and broker state before
   reconnecting devices or clients. Keep the old volume for investigation.
5. When the current journal records later revocations, startup replays them,
   ends sessions and suspends machine access. An untrusted journal can also
   lock dashboard sign-in. Follow [Machine access after a
   restore](reference/operations.md#machine-access-after-a-restore) before
   authorising recovery. Machine recovery revokes all Project API keys, grants
   and event subscription approvals. Rolling back both volumes together can
   hide revocations. Check external credentials and offline rotations separately.

### Automatic pre-migration backups

Before upgrading an existing database, Aeolus uses SQLite to take a standalone snapshot that includes committed writes still in the WAL. Aeolus flushes and reopens the snapshot, runs SQLite’s integrity check and publishes it beside the database as `aeolus.db.pre-migration.<timestamp>.bak`. A successful upgrade retains the five most recent copies. Keep your own off-volume backups and the matching secrets volume as well.

Stop other writers before upgrading. If snapshot creation or verification fails, startup stops before changing the schema. A competing commit detected before a migration also stops startup. Each migration has its own transaction, so earlier successful migrations can remain committed. Check free space, volume permissions and other writers before retrying. A snapshot needs space for a standalone database and a filesystem that supports hard links. Aeolus never restores a snapshot automatically.

---

## 6. Monitoring

### Health endpoint

```bash
curl http://localhost:3001/api/health
```

Returns MQTT connection state, device count, uptime, and memory usage. Use it for external monitoring.

### Prometheus metrics

The backend exposes `/metrics` in Prometheus text-exposition format (MQTT throughput, device counts, automation execution, HTTP stats, WebSocket connections, system resources).

The endpoint is closed by default. Set `METRICS_TOKEN` to a random value (for example `openssl rand -hex 32`) and restart the backend; until then `/metrics` answers `503` and serves nothing. With the token set, the endpoint requires `Authorization: Bearer <token>` and bypasses JWT auth so Prometheus can scrape it without a user account:

```bash
curl -H "Authorization: Bearer $METRICS_TOKEN" http://localhost:3001/metrics
```

In Prometheus, keep the token in a file only Prometheus can read and reference it with `authorization.credentials_file` ([example](reference/operations.md#metrics)). Aeolus also has a built-in two-tier metrics history with charts in the **Data** tab, so Grafana is optional.

### Docker health checks

The backend image checks `GET /api/health` on localhost at the configured `PORT` (default 3001) every 30 seconds, with three retries. The probe drops root privileges, or keeps the configured non-root UID. It requires a complete 2xx response within four seconds. It checks API availability independently of the MQTT connection. Docker reports an unhealthy status, but Compose does not restart a running container solely because its healthcheck fails. Use an external monitor, systemd policy or another narrowly scoped supervisor if automatic recovery is required.

Update the Compose configuration and hosted operations scripts before switching to the new image. Old backend health commands require `wget`, which the new image omits. The current Compose files inherit the image’s own probe, including on rollback. The hosted release gate passes `scripts/backend-health.mjs` to Node over stdin so it can also check older images.

```bash
docker ps --format "table {{.Names}}\t{{.Status}}"
```

### Container logs

```bash
docker logs aeolus-backend --tail 100
docker logs aeolus-backend -f
docker logs aeolus-backend 2>&1 | grep -i error
```

Application logs are also viewable in the dashboard's **System** tab.

### Simple uptime alert

```cron
# Check health every 5 minutes, notify on failure
*/5 * * * * curl -sf http://localhost:3001/api/health > /dev/null || echo "Aeolus backend is DOWN" | mail -s "Aeolus Alert" you@example.com
```

Or run [Uptime Kuma](https://github.com/louislam/uptime-kuma) on the same Pi for a dashboard with notifications.

---

## 7. Environment Variables

`docker-compose.yml` explicitly allowlists the supported backend settings from the project `.env` file. This keeps normal configuration predictable without passing every ambient shell variable into the container. `AEOLUS_PUBLIC_DEMO` is intentionally excluded; only the dedicated public-demo overlays can enable that mode.

| Variable | Default | Production value | Description |
|----------|---------|------------------|-------------|
| `NODE_ENV` | `production` in Compose | `production` | Suppresses stack traces in error responses; source development may override to `development` |
| `PORT` | `3001` | `3001` | Backend API port (set via `API_PORT` in compose) |
| `MQTT_BROKER_URL` | `mqtt://localhost:1883` | deployment-specific | Broker URL; set it in `.env` when the broker requires credentials |
| `MQTT_TOPICS` | `#` | `#` | MQTT subscription filter |
| `DB_PATH` | `./data/aeolus.db` | `/app/data/aeolus.db` | Database path (the Docker volume path) |
| `LOG_LEVEL` | `info` in Compose | `info` | Log verbosity (`debug`, `info`, `warn`, `error`); source development may override to `debug` |
| `RATE_LIMIT_RPM` | `1000` | `1000` | Max API requests per minute per IP |
| `CORS_ORIGINS` | _(empty)_ | `https://aeolus.local` | Extra dashboard origins, comma-separated. The API origin and the same scheme and host on `FRONTEND_PORT` are allowed by default. |
| `TRUST_PROXY_HOPS` | `0` | `1` behind one Caddy/nginx proxy | Number of trusted reverse-proxy hops; keep 0 for direct/LAN access |
| `TRUSTED_PROXY_ADDRESSES` | `loopback` | the proxy's address or range | Where a trusted hop must come from: addresses, CIDR ranges, `loopback`, `linklocal`, `uniquelocal`. Other peers' forwarded headers are ignored |
| `BIND_ADDRESS` | unset (every interface) | `127.0.0.1` behind a same-host proxy | Interface the backend listens on |
| `AUTH_COOKIE_SECURE` | `auto` | `auto` behind a correctly trusted HTTPS proxy | Refresh-cookie Secure policy |
| `STATE_HISTORY_MAX` | `100` | `100` | Max state-history records kept per device |
| `HISTORY_RECORD_INTERVAL` | `5000` | `5000` | Minimum ms between recorded state-history points (throttle) |
| `JWT_SECRET` | _(auto-generated)_ | _(your 256-bit key)_ | JWT signing key; auto-generated and stored in the DB if unset |
| `MQTT_PASSWORD_FILE` | `mosquitto/password_file` | set by the standard Compose stack | Live broker password-file path; only set this by hand in a custom runtime |
| `AEOLUS_PROJECT_DIR` | _(process.cwd())_ | deployment-specific | Project/config root used to locate Mosquitto files in a custom runtime |
| `METRICS_TOKEN` | _(empty)_ | _(your token)_ | Bearer token for `/metrics`; the endpoint answers `503` until it is set |
| `FRONTEND_PORT` | `3000` | `3000` | Frontend container host port |
| `VITE_API_URL` | `http://<host>:3001` | site URL | Build-time frontend API URL, required for HTTPS deployments |
| `VITE_WS_URL` | `ws://<host>:3001/ws` | site WebSocket URL | Build-time frontend WebSocket URL, required for HTTPS deployments |
| `MQTT_PORT` | `1883` | `1883` | MQTT broker host port |

Example production `.env`:

```env
NODE_ENV=production
LOG_LEVEL=info
RATE_LIMIT_RPM=1000
CORS_ORIGINS=https://aeolus.local
JWT_SECRET=replace-with-a-long-random-string
METRICS_TOKEN=replace-with-a-random-token
# Set to 1 only when exactly one trusted reverse proxy terminates HTTPS.
TRUST_PROXY_HOPS=1
AUTH_COOKIE_SECURE=auto
```

When Aeolus is behind one Caddy/nginx reverse proxy, `TRUST_PROXY_HOPS=1` lets Express use that hop's forwarded scheme/IP for secure-cookie detection and per-client rate limiting. Do not set a larger value than the actual trusted proxy chain, and never use an unrestricted `trust proxy=true`.

---

## 8. Updates

Aeolus does **not** self-update from the web UI (that feature, and the Docker socket mount it required, were removed for security — see Section 9). Updates are applied externally.

### Manual update (via SSH)

```bash
cd ~/aeolus
git pull --ff-only origin main
docker compose up --build -d
```

This pulls the latest code, rebuilds images, and restarts containers. The dashboard's **System** tab shows the current build information without making any network request. An administrator can explicitly run the version check, which compares the installed semantic version against the latest published GitHub Release and reports whether a newer one exists. It surfaces that an update exists; applying it is a manual step.

### Rollback

Before upgrading, retain the previous build and deployment configuration, the
verified pre-upgrade backup and its schema version. Keep the secrets volume
and journal current. Rehearse the rollback while isolated from live equipment.

1. Stop the stack and other writers. Preserve the current state. Check the
   current schema against the target release's [migration
   registry](../src/db/migrations/index.ts) and confirm it supports the current
   keyring, journal and secret formats. Check even after a failed upgrade,
   because earlier migrations can have committed.
2. If compatible, use the previous verified images and configuration with
   the intended mounts. If the database is newer, **the older backend refuses
   to start**. Prefer a compatible forward fix. If a rollback is necessary,
   agree on the data loss since the backup and follow [Restore](#restore)
   with a compatible pre-upgrade snapshot. Never edit migration history to
   force a downgrade. Stop if compatibility is uncertain.
3. Verify mounts, version, access state and device behaviour as in the restore
   checklist. A successful image build alone does not verify recovery.

See the [disposable recovery rehearsal](TESTING.md#adverse-condition-drill).

---

## 9. Security Hardening

The default deployment removes several high-risk host-control paths, but it should still be treated as an edge service that needs ordinary network and host hardening:

- **No Docker socket mount** — the backend container has no access to `/var/run/docker.sock`, so a compromised container cannot control the host's Docker daemon. Mosquitto reloads do not require that privilege: the default stack uses a narrowly scoped `mosquitto-reloader` sidecar sharing Mosquitto's PID namespace and watching the shared config directory. Open, Shared Password and Per-Device provisioning are all supported by that plumbing without feature flags.
- **No host control in the system router** — `/api/system` exposes diagnostics only: `GET /` (admin), `GET /logs` (admin) and `GET /version` (local build info, no network I/O). The one non-GET route, `POST /version/check`, is admin-only, changes nothing locally, and exists so an update check never runs merely because somebody opened the System page. There are no shutdown, reboot, update, or prune endpoints; host control is done via SSH/Docker, not the web app.
- **No git or Docker CLI in the production image** — the build commit is baked into `dist/build-info.json` at build time, so no runtime git is needed.
- **Backend runs as a non-root user** — the container starts as root only long enough for the entrypoint to repair volume ownership, then uses `setpriv` to run Node as the unprivileged `aeolus` user. The application process never runs as root.
- **Authentication always on** — bcrypt (cost 12) password hashing, short-lived JWTs, httpOnly refresh cookies, and login rate-limiting (5 attempts/min per IP).
- **Sandboxed automations** — user scripts run in `isolated-vm` V8 isolates (32 MB cap, 5 s timeout, no filesystem, no module imports).
- **LAN-only by default** — combine with the firewall rules (Section 4) and a TLS reverse proxy (Section 3) for a hardened deployment.

> **Native build dependencies are confined to the builder stage.** Debian Bookworm builds the native addons with `python3`, `make` and `g++`. The image copies Node and the compiled modules into Ubuntu 24.04 LTS, upgrades the base packages and requests `util-linux` for `setpriv` and `libstdc++6` for the C++ runtime. The `aeolus` account retains UID and GID 999. The image removes Ubuntu’s default account so numeric user 1000 remains available for hosted deployments.
>
> A separate Debian stage generates the public CA bundle and hashed certificates. Pull fresh base images and rebuild without the layer cache to refresh OS packages and certificates. The runtime omits the system OpenSSL command and `update-ca-certificates`. Node retains its own TLS implementation and the system trust store.

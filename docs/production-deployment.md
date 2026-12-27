# Production Deployment Guide

This guide covers the standard Docker Compose installation on a Linux host, including Raspberry Pi. Run Compose commands from the repository root, keeping the same project name and override files throughout.

> **Before first start**, restrict access to the people commissioning the site. The first successful setup request creates the administrator. The bundled MQTT broker starts in Open mode. Claim the account and choose a broker policy before admitting other clients.

Aeolus runs as four long-running services defined in `docker-compose.yml`, plus a one-shot Mosquitto configuration service. The table shows the default ports.

| Service | Network | Port | Description |
|---------|---------|------|-------------|
| `mosquitto-config-init` | one-shot | — | Seeds the Docker-managed live Mosquitto config volume from the committed baseline on first creation |
| `aeolus-mosquitto` | bridge | `1883` | Eclipse Mosquitto MQTT broker |
| `aeolus-mosquitto-reloader` | shares Mosquitto's PID namespace | — | Sidecar that watches the shared Mosquitto config volume and sends `SIGHUP` to the broker when the password file or config changes |
| `aeolus-backend` | **host** | `3001` | Express API + automation engine + WebSocket |
| `aeolus-frontend` | bridge | `3000` → `8080` | React dashboard (nginx-unprivileged) |

> The backend uses `network_mode: host` so it can do UDP-broadcast discovery (Kasa) and reach LAN devices (Hue bridge) directly. That means the backend binds port `3001` straight onto the host rather than through Docker port mapping.

> Keep the [showcase](../demo/README.md) on a disposable host with its own storage and broker. Demo seeding can change storage settings and displace existing history. Normal startup leaves the `seed` service off.

---

## 1. Authentication & First-Run Setup

On a fresh installation, open `http://localhost:3000` on the host or use the site's configured dashboard URL. [Create the first administrator](how-to/first-run-setup.md) with a non-empty username and a unique password of at least eight characters. If you expect an existing site and see setup, stop and check the database mount before creating an account.

In **Security → Users & Groups**, set up groups with the appropriate `read`, `interact` or `write` access to each tab. Dashboard layout changes require an admin. Consider adding a second trusted administrator who can [reset an individual password](how-to/reset-admin-password.md). Every admin has access to the whole installation.

### Dashboard sessions

The browser holds a 15-minute access token in memory and a refresh credential in an HttpOnly cookie. Refresh sessions default to seven days. An administrator can choose 1, 7 or 30 days per account and set an inactivity limit.

Aeolus generates a signing secret and stores it encrypted in SQLite. Retain the database and secrets volume across upgrades. An explicit `JWT_SECRET` takes precedence. Changing the signing secret invalidates existing access tokens, but valid refresh sessions can still obtain new ones. See [token handling](security/tokens-and-api.md#jwt-signing-secret) and [offline credential rotation](reference/operations.md#key-rotation-pruning-and-credential-rotation) before attempting to end sessions.

---

## 2. MQTT Broker Security

### Standard Compose installation

Sign in as an administrator and open **Security → MQTT** to choose the broker mode. Dashboard accounts and MQTT credentials are independent.

| Mode | When to use it |
|---|---|
| **Open** | Anonymous connections on an isolated or fully trusted broker network. This is the initial default. |
| **Shared Password** | All external devices can share a credential. Rotating it requires updating all of them. |
| **Per-Device** | Each device needs a separately revocable login. Save each generated password when it is shown. |

The standard stack manages the broker files. The backend writes the configuration from its saved mode on each startup, defaulting to Open when no mode has been saved. For authenticated modes it regenerates the password file and configures its own login. The reload sidecar signals Mosquitto when files change. Manual edits in `mosquitto_config` can be lost on restart. The tracked `mosquitto/mosquitto.conf` supplies the initial configuration when the runtime file is missing or empty.

Wait for [broker verification](security/mqtt.md#change-verification) to succeed. On an isolated setup, check that a device with the intended credentials reconnects, that an anonymous client gets the expected result and that the policy survives a planned restart. If verification fails, check the backend, broker and reloader logs before admitting clients.

**An unhealthy broker container can mean the anonymous probe was rejected.** The Compose health check uses no credentials. In either authenticated mode, confirm the backend's MQTT connection and the client checks above. Leave authentication enabled while diagnosing the probe.

### Separately managed broker

For a broker managed outside Aeolus, use a custom runtime without the bundled broker, reload sidecar or managed volume mounts. Manage its accounts, configuration, reloads and backups at the broker. Omit the backend's managed broker file settings (`MQTT_CONFIG_FILE` and `MQTT_PASSWORD_FILE`) and configure `MQTT_BROKER_URL` for that broker. In this configuration the dashboard cannot provision it. Changing only the URL in the standard stack leaves the bundled broker and file management active.

---

## 3. HTTPS via Reverse Proxy

Use one origin for the dashboard, API and WebSocket. The examples below assume a proxy on the same host and a browser that trusts the site's certificate. Replace `aeolus.local` with your hostname.

### Configure the frontend build

The default dashboard connects to `http://<host>:3001` and `ws://<host>:3001/ws`. HTTPS requires secure URLs. [The frontend build context](../frontend/.dockerignore) excludes local environment files. Save the following build arguments in `docker-compose.override.yml` beside `docker-compose.yml`. Merge them into any existing override.

```yaml
services:
  frontend:
    build:
      args:
        VITE_API_URL: https://aeolus.local
        VITE_WS_URL: wss://aeolus.local/ws
```

Keep the API URL free of any `/api` suffix. The socket URL includes `/ws`. Changing `API_PORT` moves the backend listener only. With a proxy, update its upstream port. For direct access on a custom port, put that port in both public build URLs. If you change `FRONTEND_PORT`, update the proxy's frontend upstream too.

### Configure the backend

For one proxy running directly on the same host, set these values in the project `.env`.

```env
BIND_ADDRESS=127.0.0.1
TRUST_PROXY_HOPS=1
TRUSTED_PROXY_ADDRESSES=loopback
AUTH_COOKIE_SECURE=auto
```

Aeolus uses the original scheme and client address for secure cookies and rate limits when the hop count and proxy address are trusted. Keep `TRUST_PROXY_HOPS=0` for direct access. For a separate proxy host or container, use a reachable backend address, restrict access to the proxy and trust only its actual address or range.

The API's own origin and a dashboard with the same scheme and host at `FRONTEND_PORT` are allowed automatically. For additional browser origins, see [CORS and rate limits](security/tokens-and-api.md#cors-and-rate-limits). These settings are separate from [outbound LAN access](reference/automations.md#local-http-for-automation-projects) and [machine access to Project APIs](reference/project-apis.md).

### Apply and verify

Include the [Compose override](https://docs.docker.com/compose/how-tos/multiple-compose-files/merge/) on every rebuild and update. If you use explicit `-f` options, list all the files in order. Check the effective frontend URLs before rebuilding. The first command prints the URL settings. Check both values before running the second command.

```bash
docker compose -f docker-compose.yml -f docker-compose.override.yml config | grep -E 'VITE_(API|WS)_URL:'
docker compose -f docker-compose.yml -f docker-compose.override.yml up -d --build
```

Configure one of the proxies below. Open the HTTPS dashboard, sign in and reload. Check that API requests use HTTPS and that `wss://aeolus.local/ws` connects and delivers a live update. If the browser still calls `http://` or `ws://`, check the effective build arguments and rebuild the frontend. Restarting a container alone cannot change its bundled URLs.

### Caddy example

```caddyfile
https://aeolus.local {
  tls internal

  handle /api/* {
    reverse_proxy 127.0.0.1:3001
  }

  handle /ws {
    reverse_proxy 127.0.0.1:3001
  }

  handle {
    reverse_proxy 127.0.0.1:3000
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
        proxy_pass http://127.0.0.1:3001;
        proxy_set_header Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /ws {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location / {
        proxy_pass http://127.0.0.1:3000;
    }
}
```

Keep the original HTTP Host header and forward both the API and the WebSocket. Restrict remote access to trusted users, for example through a VPN. The dashboard proxy does not protect the separate MQTT listener.

---

## 4. Firewall Rules

Review the host's interfaces and upstream network rules **before startup**. The default listeners do not enforce a trusted subnet. Keep an existing administration path available while changing firewall rules.

| Connection | Intended reachability |
|---|---|
| HTTPS proxy (443) | Approved dashboard users and Project API consumers on the site network or VPN |
| Backend (3001, host network) | Loopback for the same-host proxy above, or the intended clients for direct access |
| Frontend (3000, Docker published port) | Proxy host or intended dashboard clients |
| Broker (1883, Docker published port) | Trusted MQTT clients and the backend |

Docker can forward traffic to published container ports before UFW applies its input rules. See [Docker and UFW](https://docs.docker.com/engine/network/packet-filtering-firewalls/#docker-and-ufw). Use network isolation or Docker-aware firewall rules for the published ports. Check the effective host and router configuration, including IPv6 where enabled. Confirm access from an intended client and verify that unintended networks cannot reach the services.

---

## 5. Backup & Restore

Protect two volumes. The `backend_data` volume holds SQLite application state, including users, automations, history and Data Store content. The `aeolus_secrets` volume holds the keyring and access journal. A database snapshot alone cannot restore the installation. Keep the current journal when restoring an older database so Aeolus can reapply later revocations. Preserve any separate broker state and deployment-specific secrets as well.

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

The keyring encrypts stored credentials. A database bound to a keyring requires matching keys to start. Make a passphrase-protected keyring export after first start and whenever the keys rotate. Keep it off the host and separate from database backups. **A keyring export omits the access journal.** Keep a separate protected backup of the full secrets volume.

```bash
umask 077
save="keyring-$(date -u +%Y%m%dT%H%M%SZ).json"
docker compose run --rm --no-deps backend node dist/cli/aeolus-secrets.js backup --out "/app/secrets/$save" &&
  docker compose cp "backend:/app/secrets/$save" "./$save"
```

The command prompts for a passphrase. Use `aeolus-secrets verify --db <backup.db>` with the matching keyring to check a database backup offline. For a lost keyring, follow [the recovery procedure](reference/operations.md#a-lost-keyring) before restarting the backend.

Backups made **before** the upgrade that encrypted stored credentials still contain plaintext secrets. Protect or expire those backups and treat credentials as exposed if one leaks. Review [Secrets at rest](reference/operations.md#secrets-at-rest) for the adoption procedure before restoring an older database to an installation whose keyring is already in use.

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
   and event subscription approvals. Review clients and issue new keys and
   grants where needed. Rebind withdrawn subscriptions in **Events → Bindings**
   before approving delivery again. Rolling back both volumes together can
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

An HTTP 200 confirms the API responded. Check the JSON field `mqtt` separately. It can be `"disconnected"` even when the API is healthy. The response also includes device and rule counts, uptime and execution gate statistics. Use the authenticated `/api/metrics/summary` endpoint for `system.memoryUsageMb`.

### Prometheus metrics

The backend exposes `/metrics` in Prometheus text-exposition format (MQTT throughput, device counts, automation execution, HTTP stats, WebSocket connections, system resources).

The endpoint returns `503` until you set `METRICS_TOKEN` to a random value in the project `.env` and recreate the backend. It uses its own bearer token. Set the same value in the monitoring client's environment before running this check.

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
# Check API availability every 5 minutes. Monitor MQTT separately.
*/5 * * * * curl -sf http://localhost:3001/api/health > /dev/null || echo "Aeolus backend is DOWN" | mail -s "Aeolus Alert" you@example.com
```

Or run [Uptime Kuma](https://github.com/louislam/uptime-kuma) on the same Pi for a dashboard with notifications.

---

## 7. Environment Variables

`docker-compose.yml` explicitly allowlists the supported backend settings from the project `.env` file. This keeps normal configuration predictable without passing every ambient shell variable into the container. `AEOLUS_PUBLIC_DEMO` is intentionally excluded; only the dedicated public-demo overlays can enable that mode.

| Variable | Default | Production value | Description |
|----------|---------|------------------|-------------|
| `NODE_ENV` | `production` in Compose | `production` | Suppresses stack traces in error responses; source development may override to `development` |
| `PORT` | `3001` | `3001` | Backend API port (set via `API_PORT` in Compose) |
| `MQTT_BROKER_URL` | `mqtt://localhost:1883` | match `MQTT_PORT` on the host | The standard backend manages its broker credentials |
| `MQTT_TOPICS` | `#` | `#` | MQTT subscription filter |
| `DB_PATH` | `./data/aeolus.db` | `/app/data/aeolus.db` | Database path (the Docker volume path) |
| `LOG_LEVEL` | `info` in Compose | `info` | Log verbosity (`debug`, `info`, `warn`, `error`); source development may override to `debug` |
| `RATE_LIMIT_RPM` | `1000` | `1000` | Max API requests per minute per IP |
| `CORS_ORIGINS` | _(empty)_ | empty for the single-origin example | Extra dashboard origins, comma-separated. The API origin and the same scheme and host on `FRONTEND_PORT` are allowed by default. |
| `TRUST_PROXY_HOPS` | `0` | `1` behind one Caddy/nginx proxy | Number of trusted reverse-proxy hops; keep 0 for direct/LAN access |
| `TRUSTED_PROXY_ADDRESSES` | `loopback` | the proxy's address or range | Where a trusted hop must come from: addresses, CIDR ranges, `loopback`, `linklocal`, `uniquelocal`. Other peers' forwarded headers are ignored |
| `BIND_ADDRESS` | unset (every interface) | `127.0.0.1` behind a same-host proxy | Interface the backend listens on |
| `AUTH_COOKIE_SECURE` | `auto` | `auto` behind a correctly trusted HTTPS proxy | Refresh-cookie Secure policy |
| `STATE_HISTORY_MAX` | `100` | `100` | Max state-history records kept per device |
| `HISTORY_RECORD_INTERVAL` | `5000` | `5000` | Minimum ms between recorded state-history points (throttle) |
| `JWT_SECRET` | _(auto-generated)_ | leave unset unless managing your own signing key | Overrides the encrypted signing key stored in SQLite |
| `MQTT_PASSWORD_FILE` | `/mosquitto/config/password_file` in Compose | set by the standard stack | Live broker password file |
| `AEOLUS_PROJECT_DIR` | _(process.cwd())_ | deployment-specific | Project/config root used to locate Mosquitto files in a custom runtime |
| `METRICS_TOKEN` | _(empty)_ | _(your token)_ | Bearer token for `/metrics`; the endpoint answers `503` until it is set |
| `FRONTEND_PORT` | `3000` | `3000` | Frontend container host port |
| `VITE_API_URL` | `http://<host>:3001` | site URL | Build-time frontend API URL, required for HTTPS deployments |
| `VITE_WS_URL` | `ws://<host>:3001/ws` | site WebSocket URL | Build-time frontend WebSocket URL, required for HTTPS deployments |
| `MQTT_PORT` | `1883` | `1883` | MQTT broker host port |

For settings exposed by Compose, edit the project `.env` and recreate affected containers after changes. Supply the `VITE_` values as [frontend build arguments](#configure-the-frontend-build) and rebuild. Setting `MQTT_PORT` changes the published broker port. If you move it to 1884, for example, set `MQTT_BROKER_URL=mqtt://localhost:1884` too.

---

## 8. Updates

Aeolus does **not** self-update from the web UI (that feature, and the Docker socket mount it required, were removed for security — see Section 9). Updates are applied externally.

### Manual update (via SSH)

Verify the backup, note the current revision and confirm any [custom build settings](#configure-the-frontend-build) are active before upgrading. This example assumes a checkout on `main` and Compose defaults. If you use explicit override files, include them as usual.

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

Keep network restrictions and host controls in place alongside the application safeguards.

- **Host access.** The standard stack does not mount the Docker socket. The Mosquitto reloader uses a shared PID namespace and watches the broker configuration directory. Shutdown, reboot and software updates remain host operations.
- **System controls.** In addition to diagnostics and version checks, admins can change [automation networking](reference/automations.md#local-http-for-automation-projects) and execution history retention. Shortening retention can immediately prune execution logs. Command evidence is kept separately.
- **No git or Docker CLI in the production image** — the build commit is baked into `dist/build-info.json` at build time, so no runtime git is needed.
- **Backend runs as a non-root user** — the container starts as root only long enough for the entrypoint to repair volume ownership, then uses `setpriv` to run Node as the unprivileged `aeolus` user. The application process never runs as root.
- **Authentication always on** — bcrypt (cost 12) password hashing, short-lived JWTs, httpOnly refresh cookies, and login rate-limiting (5 attempts/min per IP).
- **Automation Logic.** [Project-local imports](reference/automations.md#script-rules) are bundled at save time. Logic runs in a V8 isolate with a 32 MB memory limit and a 5-second CPU timeout. A separate 30-second completion budget covers the exported function and outstanding device commands. A timed-out run does not cancel a command already sent. Check the device before retrying.
- **Network reachability.** The site controls which networks can reach Aeolus. Review the [firewall guidance](#4-firewall-rules) and [HTTPS configuration](#3-https-via-reverse-proxy) before allowing access.

> **Native build dependencies are confined to the builder stage.** Debian Bookworm builds the native addons with `python3`, `make` and `g++`. The image copies Node and the compiled modules into Ubuntu 24.04 LTS, upgrades the base packages and requests `util-linux` for `setpriv` and `libstdc++6` for the C++ runtime. The `aeolus` account retains UID and GID 999. The image removes Ubuntu’s default account so numeric user 1000 remains available for hosted deployments.
>
> A separate Debian stage generates the public CA bundle and hashed certificates. Pull fresh base images and rebuild without the layer cache to refresh OS packages and certificates. The runtime omits the system OpenSSL command and `update-ca-certificates`. Node retains its own TLS implementation and the system trust store.

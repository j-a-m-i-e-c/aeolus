# Project APIs security and release hardening

Status: **H0a, H1, F5 and H2 (H2a–H2c) implemented; H3 (H3a and H3b) and H4 implemented and on `main`; H5 validation complete; H6 validated on a Raspberry Pi 5 and closed. The H0–H6 programme is complete.** Baseline `ad5155e`
(Project APIs Phases 0–5).

The findings below describe that baseline. For current procedures, see [Secrets at rest](../reference/operations.md#secrets-at-rest), [Backups and upgrades](../reference/operations.md#backups-and-upgrades) and [Machine access after a restore](../reference/operations.md#machine-access-after-a-restore).

| Commit | Phase | Finding |
|---|---|---|
| `141c209` | H0a: credentials out of logs and error responses | F4 (raised to High), F10, F12 |
| `cc06e76` | H1: connection-time destination enforcement | F3, F13 |
| `601bc7b` | Proxy trust by address, optional bind address | F5 |

The goal is to take Project APIs and the Aeolus Remote connector from implementation-complete
to a defensible developer preview. Out of scope: portability, federation, new API methods and
unrelated platform features.

Severity combines impact with realistic exploitability for the supported deployment: one
backend, one SQLite database, on a LAN or VPN, with an admin and possibly non-admin dashboard
users.

## H0 findings

| ID | Severity | Finding | Who can exploit it | Phase |
|---|---|---|---|---|
| F1 | **High** | Usable secrets are stored in the database. A copy of `aeolus.db` or a backup reveals the JWT signing secret, connector password fields and the backend's MQTT password | Anyone who obtains the database file or a backup | H2 |
| F2 | **High** | Restoring an older database restores machine access revoked since, and rolls back the audit trail | An operator restoring a backup, or someone who can replace the database file | H3 |
| F3 | **High** on multi-user installs, Medium otherwise | Authored HTTP checks DNS, then `fetch()` resolves again on connect. A rebinding DNS answer reaches loopback, LAN or metadata addresses, and the response body goes back to the author. Non-admin tab writers can use `http.*` | Any user who can write an automation, plus a DNS name they control | H1 |
| F4 | **High** (raised at review; fixed in H0a) | A malformed JSON body is logged verbatim. Express's parse error carries `body`, the error handler logs `err` at error level, and the line lands in stdout and in the admin-visible log buffer. That includes passwords sent to `/api/auth/login`, connector keys and `/try` keys (reproduced) | Anyone who can read logs (admins via `/api/system/logs`, operators via `docker logs`). Needs a malformed request, which a buggy or hostile client can send | H1b |
| F5 | **Medium**, depends on configuration | Proxy trust is set by hop count while the backend listens on every interface (host networking in the default Compose). With `TRUST_PROXY_HOPS≥1`, a client reaching port 3001 directly can forge `X-Forwarded-For` (bypassing the per-IP login limiter) and `X-Forwarded-Proto` (HTTPS detection and the secure cookie) | Any LAN host, when a reverse proxy is configured | Fixed (`601bc7b`); re-verified in H4 |
| F6 | **Medium** | The Remote connector can verify only public-CA certificates. A LAN peer with a private CA or a self-signed certificate cannot use HTTPS, which pushes operators towards plain HTTP | Passive LAN observers, once plain HTTP is chosen | Fixed in H4 |
| F7 | **Medium** | Backup documentation: Option A copies only `aeolus.db`; restoring does not say to remove stale `-wal`/`-shm` files; nothing says which secrets a backup holds | Operators following the guide | H2/H3 |
| F8 | Low | `POST /api/project-apis/:id/try` URL-encodes path parameters, but `.` and `..` survive encoding, so the loopback request can leave `/api/exposed/...` | Admin only, using credentials they supply; no escalation | Fixed in H4 |
| F9 | Low | `/metrics` is unauthenticated unless `METRICS_TOKEN` is set, and the token comparison is not constant-time | LAN hosts (operational metrics only) | Fixed in H4 |
| F10 | Low | A failed authored HTTP request logs the full URL, so an author's query-string token reaches the logs | Log readers | H1b |
| F11 | Low | `GET /api/connectors` and its status route are open to every signed-in user, exposing non-secret config: Remote base URL and endpoint, Hue bridge IP | Non-admin users | H2 |
| F12 | Low | On failure, the daily E2E workflow prints backend logs to the CI log without the credential scan | Readers of the CI logs (combined with F4) | H1b |
| F13 | Info | `isPublicIpv4` omits 192.88.99.0/24 (the deprecated 6to4 relay). Node's opt-in `NODE_USE_ENV_PROXY` would route `fetch` through an environment proxy | — | H1 |
| F14 | Decided: keep | Scoped (non-admin) automations are refused the `webhook` action but may call `http.get`/`http.post`, which reach the same public internet | — | H1 (decision) |

### Existing controls (verified in code)

- **Authentication:**
  - Keys are `aeo_<keyId>_<secret>` with a 256-bit secret, stored as SHA-256.
  - The comparison is constant-time, and an unknown key id still costs one comparison.
  - Revocation, expiry and client status are read on every request.
  - Keys are accepted only in `Authorization` on `/api/exposed`, which is mounted before dashboard authentication and is terminal.
- **Publication and grants:**
  - Requests are served from immutable snapshots.
  - Grants are per route, with a route fingerprint, and are checked before the API's health is revealed.
  - Unpublishing, or demoting the admin who published, revokes grants permanently.
  - Changes are written to an append-only audit table.
- **Limits:**
  - In-memory per-key and per-client rate windows (bounded maps).
  - Two concurrent requests per client, four isolates server-wide, 32 MB per isolate.
  - A 5 s deadline, a 64 KiB response limit, disposal on disconnect, and release of the slot on every path (Phase 3 tests).
- **Authored HTTP:**
  - Public addresses only, with every answer checked at preflight.
  - No redirects, size caps both ways, a timeout clamped to 1–25 s.
  - The webhook action is refused for scoped automations.
- **Remote connector:**
  - Its own transport; the policy runs in the connection's `lookup` hook, with every answer checked.
  - No redirects, TLS verification always on, per-request dual-stack attempts, separate deadlines, size caps.
  - Refusals fail closed; secrets are masked with the hardened mask semantics.
- **Proxy:** `trust proxy` stays off unless `TRUST_PROXY_HOPS` is set, and `requireHttps` uses `req.secure`.
- **Artifacts:** E2E masking, the artifact scan and the disposable stack (fixes A and B).

### Test gaps

- No test resolves DNS twice with different answers, for authored HTTP or the connector.
- No test of log redaction: secrets in malformed bodies, error objects or URLs.
- No test of a restored database. There is no detection mechanism to test yet.
- No test of a direct-to-backend client forging forwarded headers while a proxy hop is trusted.
- No test of `/try` with `.`/`..` parameters.
- No test that the connector's LAN policy is unreachable from authored code. True today, but untested.

### Compatibility concerns for the fixes

- **H1:** authored HTTP moves off `fetch`. `PublicHttpRequestOptions.fetchImpl` is only used by tests and is dropped. Two behaviours change on the wire:
  - Response decompression must be reimplemented, under the size cap.
  - Header filtering becomes explicit.
- **H2:** an encryption key outside the database is new operational state, and existing installations need migration. That is why its design needs approval first.
- **H3:** a new external state file alongside the H2 key, and a new "machine access suspended" state.
- **H4:** a bind-address setting and proxy trust by address could change how existing reverse-proxy deployments behave, so both need explicit defaults.

## H1 design: connection-time enforcement for authored HTTP

**Threat (F3).** `validatePublicHttpUrl` resolves the name and checks every answer, then `fetch()` resolves again when it connects. A rebinding name with a short TTL can return a public address to the check and a private one to the connection. Because `http.get` returns the body to the author, this is a read SSRF, available to any user who can write an automation:
- loopback (the unauthenticated `/metrics` and `/api/health`, other local services);
- LAN devices and router UIs;
- `169.254.169.254` on a cloud host.

**Selected design: one guarded transport, two policies.**
1. Move the connection code out of `src/connectors/aeolus-remote/transport.ts` into a shared `src/security/guarded-request.ts`.
   - It uses `node:http`/`node:https` with a `lookup` hook. `net.connect` dials exactly the addresses the hook returns, so the check and the connection use the same answers. There is no second resolution.
   - It takes an explicit, required **address policy** argument.
2. Two policies, each a constant in its own module:
   - `PUBLIC_ONLY` (authored HTTP, webhooks): the existing `isPublicIpAddress`, plus 192.88.99.0/24. Every answer must pass, and IP literals are checked before connecting.
   - `CONFIGURED_PEER` (Aeolus Remote, unchanged): private allowed, loopback only as a literal.

   The sandbox uses `requestPublicHttp` by default. The host can now grant a project's Logic access to approved private IPv4 ranges under [ADR-0020](../adr/0020-authored-http-egress-boundary.md). The peer policy remains inaccessible to authored code.
3. **Defence in depth.** On the socket's `connect` event, check `socket.remoteAddress` against the same policy and destroy the socket if it fails. This catches any future code path that skips `lookup`. The `lookup` hook stays the primary control: it refuses before connecting. A test will establish whether the post-connect check runs before Node writes the first request byte; until it does, the check is not counted as preventing that byte.
4. **TLS:** Node's default verification; `servername` is the URL host name. There is no option to disable it.
5. **No redirects:** `node:http` never follows them; a 3xx is returned to the author as a status, and `Location` is never followed.
6. **Per request, nothing process-wide:**
   - `autoSelectFamily: true` with a 2.5 s attempt per address;
   - a connection deadline of min(5 s, request timeout), covering DNS, the attempts and TLS;
   - the existing request timeout (default 10 s, clamped to 1–25 s);
   - `agent: false`, so there is no pooled socket and environment proxies are ignored.
7. **Size limits:**
   - The request body cap stays at 256 KiB.
   - The response cap (1 MiB) applies to `Content-Length`, to the received bytes and to the decoded bytes.
   - Responses are requested with `Accept-Encoding: identity`. If a server compresses anyway, gzip, deflate or br is decoded as a stream under the same cap, so a compression bomb cannot exceed it.
8. **Headers:**
   - Author headers are passed through, except `Host`, `Connection`, `Content-Length`, `Transfer-Encoding`, `Upgrade`, `Proxy-*` and `Accept-Encoding`, which the transport owns.
   - The response is returned as a `Headers` object, so `PublicHttpResponse` keeps its shape.
9. **Cancellation:** a timeout or abort destroys the socket and reports `Outbound request timed out after N ms`, the same message authors see today.
10. **Errors stay `OutboundHttpPolicyError`**, with the same messages for policy refusals. A refusal found at connection time reads: "Outbound hostname resolves to a private, local, link-local, or reserved address".

**Rejected alternatives**
- *An undici `Agent` with `connect.lookup` as the `fetch` dispatcher:* the clean option, but Node does not export its bundled undici, so it needs the `undici` package. That is a new runtime dependency.
- *Resolve once and connect to the IP with a `Host` header:* loses Node's Happy Eyeballs across answers, and every caller must set the TLS `servername` correctly. The `lookup` hook gives the same pinning with less code.
- *Re-validating after `fetch` connects:* `fetch` does not expose the socket before it sends the request.
- *A process-wide `net.setDefaultAutoSelectFamilyAttemptTimeout` or `dns.setDefaultResultOrder`:* forbidden by the requirements; it would also change MQTT and connectors.

**Code changes**

| Change | Files |
|---|---|
| New guarded request core | `src/security/guarded-request.ts` |
| `requestPublicHttp` rebuilt on the core; `validatePublicHttpUrl` kept for preflight error messages; `fetchImpl` removed; 192.88.99.0/24 added | `src/security/outbound-http.ts` |
| Remote transport uses the core with its own policy (behaviour unchanged, its tests kept) | `src/connectors/aeolus-remote/transport.ts` |

There are no database changes. The sandbox and webhook callers are unchanged.

**Tests** (controlled local servers; a resolver and policy injected only by tests):
- **Rebinding:**
  - A resolver that answers public at preflight and loopback at connection: refused before any byte reaches the loopback server.
  - Mixed public and private answers: refused.
  - A private IP literal: refused without DNS.
- **Defence in depth:** a `lookup` that lies (claims public, dials loopback) is caught by the post-connect check.
- **Dual-stack:**
  - A first answer that never connects plus a working second one: connects within the attempt budget.
  - Every answer failing: a bounded failure.
  - The process default is unchanged.
- **Redirects:** 301/302/307 returned, never followed, and the target server receives nothing.
- **TLS:** self-signed and wrong host name refused, with no option to skip verification.
- **Deadlines:** a slow header, a slow body, and a server that never answers; the socket is destroyed and the error message is unchanged.
- **Limits:** declared, streamed and decompressed response caps; the request body cap; header filtering.
- **Isolation:** a static test keeps policy selection out of authored code and generic webhooks public-only. Tests cover private destinations refused by default, explicit project grants and the Remote connector's separate peer policy.
- **Existing tests:** the existing `outbound-http` and sandbox HTTP tests are kept and adapted. The remote transport tests are kept unchanged.

**Decision needed (F14).** Should scoped (non-admin) automations keep `http.get`/`http.post`? Today they may call them while the `webhook` action is refused for them. Options:
- (a) Keep them, since after H1 they reach only public addresses.
- (b) Refuse authored HTTP for scoped automations, like webhooks. That breaks any non-admin project that calls an external API.

Recommendation: (a) for this programme, with the inconsistency documented.

## H1b: secrets in logs (proposed as a small phase straight after H1)

F4, F10 and F12. Planned changes:
- Pino `redact` paths: `err.body`, `req.headers.authorization`, `*.password`, `*.apiKey`, `*.key`.
- A JSON-parse error handler that logs only the type, length and path, never the body.
- Authored URLs logged as origin and path, without the query string.
- The CI log step piped through the credential scanner.
- Regression tests that send a malformed body containing a fake key and password and assert that the logs and the log buffer do not contain it.

## Phases and checkpoints

| Phase | Content | Checkpoint |
|---|---|---|
| H0 + H1 design | This document | **Now** |
| H1 | Guarded transport, authored HTTP on it | Review after implementation |
| H1b | Log redaction (F4, F10, F12) | Folded into the H1 review |
| H2 design | Key management, migration, backup and restore for all stored secrets (F1, F7, F11) | **Approval before implementation** |
| H2 | Implementation | Review |
| H3 design | Restore detection and machine-access recovery (F2, F7) | **Approval before implementation** |
| H3 | Implementation, with the copied-database regression scenario | Review |
| H4 | HTTPS, proxy and transport matrix; bind address and proxy trust by address (F5); peer CA (F6); `/try` (F8, and the HTTPS-only test route); metrics auth (F9) | Decision points on the peer CA and the HTTPS test route |
| H5 | Extended adverse-condition runs on disposable stacks | Done: see "H5 validation" |
| H6 | Raspberry Pi validation package (scripts and instructions; results unverified until run) | Done: verified on a Raspberry Pi 5, see "H6 Raspberry Pi validation" |

## Checkpoint review: H0a, H1 and F5

**H0a (F4, F10, F12).**
- A body the parser refuses is logged as category, method, path and request id, and answered with a fixed message carrying the same request id.
- Errors are logged from an allowlist of fields; secret-named fields are censored; URLs and webhook targets are logged without query strings.
- A last pass masks API keys, JWTs and bearer tokens before stdout and the log buffer.
- `log-safety.integration.test.ts` runs the real middleware and logger in a child process with random sentinels, and scans its real stdout and stderr, the log buffer and every response. It fails against the previous code.
- CI prints backend logs only after the credential scan.
- *Residual:* a free-form secret (a password) placed by a caller in a field that is not secret-named, and then logged by new code, would not be caught by the shape-based last pass. Bodies are never logged, which is the control.

**H1 (F3, F13).**
- One shared transport, `guarded-request.ts`, with a required policy: authored HTTP and webhooks use `PUBLIC_ONLY_POLICY`, and the Remote connector uses `CONFIGURED_PEER_POLICY`.
- The name is resolved once, in the connection's `lookup` hook; every answer is checked and only checked answers are dialled; literals are checked first; the connected address is checked again.
- The old code was shown to return a loopback server's response through the gap.
- Tests use real local servers and controlled DNS, and count connections to prove refused destinations are never connected to. A static test keeps the LAN policy out of authored code.
- The contract is preserved: status, statusText, `Headers`, text body, size limits and the timeout message.
- *Changes to note:*
  - Responses are requested uncompressed, and a compressed one is decoded under the 1 MiB cap.
  - Transport headers (`Host` and similar) are owned by Aeolus.
  - A connection-phase timeout reads `… while connecting`.
  - Non-timeout transport errors are fixed messages, no longer the transport's own text.
- *Residual:* the post-connect check runs after the TCP handshake. For plain HTTP, Node may already have queued the request bytes, so that check is defence in depth, not the guarantee. The guarantee is the `lookup` check before connecting. A test with a deliberately lying `lookup` shows the post-connect check refuses and nothing is served.

**F5.**
- A hop is trusted only if it is within `TRUST_PROXY_HOPS` and its socket address is in `TRUSTED_PROXY_ADDRESSES` (default `loopback`). An unreadable list stops startup. Ignored forwarded headers are logged once per peer.
- `BIND_ADDRESS` lets a proxied backend listen on `127.0.0.1` only.
- The tests run real Express, the exposed router and a login-style limiter over real sockets from a trusted (127.0.0.1) and a direct (127.0.0.2) source address. They cover:
  - forwarded address and scheme through the proxy;
  - forged `X-Forwarded-For` and `X-Forwarded-Proto` from the direct client;
  - HTTPS enforcement both ways;
  - login rate-limit attribution, including rotating forged addresses;
  - no proxy configured.
- *Compatibility:* a deployment with `TRUST_PROXY_HOPS=1` whose proxy is **not** on the same host, or runs in another container, now ignores that proxy's headers until `TRUSTED_PROXY_ADDRESSES` names it. The symptoms are all users sharing the proxy's login-limit bucket, the refresh cookie not marked Secure, and HTTPS-only Project APIs answering 403. The backend logs a warning naming the peer. The hosted demo is unaffected: it uses `loopback,uniquelocal` for its tunnel on the private bridge network.

**Gates at `601bc7b`:** backend 4,090 tests, 90.8% branches; frontend 1,344 tests, 90.76%; type checks, lint, radar and E2E safety all green.

## H2 design (revision 2): secrets at rest

Status: the direction is approved (AES-256-GCM, record binding, a versioned envelope, an external keyring). This revision answers the eight review points and is **approved for staged implementation**. H2a is accepted, H2b is implemented (see "H2b as built"), H2c is implemented and awaiting review (see "H2c as built", which lists where it departs from points 3, 5, 6 and 7).

**Objective:** a copy of `aeolus.db`, its WAL, or a normal database backup yields no usable application credential and no signing authority.

### What is protected

| Secret | Stored now | Needed as | H2 |
|---|---|---|---|
| Connector `password` fields: Hue `apiKey`, Aeolus Remote `apiKey`, any future one (Kasa has none) | `connectors.config` JSON, plaintext | plaintext | encrypt |
| JWT signing secret, when `JWT_SECRET` is unset (the default) | `system_settings.jwt_secret` | plaintext (HMAC) | encrypt |
| Backend MQTT password | `system_settings.mqtt_backend_password` | plaintext, to connect | encrypt |
| Shared MQTT password | `system_settings.mqtt_shared_password` | plaintext, shown to admins | encrypt |
| User passwords (bcrypt); refresh tokens and API keys (SHA-256); MQTT device credentials (PBKDF2 in the database and in the broker `password_file`) | — | verification only | unchanged |

### 1. Keyring: provisioning, permissions, recovery, independent backups

- **Location:** `AEOLUS_KEYRING_FILE`, default `<AEOLUS_SECRETS_DIR>/keyring.json`. `AEOLUS_SECRETS_DIR` is `/app/secrets` in containers, on a **separate named volume** `aeolus_secrets`, never inside `backend_data`. A Docker secret works through the same variable. Key material is never accepted directly in an environment variable.
- **Format:**

  ```text
  { version: 1, installationId, keys: [{ id, key (base64, 256-bit), status: "active" | "pending" | "retired", createdAt, activatedAt, retiredAt }] }
  ```

  Exactly one key is `active`. A `pending` key may decrypt but is never used to encrypt.
- **Permissions:**
  - The directory is created 0700 and the file 0600, owned by the backend user.
  - On POSIX hosts startup **refuses** a keyring that is group- or world-readable, or not owned by the process user (as OpenSSH does for private keys), naming the problem.
  - On Windows (development only) the check logs a warning instead.
- **Every write** is atomic: write a temporary file in the same directory, fsync it, rename it over the old one, fsync the directory, keeping `keyring.prev.json`.
- **Independent backup:**
  - `aeolus-secrets backup --out <file>` writes the keyring encrypted under a passphrase (scrypt N=2^17, r=8, p=1 → AES-256-GCM), for offline storage: a password manager, a USB key, a separate machine.
  - `aeolus-secrets restore --in <file>` refuses to overwrite an existing keyring.
  - `aeolus-secrets verify --db <path> [--keyring <path>]` opens a database **read-only** and confirms every envelope decrypts. Nothing is printed except counts and key ids. It is the recommended check for every backup set.
  - A keyring backup is needed once at setup and after every rotation; the CLI and the dashboard warn until one is recorded since the last rotation.

### 2. Fresh installation vs existing installation whose keyring is missing

The database records the binding in `system_settings.secrets_binding` = `{ installationId, keyIds, fingerprint }`, where `fingerprint` is HMAC-SHA256 of a fixed label under each key, not the key.

| Database | Keyring | Meaning | Action |
|---|---|---|---|
| no binding, no envelopes | absent | fresh install, or pre-H2 install | create the keyring (exclusive create, never overwrite), bind, migrate |
| no binding, no envelopes | present | pre-H2 database (for example restored) with an existing keyring | bind to that keyring, migrate |
| binding present | present, matching ids and fingerprints | normal | start |
| binding present | **absent** | an existing installation lost its keyring | **refuse to start**; never generate a replacement |
| binding present | present but a needed key id is missing or the fingerprint differs | wrong or older keyring | **refuse to start**, listing the missing key ids |
| envelopes present, binding absent | any | inconsistent (tampered or partial) | **refuse to start** |

The keyring is created with an exclusive create (`O_EXCL`), so a race or a bug can never replace an existing file.

### 3. Key retention and retirement

- **Rotation** marks the old key `retired` (with `retiredAt`) and never deletes it.
- **Retention:** `AEOLUS_KEY_RETENTION_DAYS`, default **400**. Pruning is an explicit command, `aeolus-secrets prune`. It refuses to remove a key that is:
  - younger than the retention period since retirement (unless `--force`);
  - used by any envelope in the live database.
- **The documented rule:** a database backup can be restored if a keyring backup contains its key ids. Keep keyring backups at least as long as database backups, and never prune keys younger than your oldest database backup you intend to restore. The default of 400 days covers a 14-day nightly rotation, monthly archives and a yearly backup, with margin.

### 4. Staged migration that cannot lose a working credential

Encrypted values finally sit in place (the connector JSON field or the setting value) as `aeolus-enc:v1:<keyId>:<nonce>:<ciphertext+tag>`, with AAD `connector:<instanceId>:<fieldId>` or `setting:<key>` under an HKDF-SHA256 subkey per purpose. Migration reaches that state in stages. A stage marker (`system_settings.secrets_migration`) makes each stage resumable.

| Stage | Action | If interrupted |
|---|---|---|
| 0. Preflight | Keyring ready and bound (point 2). An online `.backup` checkpoint of the database to `<data>/checkpoints/pre-secrets-<time>.db`. It contains plaintext; see point 6. | Nothing changed |
| 1. Shadow | In one transaction, write an envelope for every secret into a side table, `secret_migration(context, envelope)`. Plaintext is untouched and still used. | The transaction is atomic; plaintext still works; rerun |
| 2. Verify | Decrypt every envelope and compare it with its plaintext (constant-time); any mismatch stops the migration and keeps plaintext | Nothing switched; rerun |
| 3. Switch | In **one** transaction, replace each plaintext value with its envelope, delete the side rows and set the marker to `encrypted-v1`. Reads use envelopes from then on. | Atomic: either all plaintext (stage 2 state) or all envelopes |
| 4. Clean | `wal_checkpoint(TRUNCATE)`, `VACUUM`; delete the stage-0 checkpoint after `verify` passes; log a reminder about older backups | Repeatable; already secure in content terms |

The same stored values are kept through every stage:
- the JWT secret, so dashboard sessions survive;
- the MQTT passwords, so the broker `password_file` hashes stay valid and devices keep connecting;
- the Hue and Remote keys, so the connectors keep working.

Kasa has no secrets and is untouched. A stored literal `********` (from the pre-Phase-5 bug) is not migrated as a value: that connector is marked "credential required".

**Testing order:**
1. Synthetic databases first: Hue, Kasa and two Remote instances; MQTT open, shared-password and per-device modes; with and without `JWT_SECRET`. Each stage is interrupted by fault injection.
2. Then the approved real copy (see "Real database copy" below).

### 5. Externally supplied `JWT_SECRET`

- Behaviour is unchanged: when `JWT_SECRET` is set, it signs and verifies, and the database value is ignored.
- Migration still encrypts any `jwt_secret` row present, so a later removal of `JWT_SECRET` keeps the same sessions.
- `JWT_SECRET` is already outside the database; the docs recommend supplying it as a file (Docker secret) rather than in `.env`.
- Rotating the keyring never changes the JWT secret unless `--regenerate-derived` is used.

### 6. Plaintext that can remain after migration

After stage 4, the live database contains no plaintext secret in its pages or WAL as SQLite sees them. That is **not** secure erasure. The bytes can remain in:
- freed filesystem blocks, the filesystem journal and SSD or SD-card wear-levelled blocks (`VACUUM` rewrites the file but does not overwrite the device);
- the old WAL's disk blocks after truncation;
- SQLite temporary files and the OS page cache or swap;
- the stage-0 checkpoint until it is deleted (deletion is not erasure either);
- **every pre-H2 backup and any copy of them.**

Stage 3 also sets `PRAGMA secure_delete=ON` for its transaction, which reduces what remains in the database file itself, nothing more.

The documented response is **credential rotation**. After upgrading, `aeolus-secrets rotate-credentials` regenerates the MQTT backend and shared passwords (rewriting the broker file) and, if chosen, the JWT secret (everyone signs in again). It prints what must be rotated elsewhere: rotate each Aeolus Remote key on its publishing installation; re-pair Hue. Old backups should be treated as containing those credentials until they expire.

### 7. Rollback and recovery procedures

- **Failed migration:**
  - Before stage 3, `aeolus-secrets migrate --abort` drops the side table; plaintext was never touched.
  - After stage 3, the database is consistent and encrypted.
  - Running an older Aeolus release needs `aeolus-secrets downgrade --confirm`, which decrypts back to plaintext under an explicit warning, or restoring the stage-0 checkpoint while it exists.
  - The startup error names both options.
- **Interrupted key rotation** (`aeolus-secrets rotate`), staged the same way:

  | Stage | Action | If interrupted |
  |---|---|---|
  | R1 | Add the new key to the keyring as `pending` (atomic replace) | The old key is still active; the pending key is unused |
  | R2 | Re-encrypt every envelope under the new key in one database transaction | Atomic: all old-key or all new-key envelopes; both keys are in the keyring, so either state starts |
  | R3 | Mark the new key `active` and the old `retired` (atomic replace) | On restart, envelopes under a pending key mean R2 finished, so R3 is completed automatically |

  A key is never removed in the same operation that stops using it.
- **Lost keyring** (point 2 refuses to start): `aeolus-secrets recover --discard-undecryptable`.
  - It creates a new keyring and binding, generates a new JWT secret, and regenerates the MQTT passwords, rewriting the broker file.
  - It marks connectors with lost secrets disabled and "credential required".
  - It writes an audit entry. It never invents or reuses a credential.

### 8. Limits of a keyring on the same host

The keyring is outside the database and its backup, not outside the machine. H2 protects against:
- a stolen database file, WAL or database backup;
- a database copied off for support;
- a backup service that captures `backend_data` only.

It does **not** protect against:
- root or the backend user on the host, a container escape, or a process-memory dump;
- a stolen SD card or disk holding both volumes;
- a full-disk image or VM snapshot;
- a backup tool configured to capture all Docker volumes.

Operators wanting more can keep the keyring on a separate device and mount it at start (documented), or use a Docker secret from an external store. A TPM or HSM is out of scope.

### Real database copy (approved, after synthetic tests pass)

- **Made with** SQLite's online backup: `.backup` through `better-sqlite3`'s `db.backup()` on a **read-only** connection to the live file. The live database, its volume and the stack are not stopped, migrated or changed.
- **Destination:** `%LOCALAPPDATA%\aeolus-h2-verify\` (outside the repository and OneDrive), restricted with `icacls` to the current user only.
- **Running it:** migration and `verify` run through the CLI only. No backend, MQTT client, connector or outbound network is started against the copy.
- **Output:** counts, key ids and pass or fail, never values.
- **Cleanup:** when done, the directory is deleted and the deletion recorded here. No existing backup is touched.

### Phases

| Phase | Scope |
|---|---|
| H2a | Keyring, envelope crypto, binding table and CLI `init`/`verify`/`backup`/`restore` (accepted) |
| H2b | Staged migration and the read and write paths (implemented; awaiting review) |
| H2c | Rotation, prune, recover and `rotate-credentials`; docs (implemented; awaiting review; downgrade dropped) |

Each phase is gated separately.

### H2b as built

Status: **implemented, awaiting review.** Code: `src/secrets/` (`secret-store.ts`, `locations.ts`, `migration.ts`, `startup.ts`, `bootstrap.ts`), `src/connectors/bundled.ts`, the CLI's `migrate`, `adopt` and stricter `verify`. Operator documentation: [Secrets at rest](../reference/operations.md#secrets-at-rest).

**Read and write paths.** One codec (`secret-store.ts`) is installed at startup after the migration. Every read and write of a secret location goes through it: `ConnectorStore` seals each schema `password` field on save and opens it on load; the JWT secret, the backend MQTT password and the shared MQTT password use `readSecretSetting`/`writeSecretSetting`. Without a codec, every secret read and write throws. A plaintext value in a secret location throws, naming the location. Records in memory hold plaintext, so the `********` contract (`connector-config.ts`) is unchanged.

**First boot and restore (point 2, refined).** The keyring records `boundAt` once a database has committed its binding. Writes go keyring (exclusive, unbound) → binding commit → `boundAt` (atomic replace), so a crash between any two resumes. A database without a binding meeting a keyring with `boundAt` is refused, with `aeolus-secrets adopt --db <path>` as the explicit step; only an unbound keyring is bound silently. If both the binding and the keyring are lost, the database is indistinguishable from a pre-H2 one; it holds only plaintext, so creating a keyring loses nothing.

**Migration algorithm (point 4, as built).**

| Stage | Action | A crash here leaves |
|---|---|---|
| 0 | `VACUUM INTO <secrets dir>/pre-secrets-<time>.db` (0600) | all plaintext; no marker |
| 1 | one transaction: side table `secret_migration` gets an envelope per plaintext location; marker `shadow` | all plaintext; the restart rebuilds the side table |
| 2 | every staged envelope decrypts to its plaintext (constant time), and the side table covers exactly the plaintext locations | all plaintext |
| 3 | `secure_delete=ON`; one transaction: plaintext re-read and compared with what was verified, each value replaced by its envelope, literal placeholders cleared to `""`, side table dropped, marker `encrypted` | all plaintext (rolled back) or all envelopes |
| 4 | no plaintext left; every value decrypts to the checkpoint's value; checkpoint deleted; `VACUUM`; `cleanedAt`; `wal_checkpoint(TRUNCATE)` (a busy WAL leaves `cleanedAt` unset to retry) | all envelopes; the restart re-verifies against the checkpoint if it still exists and finishes |

With the marker `encrypted`, every envelope must decrypt and plaintext is refused unless the operator runs `aeolus-secrets migrate --db <path> --reencrypt-plaintext`.

**Departures from revision 2, each deliberate:**
- The stage-0 checkpoint is in the secrets directory, not `<data>/checkpoints`: database backups copy the data directory, and the secrets directory already holds the keys that open everything.
- The side table is created and dropped by the migration, not by a numbered schema migration: a schema migration would make the migration runner write a plaintext `aeolus.db.pre-migration.*.bak` beside the database on every upgrade, and the table never outlives the switch.
- Stage 4 compares with the checkpoint, so a run resumed after a crash also proves no value changed.
- The keyring must be writable by the backend (the binding record now, rotation in H2c). The earlier "for example a Docker secret" note was removed.

**Tests.**
- `bootstrap.test.ts` covers the six first-boot cases: new, legacy upgrade, normal restart, restored database without a binding (refused, then `adopt`), missing, corrupt or mismatched keyring, and both keyring/binding crash points.
- `migration.test.ts` uses synthetic databases at schema 1, 13, 19 and current. They cover every MQTT mode, with and without a database JWT secret, Hue, Kasa, two Remote instances (one key with non-ASCII characters) and the placeholder bug. Tests interrupt at all ten boundaries, tamper with the side table, change a secret between verify and switch, and use a checkpoint that no longer matches. They also cover plaintext after encryption, a modified envelope, envelopes swapped between Remote instances, a different keyring and a malformed marker. A byte scan proves no plaintext remains in the database or WAL files.
- `secrets-migration-crash.integration.test.ts` kills a child process with SIGKILL at eight boundaries, including both keyring/binding points, then checks the state and the restart.
- `migration.runtime.test.ts` checks the services after migration. JWTs signed before the upgrade verify. An external `JWT_SECRET` stays authoritative. In shared and per-device modes, the MQTT password-file hashes verify the original passwords. Hue and Remote keys load, Kasa is byte-identical, and the mask contract holds. Restarts cause no churn. Connector edits, shared-password rotation, backend credential regeneration and JWT generation all write envelopes, with no plaintext in the files. A missing or foreign keyring fails closed.
- The CLI tests cover `migrate`, `adopt`, `--reencrypt-plaintext` and `verify` reporting plaintext, and check that no output contains a value. The E2E remote spec checks, inside B's container, that the stored secrets are envelopes and that no API key appears in B's database files.

**Real database copy (2026-11-27).**
- An online `db.backup()` was taken on a read-only connection inside the running `aeolus-backend` container, to the container's `/tmp`. It was copied to `%LOCALAPPDATA%\aeolus-h2-verify\` (restricted to the current user with `icacls`), and the container copy was deleted. The live `/app/data` listing (sizes and times) was identical before and after. No backend, MQTT client, connector or network was started against a copy.
- The copy is schema 18 with MQTT open, no connectors, and two plaintext secrets: `jwt_secret` and `mqtt_backend_password`.
- CLI `migrate` on a writable clone, with the read-only reference kept beside it: `migrated`, 2 settings. `verify` gave OK, 2 decrypted, 0 plaintext. Reference comparison: 2 of 2 decrypt equal to the reference, all 26 tables' non-secret content unchanged, `integrity_check` ok, 0 foreign-key violations, 0 occurrences of either value in the migrated files (2 in the reference), no checkpoint left. A second `migrate` reported `already-encrypted` and left the file hash unchanged.
- A second clone went through the startup order: schema migrations 18 → 22, which wrote a plaintext `.pre-migration` checkpoint that the secrets migration then listed, then `startSecrets`: create keyring, migrated, 2 of 2 equal, restart `ready/already-encrypted`, 0 plaintext in the database files.
- With a different keyring, `verify` failed (different installation, 2 cannot decrypt). With the keyring missing, `migrate` refused and created none.
- Cleanup: the directory (21 files) was deleted the same day, and the container's `/tmp` was checked empty. No existing backup was touched.

**Plaintext that remains (point 6).**
- Every database backup, snapshot or image made before the upgrade.
- On the everyday installation, the two schema checkpoints already in its data volume (`aeolus.db.pre-migration.2026-08-24…bak`, `…2026-09-10…bak`). The upgrade from schema 18 adds a third. The first start lists them and deletes none.
- `hue-credentials.json.migrated` where the legacy Hue import ran.
- The deleted stage-0 checkpoint, and old pages in freed filesystem blocks, journal, flash wear-levelling, page cache and swap. `VACUUM` and WAL truncation rewrite the files; they do not erase the device.
- The backend MQTT password in old copies stops working at the next start, which regenerates it (existing behaviour). The JWT secret in old copies stays valid until it is rotated. That rotation is H2c's `rotate-credentials`.

**Operational changes.**
- The first start after the upgrade encrypts in place and logs counts.
- Back up the keyring (H2a) before relying on database backups.
- Restoring a pre-encryption backup over a bound installation needs `adopt`.
- Running an older release against an encrypted database is unsupported (H2c dropped the `downgrade` command).
- The demo golden must be recreated after deploying H2b.
- Bundled connectors are listed in `src/connectors/bundled.ts`.

### H2c as built

Status: **implemented, awaiting review.** Code: `src/secrets/key-rotation.ts` (rotation, startup resume, pruning), `credential-rotation.ts`, `recovery.ts`, `offline.ts`, `startup.ts`, and the CLI's `rotate`, `prune`, `rotate-credentials` and `recover`. Operator documentation: [Key rotation, pruning and credential rotation](../reference/operations.md#key-rotation-pruning-and-credential-rotation) and [A lost keyring](../reference/operations.md#a-lost-keyring).

**Offline only.** Every H2c command opens the database with SQLite's exclusive lock (`locking_mode=EXCLUSIVE`, no busy wait) and keeps it to the end. While the backend has the database open, the command refuses at once with "in use", and nothing else can open the database while it runs. So no secret is written by the backend during an incomplete rotation. The one exception is startup after a crash before R2: the old key is still active, the backend writes under it, and the resumed rotation re-encrypts those values too.

**Rotation (point 7, refined).**

| Stage | Action | A crash here leaves |
|---|---|---|
| R1 | the new key is added `pending` (atomic replace) | pending key unused, no marker: startup logs a warning and runs on the old key; `rotate` resumes at R2 |
| R2 | one transaction: re-encrypt every secret under the pending key; check each decrypts under that key alone to its previous value (constant time); write the binding including the pending key; write the marker `secrets_rotation` naming both keys | rolled back (as R1), or committed (as below) |
| R3 | pending → `active`, active → `retired` (atomic replace) | marker + pending key: startup re-verifies every secret under the pending key and checks the binding holds it, then runs R3 |
| R4 | delete the marker | marker naming the active key: startup deletes it |

Any other combination fails closed with the locations named: several pending keys, a marker naming another key, secrets under a pending key without a marker, a secret not under the pending key or failing to decrypt, or a binding without the pending key. An older keyring restored after a rotation lacks the new key and is refused by the existing binding check. `--regenerate-derived` was dropped: key rotation never changes a credential value (point 5 holds without it).

There is no step between R3 and a binding update: the binding is updated inside R2, before the keyring can name the new key active.

**Encrypted values outside the recognised locations.** The secret inventory covers `SECRET_SETTINGS` and each registered connector type's schema password fields. `findUnrecognisedEnvelopes` (`locations.ts`) finds every other string containing `aeolus-enc:`: a non-password connector field, a nested value, every field of an unregistered type, an unparseable connector configuration, and any other setting. Rotation refuses while one exists. Pruning keeps every key such a value names, and refuses when one names no readable key id. Credential rotation and startup are unaffected; recovery already clears or refuses them.

**Pruning (point 3, refined).** `prune` only reports. `--confirm-unrecoverable-backups` removes the keys, after an explicit statement that database backups needing them become unrecoverable. A key is removable when it is retired, used by no stored secret (read from the envelope key ids, not inferred), and past `AEOLUS_KEY_RETENTION_DAYS` unless `--force`. Order: one transaction re-checks usage and writes the binding without the keys, then the keyring, then `keyring.prev.json` is overwritten without them (overwriting is not erasure). Pruning refuses during an incomplete rotation.

**Credential rotation.** `rotate-credentials --jwt | --mqtt-backend | --mqtt-shared`, each chosen separately, in one transaction:
- `--jwt`: a new database JWT secret, sealed at `setting:jwt_secret`, and every refresh token deleted, so access tokens stop verifying and no session can mint new ones. Refused while `JWT_SECRET` is set, because that secret signs instead.
- `--mqtt-backend`: a new password and its `$7$` hash on the backend's credential row.
- `--mqtt-shared`: a new shared password, `shared_password` mode only.

It writes the database only. The backend stays the single writer of the broker password file: its next start rebuilds the file from these values, and the reload sidecar applies it (existing `MqttProvisioningService.initialize`). Until then the broker accepts the old MQTT passwords, so the command reports **pending activation** and never claims revocation: each rotated credential is `pending-backend-start`, or `not-enforced` for the backend password in open mode. Refresh tokens are the one thing revoked at once. No generated value is returned, printed or logged. Departure from point 6: the command does not rewrite the broker file itself, which would make two writers of one file.

**Lost keyring (point 7, refined).** `recover --discard-undecryptable`:
- refuses when the keyring is not lost (it holds the bound keys), when `keyring.prev.json` still holds them (restore that instead), when an unreadable keyring file is in place, or when another bound keyring is present;
- writes a new keyring exclusively, unbound;
- in one transaction: new JWT secret (refresh tokens deleted), new backend password and hash, new shared password if one existed, every connector holding an encrypted value disabled with that value cleared (its schema password fields, and any other field holding an envelope), the rotation marker removed, the binding, and the audit record;
- before commit, checks that every remaining secret opens under the new keyring and that no envelope is left anywhere in a connector or another setting; otherwise it rolls back and removes the keyring it created;
- then sets `boundAt`.

The audit record (`system_settings.secrets_recovery`, version 2, outcome `destroyed-and-replaced`) keeps three lists apart: `destroyed` (every discarded location), `replaced` (the settings given new random values) and `recovered`, which is always empty. It also counts what is unaffected because it is stored as hashes (users, per-device MQTT credentials, Project API keys), and records whether `JWT_SECRET` is set. That secret is outside the keyring, so recovery cannot change it, and access tokens it signed stay valid until they expire.

A crash after the keyring write leaves an unbound keyring that startup refuses (different installation) and `recover` reuses. A crash after the commit is finished by the next startup. Per-device MQTT credentials are hashes and are kept. There is no general audit table; the setting is the record.

Departure: there is no "credential required" connector state. The dashboard and `GET /api/connectors` list enabled connectors only, and a Remote connector with an empty key cannot be constructed, so leaving it enabled would stop the backend at startup. Disabled is the safe state. `recover` lists each disabled connector, and the operator adds it again. A visible "credential required" state would need a connector-manager and dashboard change, outside H2c.

**Tests.**
- `key-rotation.test.ts` injects a fault at every rotation point (R1, partway through R2, before the R2 commit, after R2, both points inside the R3 keyring replace, after R3, after R4) and checks startup and `rotate` from each state. It also covers repeated faults while startup finishes, a secret written during an incomplete rotation, refusal while another connection holds the database, six fail-closed states, and pruning (dry run, retention, `--force`, in-use keys, every crash point, refusal during rotation).
- `credential-rotation.test.ts`: an access token signed before `--jwt` fails verification and sessions are deleted; the backend hash verifies the new password and not the old; activation is reported as pending (or not enforced in open mode); shared mode only; `JWT_SECRET` refusal; separation from key rotation; startup after rotation. For the lost keyring it covers startup refusing a missing or corrupt keyring without creating one, every `recover` refusal, the full recovery (old token refused, destroyed / replaced / recovered lists), envelopes in non-password connector fields, refusal with no change when an unidentifiable envelope would remain, and the three crash points.
- `secrets-rotation-crash.integration.test.ts` kills a child process with SIGKILL at the rotation, pruning and recovery points and restarts from disk in a fresh process, including repeated kills of startup while it finishes R3 and a real second process holding the database. It runs on Linux in CI. It was also run in a `node:24.20.0` Linux container.
- The CLI tests check that no output of the four commands contains a key or any old or new credential value, and that recovery and removal need their explicit flags.

**Not done.** `downgrade` was dropped by decision: there is no command that decrypts to plaintext. No migration from historical development databases was added.

**Defects found during H2c and fixed before merge.** The first H2c checkpoints were squashed before review, so they are not in the history. Their defects are recorded here, with the regression test that now covers each:

| Defect in the first checkpoints | Effect | Fix and regression test |
|---|---|---|
| `rotate-credentials` sealed values under the setting name as purpose and context, not `setting-secret` / `setting:<key>` | the next startup could not decrypt `mqtt_backend_password` and refused to start | values go through `settingContext`; `credential-rotation.test.ts` ("the backend starts on the rotated values") |
| `rotate-credentials` printed the new MQTT password | a credential in terminal output and shell history | the command prints no value; the CLI tests scan every output for every old and new value |
| startup promoted any pending key, without checking an envelope | a crash after R1 promoted an unused key; tampered or partial states were accepted | promotion needs the marker, every secret verified under the pending key, and the binding; six fail-closed cases in `key-rotation.test.ts` |
| rotation never updated the binding | the binding never recorded the new key's fingerprint, so different key material under the new id passed the binding check (decryption failed later instead); pruning the original key would have stopped every startup | the binding is written inside R2; pruning rewrites it first; "after pruning, startup accepts the remaining keyring and still refuses substituted or incompatible ones" |
| `prune` took the oldest key as "the binding key" and parsed envelopes with a regex that never matched `aeolus-enc:v1:` | the in-use check never fired; the oldest key could never be pruned | key usage read from the envelopes' key ids; "never removes a retired key a stored secret still uses, even when forced" |
| `rotate` ran against a live database | the running backend could write under the old key during re-encryption | exclusive SQLite lock; refusal tested in process and across processes |
| The Mosquitto reload sidecar signalled on every inotify event (existing since ADR-0018, not H2c) | after a restart in an authenticated mode, the broker kept the previous backend password and refused the new one | quiet-period debounce; see ADR-0018. Verified on the base stack, three rotate-and-restart rounds |

## H3 design (revision 2): crash-consistent revocation journal

Status: **approved for staged implementation (H3a, then H3b) after H2c.** It depends on H2: the keyring's `installationId` and an HKDF subkey for the journal MAC.

### The failure to model (from the review)

The proposed design was:
1. Both counters at N.
2. A revocation commits in SQLite (N+1).
3. Power fails before the external counter is written.
4. The database is restored to a backup at N.
5. The external file also says N.

Startup would then see "equal" and serve the revoked key. **That design is withdrawn.**

### Protocol: write-ahead journal on the secrets volume

`access-journal.jsonl` in `AEOLUS_SECRETS_DIR` is append-only. Each record is one JSON line:

```text
{ seq, kind: "intent" | "commit" | "abort", op, targets, at, prev, mac }
```

- `prev` is the previous record's hash, forming a chain.
- `mac` is HMAC-SHA256 under the H2 subkey `aeolus/access-journal/v1`.
- Records contain only public ids, never a secret.

The database holds `machine_access_state(installation_id, epoch, suspended, suspended_reason)` (a numbered migration).

Every change that **reduces** machine access runs this sequence under one in-process mutex. One backend and one database is the supported topology.

1. **Intent:** append the intent record `seq = epoch + 1`, then `fsync` the file. If the file was created, also `fsync` the directory.
2. **Commit:** one SQLite transaction applies the change and sets `epoch = seq`. WAL with `synchronous=FULL` (verified as the effective setting) makes it durable at commit.
3. **Mark:** append `commit(seq)`, then `fsync`.
4. **Respond.**

- **If step 2 fails:** append `abort(seq)`, fsync, and report the error.
- **If step 1 cannot be made durable** (the volume is full, read-only or missing): the operation is refused, **and machine access is suspended** (503, below) until the journal is writable. A credential the admin is trying to revoke must never keep working because the journal could not record it.

**Changes that only add access are not journaled:** a key issued, a client enabled, a grant given or a publish. Rolling them back only removes access. Replay never re-adds anything.

### Journaled operations and their replay

Replay applies an intent to the database idempotently. It is safe on any database state, including one where the targets no longer exist, which is a no-op.

| Operation | Intent targets | Replay |
|---|---|---|
| Revoke a key | credentialId, keyId | `revoked_at = coalesce(revoked_at, at)` |
| Rotate a key (the old key's overlap) | credentialId, newExpiry | `expires_at = min(expires_at, newExpiry)`. If the paired new key was lost (an interrupted rotation), the old one still ends; the admin re-issues. |
| Revoke a grant (direct, or by a republish with a changed contract) | grantId, clientId, apiId, routeId | revoke that grant |
| Disable a client | clientId | `status = disabled` |
| Unpublish | apiId | unpublish; revoke every grant to apiId |
| Delete an automation with an API | apiId, automationId | as unpublish, and mark the API retired |
| Demote or delete the publishing admin | userId | the existing withdrawal: unpublish that user's APIs and revoke their grants |
| Recovery (below) | recoveryId, epoch range | revoke every credential and grant created before the recovery |

### Startup decision

E is the database epoch. J is the highest intent seq in the journal; its status is commit, abort or none.

| State | Meaning | Action | Result |
|---|---|---|---|
| E = J, J committed or aborted | normal | — | normal |
| E = J, J unmarked | crash after the commit, before the mark | append `commit(J)` | normal |
| E = J − 1, J aborted | the operation failed | — | normal |
| E = J − 1, J unmarked | crash before or during the commit, **or** a restore to exactly the state before the last operation (identical states) | replay J in one transaction, `epoch = J`, append `commit(J)` | normal (safe replay: the withdrawal the admin asked for is applied) |
| E < J and any intent in (E, J] is committed, or E < J − 1 | **the database is older than revocations that were committed** | replay every intent in (E, J] in one transaction; set `suspended` | **fail-closed suspension** |
| E > J | the journal is older than the database (the secrets volume was restored or replaced) | — | **suspension** |
| journal missing or unreadable, E > 0 | external state lost | — | **suspension** |
| journal missing, E = 0, binding new (first H3 start) | upgrade to H3 | create the journal at seq 0 | normal (restores of backups taken before H3 are not detectable; documented) |
| a broken chain or MAC failure before the last line | tampering or corruption | — | **suspension** |
| only the last line torn (short or unparseable) | crash during an append | discard that line, then decide as above | per row above |
| `installationId` differs from the keyring and database | a database from another installation, or a clone | — | **suspension** |
| keyring missing | H2 | refuse to start (H2) | — |

**The review's scenario:**
- Under this protocol, step 3's power failure happens after the intent N+1 is durable.
- After the database restore to N, startup sees E = N and J = N+1, unmarked, and replays N+1.
- The credential is revoked again before any request is served. The old access never becomes valid.

**If the backup is older than N:** the intents between it and N are committed, so the restore is **detected**. Every later withdrawal is replayed **and** machine access is suspended pending recovery.

**Why replay is complete for withdrawals:** every reduction since any epoch is in the journal, in order. Replaying (E, J] on a database at E reproduces every revocation made after that database was saved. Additions made after the backup are absent from it, so the result never grants more than the live system last did.

### Crash-state matrix (one operation)

| Interruption | Durable state afterwards | Next start |
|---|---|---|
| Before step 1 completes (a torn last line) | journal ends at J−1 (the torn line is discarded); database at J−1 | normal; the operation did not happen and the admin saw no success |
| After step 1, before or during step 2 | intent J durable, unmarked; database at J−1 (the transaction rolled back) | safe replay applies J |
| After step 2, before step 3 | intent J; database at J | mark committed; normal |
| After step 3, before the response | complete | normal (the admin may retry; revoking again is a no-op) |
| Step 2 fails, `abort(J)` durable | aborted | normal; the operation did not happen |
| Step 2 fails, crash before `abort(J)` is durable | intent J unmarked; database at J−1 | safe replay **applies** J. A revocation the admin saw fail may still take effect, never the reverse. |
| Step 1 refused (journal unwritable) | no intent; database unchanged | suspended until the journal is writable |
| Crash during replay | the replay transaction rolls back; the journal is unchanged | replay again (idempotent) |
| Crash during recovery (below) | recovery intent durable, unmarked or uncommitted | the recovery replays to completion; a second attempt finds nothing left; the same `recoveryId` is never applied twice with different effects |

### Restores of SQLite and WAL files

| Restored | Effect | Outcome |
|---|---|---|
| An older `aeolus.db` and its `-wal` (a consistent older state) | E smaller | detected (suspension) or safe replay (one step) |
| `aeolus.db` without its `-wal` | an older consistent state | same |
| An older `aeolus.db` with the current `-wal` left behind | SQLite ignores a WAL whose salt does not match | same as the older database |
| A database from another installation | `installationId` mismatch | suspension |
| A database from before H3 | no epoch table; the migration creates E = 0 while the journal has J > 0 | E < J with committed intents: suspension |

### Suspension (as decided)

- A missing or invalid key is still 401, and an unknown or ungranted route still 404.
- A route that is otherwise authorised gets a **fixed 503** (`Retry-After`, "Machine access is suspended pending administrator review"). **No published handler runs.**
- No response mentions the epoch, the journal or recovery.
- The dashboard shows a persistent recovery-required warning to admins, and the Endpoints view shows the recovery page.
- **The Aeolus Remote connector** classifies 503 as `remote-unavailable`: the reading stays as last-known but is **stale**, never fresh. An integration test will drive a real suspended exposed router with a real connector and check `stale: true` and `staleReason: "remote-unavailable"`.

### Recovery: restored credentials are invalidated, not reinstated

Clearing a flag never restores access. Recovery is one journaled operation (intent, then commit), shown to the admin with counts of what it will invalidate.

1. Revoke **every** machine credential and **every** grant present in the restored database. This includes those not revoked after the backup, because the database's history can no longer be trusted.
2. Record audit entries: `access.restore-detected` (with no epoch values exposed outside the admin audit), then `access.recovery` with counts.
3. Clear `suspended`.

Clients and published APIs are kept so the admin need not rebuild them, but every client has **no working key and no grant**. The admin must issue new keys and grant routes explicitly, and update each remote installation with its new key.

The recovery page lists what was revoked after the backup (from the journal) so the admin understands what happened. Nothing is preselected for re-issue.

### Dashboard sessions and authority (also exposed by a restore)

A restore also brings back:
- refresh tokens revoked after the backup (logout, sessions ended by an admin);
- users deleted or demoted after it;
- **old passwords** changed after it, which matters if the change was made because a password leaked;
- MQTT device credentials removed after it (the broker `password_file` is regenerated from the database).

Proposed as **H3b**, with the same journal:
- **Journal these too:** user disabled, deleted or demoted; password changed (the intent carries the new bcrypt hash, a one-way hash, not the password); sessions revoked; MQTT credential removed.
- **Replay them on any start.**
- **On a detected restore, also:** revoke every refresh token (everyone signs in again), rotate the JWT signing secret through H2 when it is not externally supplied, and rewrite the broker `password_file` after replay.

Your call: H3b inside H3, or as a following phase. I recommend inside, because the same restore that resurrects a key resurrects a leaked password.

### Filesystem ordering

- **Appends:** `open(O_APPEND)`, write the whole line, `fsync(fd)`. A new file also gets `fsync` on its directory.
- **Lines are self-delimiting and MACed**, so a torn tail is detectable and discarded. Only the last line may be torn; anything else is corruption.
- **Journal segments rotate at 1 MiB.** A new segment starts with a `base` record carrying the previous chain hash, created by write-temp, fsync, rename and directory fsync.
- **Retention:** segments are kept for `AEOLUS_KEY_RETENTION_DAYS` (shared with H2), so any restorable backup can be replayed. A database older than the oldest segment is treated as detected and suspended.
- **Windows:** directory fsync is not available (development only; documented). Linux is the supported target.

### What cannot be protected

- A rollback of the **whole machine**, or of both volumes together: an SD-card or disk image, a VM snapshot, or restoring the database and the secrets volume from the same backup set. The journal goes back with the database, and no on-host mechanism can tell.
- Detecting that needs a witness off the host that cannot be rolled back (another installation, a remote service, a TPM monotonic counter), which is out of scope.
- An attacker with write access to the secrets volume **and** the keyring can forge the journal. (H2's same-host limits apply.)
- Two clones running at once with copies of the same state.
- These are documented, with the operational advice: back up the secrets volume separately from the database, and never restore both from the same snapshot unless you intend a full rollback. In that case, run recovery manually: `aeolus-secrets access-recovery --force` performs the same invalidation.

### Tests (to be written with the implementation)

- The required scenario against real copied databases (SQLite backup API), plus the review's power-failure scenario using a fault-injection hook between steps.
- Every row of the startup table and the crash-state matrix, each operation type in the replay table, and journal faults (torn tail, broken chain, MAC failure, missing file, wrong installation).
- Duplicate and interrupted recovery; normal restarts in a loop; a migration run.
- The suspended 503 contract (401 and 404 unchanged, no handler executed), and the Remote connector staying stale.

### H3a decisions (design review, 2026-12-01)

The review of revision 2 against the H2 implementation raised twelve integration points. The decisions below refine revision 2; where they differ, they take precedence.

**The rule H3a must keep:** an operation that reduces machine access has a durable intent outside the database before its database change commits. If the journal cannot be trusted, machine access fails closed.

1. **Journal signing keys: key-aware segments.**
   - Each segment's first record names the H2 root key whose derived key MACs the segment.
   - The MAC key comes from one narrow, domain-separated helper (`aeolus/access-journal/v1`). No caller chooses derivation inputs.
   - The chain is verified across segments signed by different keys.
   - After H2 rotates the active key, the next append starts a new segment under the new key. Earlier segments stay verifiable with the retired key.
   - H2 `prune` treats every key named by a retained segment as in use, even with `--force`. It refuses when the journal's key usage cannot be read.
2. **Lost keyring: H2 `recover` and H3 `access-recovery` stay separate.**
   - H2 `recover` never creates a journal. If the previous journal can no longer be authenticated, machine access stays suspended, and `recover` says that `access-recovery` is required. Project API keys stay in the database as hashes but do not work, and nothing reports them as usable.
   - `access-recovery` revokes every machine credential and grant, establishes a new trusted journal and clears the suspension only after verifying it. It is crash-safe and idempotent: the credentials are revoked in the database before any journal file changes, so no crash can leave them usable.
   - When the journal is corrupt or its keys are gone, a separate administrator-authorised path (`--discard-untrusted-journal`) archives it and starts a new one.
3. **Publisher demotion and deletion: the operation `publisher-withdrawn`.**
   - Demotion and deletion use the same protocol. The intent records the publisher, every API withdrawn with the snapshot it served, and every grant revoked, before the transaction commits.
   - The migration 022 triggers stay as defence in depth. A direct database change outside the journaled application paths cannot be protected by an external journal; the trigger keeps such a change consistent but does not make it rollback-resistant.
   - H3a protects Project API authority only. Restored dashboard sessions, passwords and admin roles are H3b; until then they are not protected against rollback.
4. **Dashboard: in H3a.** A persistent warning for admins while machine access is suspended, and a recovery page in the Endpoints area. The page explains the cause without journal internals, counts what recovery will invalidate, needs explicit confirmation, and says afterwards that keys and grants must be issued again. The offline CLI works without the dashboard.
5. **Republishing.** A publish that revokes grants because a route contract changed is journaled, with the exact grant ids.
6. **Plan and apply.** The intent carries the exact ids, expiry values and timestamps the transaction uses, and the live path applies the reduction with the same function replay uses. Replay is idempotent. Plan, intent and transaction run synchronously in the single backend process under one coordinator that refuses re-entry and refuses to start inside an open transaction, so nothing can change the planned state in between.
7. **Initialisation needs evidence outside the database.** The keyring records the genesis record's hash once H3 is initialised. A journal is created automatically only when the keyring has no such record, no journal exists, the database epoch is 0 and the database holds no live machine authority. Otherwise:
   - a recorded genesis with a missing or different journal is suspended;
   - live credentials or grants with no journal are suspended until an admin either trusts the current state explicitly (`access-init --trust-current-state`) or revokes it (`access-recovery`).
8. **Installation identity.** H2's binding and keyring identity are used; no separate installation id is stored.
9. **SQLite durability.** WAL and `synchronous=FULL` are set and verified on every connection that commits journaled changes. If they cannot be established, the backend refuses to start.
10. **Startup order.** H2 finishes first: keyring, binding, rotation resume, migration. Journal verification and replay follow, and no Project API request is served until H3 has decided whether machine access is safe.
11. **Backups.** The journal is independent of database backups and is not in `aeolus-secrets backup`. Restoring a keyring alone does not establish a trusted history.
12. **Demo.** `create-golden` refuses a state with any journaled access reduction, and a demo reset that would restore revoked authority is detected rather than silent.

**Testing commitments:** the full startup table and crash matrix; torn writes, broken MACs and missing segments; key rotation and pruning; copied-database rollback; and the original scenario against a real database copy: revoke a working key, restore the older database, restart, and prove the key cannot regain access. Destructive tests run only against disposable installations, never the hosted demo or real hardware.

### H3a as built

**Code.** `src/access/journal.ts` (file format), `src/access/reductions.ts` (what each operation does), `src/access/service.ts` (protocol, startup decision, recovery), migration 023 (`machine_access_state`: `epoch`, `suspended`, `suspended_reason`, `suspended_detail`, `recovery_id`).

**Journal.** `AEOLUS_SECRETS_DIR/access-journal/segment-NNNNNN.jsonl`. Records are `base`, `intent`, `commit` and `abort`, each with `prev` (SHA-256 of the previous line, across segments) and `mac` (HMAC-SHA256 under `accessJournalMacKey(root)`, HKDF label `aeolus/access-journal/v1`). Every segment's `base` names its H2 key id and the H2 installation id. Segment 1 is the genesis, with `startEpoch` and `recoveryId`, and the keyring records its hash (`accessJournal.genesis`). A new segment starts at 1 MiB or when the active H2 key differs from the segment's. It is created complete: temporary file, fsync, `link` (never replacing), directory fsync. Only a torn final line of the last segment is discarded. Records hold ids and times only.

**Operations.** `key.revoke`, `key.expire` (rotation with overlap), `client.disable`, `grants.revoke` (one grant, or the grants a republish ends, by exact id), `api.unpublish`, `api.delete` (with the automation), `publisher.withdrawn` (demotion or deletion through `user-service`), `access.recovery`, `api.slug.retire` (renaming an API that is published or holds grants) and `automation.disable` (disabling an automation that serves a published API; enabling is not journaled, so a replay may leave an automation disabled that was enabled again later, as with `client.disable`). Each live path builds its plan first, then: intent (fsync) → one transaction (`applyReduction` with the same targets, `epoch = seq`) → `commit` mark, or `abort` if the transaction failed. Replay uses the same `applyReduction`, which is idempotent and never adds access. If the intent cannot be written, the change is refused and machine access is suspended (`journal-unwritable`); a later start lifts that once the journal is writable. The coordinator refuses re-entry and refuses to start inside an open transaction. Only the Vitest setup installs an unjournaled coordinator, for store unit tests.

**Startup.** After `startSecrets`, before any route is mounted: WAL and `synchronous=FULL` are set and verified (else the backend refuses to start), then the journal is checked against the database:

| State | Result |
|---|---|
| No journal, no keyring record, epoch 0, no live keys or grants, not suspended | Journal created (genesis at epoch 0) |
| No journal and live keys or grants | Suspended, `initialisation-required`: `access-init --trust-current-state` or recovery |
| Keyring records a journal that is missing, or no journal at epoch > 0 | `journal-missing` |
| MAC, chain, segment, key or installation failure | `journal-untrusted` |
| A different genesis than the keyring records | `journal-replaced` |
| Database epoch beyond the journal | `journal-older` (an older secrets volume) |
| Epoch names an aborted or absent intent | `journal-mismatch` |
| Epoch equals the last intent, or the one unmarked intent is next | Normal: marked or replayed, then marked |
| Epoch older than committed intents (or than a recovery journal's start) | Every missed reduction re-applied (a recovery journal's revoke-all too), then `restore-detected` |

**Suspended.** A caller with a valid key and grant gets `503 { "error": "Machine access is suspended pending administrator review" }` with `Retry-After: 300`; no handler runs. A bad key is still `401` and an ungranted route `404`. An Aeolus Remote consumer shows its reading stale (`remote-unavailable`). Admins see a banner on every page and the recovery view in Endpoints; `GET /api/project-apis/access` and `POST /api/project-apis/access/recovery` back them.

**Recovery.** With a trusted journal (`restore-detected`), one journaled `access.recovery`. Otherwise it needs `--discard-untrusted-journal` (or the dashboard's second confirmation), in four resumable steps: R1 revoke everything in the database and bump the epoch, still suspended (`recovery-in-progress`); R2 archive the old journal beside it (`access-journal.untrusted-<time>-<id>`, never deleted) and create a new genesis at that epoch with the recovery id; R3 the keyring records it; R4 verify, then lift the suspension. A crash at any step leaves every old credential revoked. `--force` allows recovery while not suspended (a whole-machine rollback the journal cannot see).

**H2 integration.** `recover` (lost keyring) sets `keyring-recovered` in its own transaction and says `access-recovery --discard-untrusted-journal` is required; it no longer reports Project API keys as unaffected. `prune` keeps every key that signs a live or archived segment, even with `--force`, and refuses when the live journal does not verify, a recorded journal is missing, or an archived one cannot be read.

**Demo.** `create-golden.sh` refuses a database whose `machine_access_state` is not epoch 0 and unsuspended. `reset.sh` fails after the health check if the backend suspended machine access.

**Differences from revision 2.**

- Segments are never removed. Revision 2 proposed keeping them for `AEOLUS_KEY_RETENTION_DAYS`; with no pruning, every restorable backup can be replayed, and the keys they need are never pruned.
- A segment is linked into place rather than renamed, so an existing segment can never be replaced.
- Recovery after a detected restore does not list what was revoked after the backup. The page shows how many reductions were re-applied and what recovery will revoke.

**Replaying the availability reductions.** `api.slug.retire` acts only while the API still answers to the old slug. It renames it to the new slug as the live change did (removing a retired row for the new slug, which that change reclaimed; the rename trigger retires the old one). If another API holds the new slug in that database, it unpublishes the API and revokes its grants (`slug-retired`) instead. `automation.disable` sets `enabled = 0`. Both are no-ops when re-applied. While the journal cannot record them, renaming a published API and disabling a serving automation are refused with `503`, changing nothing; an automation without a published API is disabled as before.

**Operational safety consideration (later work).** Because of that refusal, while the journal cannot record a change (machine access suspended for an untrusted, missing or replaced journal, after a keyring recovery, or while the secrets volume is not writable), an administrator cannot disable an automation that serves a published API. The automation keeps running, and may keep driving hardware, until machine access is recovered or the secrets volume is writable again and the backend restarted. Deleting that automation and unpublishing its API are refused for the same reason. Machine access itself stays safe: no API is served while suspended. A fallback that disables the automation without a journal record while access is suspended was considered and deferred: it would keep the automation controllable, at the cost of a narrow window in which a later database restore could serve that API again. Until then, the dashboard and CLI recovery paths are the way to regain control, and the refusal message says so.

**Availability reductions audited (code review, 2026-12-05).** Every condition `resolve()` and the exposed router check was traced to the code that can change it: unpublished (journaled), automation deleted (journaled), automation disabled (now journaled), slug retired (now journaled), publisher no longer an admin (journaled through `user-service`; the migration 022 triggers cover direct changes), grant revoked or route changed (journaled), key revoked, expired early or client disabled (journaled). `authored_unrestricted` is never cleared after an automation is created, so `authority-lost` has no live path. `contract-mismatch` and `integrity` follow the running code and the stored bundle, not an admin action. A republish replaces the served snapshot without reducing access (grants survive only on unchanged route contracts, and the ones that end are journaled), so a restored database can serve the earlier snapshot's code to the same grants: that is a content rollback, not restored authority, and is not journaled.

**Not protected.** A direct database change outside the journaled paths (the migration 022 triggers keep it consistent, not rollback-resistant); a rollback of the database and the secrets volume together (use `access-recovery --force`). Restored dashboard sessions, passwords and admin roles were not protected by H3a; H3b covers them (below). Restoring a keyring backup alone does not establish a trusted history: the journal is on the secrets volume and is not in `aeolus-secrets backup`.

**Tests.** `src/access/journal.test.ts`, `src/access/service.test.ts` (startup table, crash matrix, every operation against a restored copy, key rotation, both recovery modes, H2 recover), `src/__integration__/access-journal-crash.integration.test.ts` (SIGKILL), `src/__integration__/project-api-exposed.integration.test.ts` (the 401/404/503 contract), `src/__integration__/project-api-remote-suspended.integration.test.ts` (the Remote consumer), H2 prune and CLI tests, the admin route tests and the dashboard tests.

### H3b as built

H3b extends the H3a journal, coordinator and replay; there is no second journal.

**Operations.** Each is planned before the intent, applied by `applyReduction` on the live path and on replay, and idempotent.

| Operation | Written by | Replay |
|---|---|---|
| `user.delete` | `deleteUser` | Deletes the account and its sessions, and withdraws its Project API approvals (`approvals`, the `publisher.withdrawn` targets, in the same intent) |
| `user.demote` | `updateUser` (admin to user) | Sets the role to `user` and withdraws approvals likewise |
| `user.password` | `changePassword`, `updateUser` (admin reset) | Sets the new bcrypt hash and ends the account's sessions that existed then. The hash is sealed (AES-256-GCM, H2 envelope, purpose `journal-secret`, context `journal:user-password:<id>`) under the key that signs the segment; it never appears in logs, responses or audit metadata |
| `sessions.revoke` | logout (`revokeRefreshToken`), `revokeAllUserTokens` | Deletes the listed refresh sessions by row id (never the token or its hash), and with `userId` every session of that account that existed then |
| `mqtt.credential.delete` | `deleteCredential` (both delete routes) | Deletes the credential row; startup then rebuilds the broker password file without it |

A replay never removes the last administrator (that would reopen first-run setup): it locks that account (`password_hash` that no comparison accepts, sessions ended) instead.

**Restore handling.** On `restore-detected`, inside the replay transaction, and on first entering an unverifiable suspension (`journal-missing`, `journal-untrusted`, `journal-replaced`, `journal-older`, `journal-mismatch`): every refresh session is deleted; the stored `jwt_secret` is replaced through the H2 codec unless `JWT_SECRET` is set; `auth_tokens_not_before` is set to now, and access tokens issued earlier are refused whatever signed them; the token service's caches are invalidated. Later starts do none of this again. The cutoff is stored to the millisecond and tokens carry `iatMs` (checked against `iat`); a token without it counts from the start of its `iat` second, so none issued earlier in the cutoff second survives.

**Unverifiable accounts (follow-up).** An unverifiable suspension, H2 `recover`, or a database older than a recovery journal also sets `dashboard_accounts_unverified` (`src/auth/dashboard-lock.ts`). While it is set, `login`, `refresh`, `setupAdmin` and `createDemoSession` refuse with `503` (`dashboard-locked`), so restored deleted admins and old password hashes cannot be used. Machine-access recovery does not clear it. Only the offline `aeolus-secrets dashboard-recovery --admin <username>` does: one administrator with a new password, every other account locked and demoted, every session ended. After provisioning has rebuilt the password file and requested a reload, the backend logs the MQTT usernames replay removed, without claiming the broker has refused them.

**Current authority.** `authenticate` and the WebSocket handshake look the account up: a missing account is refused, and the role and group come from the database, not the token. Deleting, demoting or changing the password of an account emits `auth:authority-reduced`, and the WebSocket server closes that account's sockets (`4003`).

**When the journal cannot record a change.** Dashboard and MQTT reductions without Project API approvals use `withAuthorityReduction`: they are made unjournaled, with a warning, because refusing a logout or password change keeps that authority usable now. Those that withdraw approvals keep H3a's refusal.

**Not protected.** Direct database edits (including the documented admin password reset by `sqlite3`); offline `aeolus-secrets rotate-credentials` (not journaled); the shared MQTT password; a restore of both volumes together.

**Tests.** `src/__integration__/dashboard-rollback.integration.test.ts`: a deleted admin cannot sign in; a demoted admin's earlier token loses admin access at once and is refused after the restore; a changed or reset password does not revert; a revoked refresh cookie and every restored session are refused; a token signed with the earlier stored secret is refused; with an external `JWT_SECRET` the secret is not changed and earlier tokens are still refused; repeated starts and a replay interrupted by a crash; a password change interrupted by a crash; and a removed MQTT credential refused by a real Mosquitto broker even after the old password file was restored with the database. Unit tests in `src/access/service.test.ts`, `src/auth/auth-middleware.test.ts` and `src/websocket/ws-server.test.ts`. With the H3b replay and invalidation removed, 11 of the 12 rollback tests fail.

## H4 as built

H4 closes F6, F8 and F9, makes the Endpoints test request work with `EXPOSED_API_REQUIRE_HTTPS=true`, and re-verifies F5. It adds no authentication system and no second request pipeline.

**F6: a trusted certificate per Aeolus Remote instance.** The optional `trustedCertificate` field (a multi-line text field) takes PEM `CERTIFICATE` blocks only: at most 8 and 32 KiB, each parsed as X.509 and refused when expired; any other text, including a private key, is refused with a message that never quotes the input. It needs an `https` base URL. The certificates become the `ca` of that instance's own requests, replacing the public CAs for it; nothing process-wide changes (no global agent, no `NODE_EXTRA_CA_CERTS`). `rejectUnauthorized` and `checkServerIdentity` are never set, so the chain, expiry and host name are verified as before. The destination-address policy and the plain-HTTP opt-in are unchanged. Tests (`transport.test.ts`, real `https` servers and certificates from a test CA in `private-ca.fixture.ts`): a peer signed by the trusted CA connects; a self-signed peer pasted as its own anchor connects; a certificate from another CA, a certificate for another host name, and an expired certificate signed by the trusted CA are refused (`tls`); without the field a private-CA peer is refused as before; the field affects only its own instance. `config.test.ts` covers the validation.

**F8: test request path parameters.** `tryPath` (`src/project-api/try-request.ts`) refuses a parameter that is `.` or `..`, contains `/` or `\` or a control character, or exceeds 128 bytes, with `400` naming the parameter, before any request is sent. Anything else is encoded with `encodeURIComponent`, so text such as `%2e%2e` or `%2F` is sent as literal characters (`%252e%252e`) and reaches only the tested route as that value. The built path must then survive WHATWG URL normalisation unchanged on the target's origin. Route tests send `.`, `..`, `north/1`, `..\..\level`, a control character, an over-long value, and encoded separators and dots through the real `/try` route, and record every request the exposed router receives: refused values send nothing, and encoded values arrive at the tested route only.

**The HTTPS-only test route.** The test request still goes through the server's own `/api/exposed` pipeline; only its destination changes, and it is always one the operator configured, never one the browser sends.

| Configuration | Test request |
|---|---|
| LAN mode (default) | Plain HTTP to `http://127.0.0.1:<PORT>`, as before |
| `EXPOSED_API_REQUIRE_HTTPS=true`, `EXPOSED_API_TEST_URL` set | HTTPS to that origin through the TLS proxy, verified against the public CAs or `EXPOSED_API_TEST_CA_FILE`. Aeolus adds no forwarding header; the proxy sets `X-Forwarded-Proto` and must connect from `TRUSTED_PROXY_ADDRESSES` |
| `EXPOSED_API_REQUIRE_HTTPS=true`, no test URL | `409`, `details.reason: "test-url-required"`, with a message naming `EXPOSED_API_TEST_URL`; nothing is sent |
| Test URL not an `https` origin, or the CA file unreadable or not certificates | `409`, `test-url-invalid`; the backend also logs it at startup |
| The proxy's certificate does not verify | `502`, "failed certificate verification"; never retried over HTTP |

Tests (`project-api.endpoints.routes.test.ts`): LAN mode over loopback; HTTPS-only mode with no URL; a real TLS front proxy using a private-CA certificate that sets `X-Forwarded-Proto` to an app that trusts loopback, trusted through the private CA (the route answers `200`, while the same server still refuses a plain-HTTP test with `403`) and refused with another CA (`502`, nothing forwarded); and `resolveTryTarget`'s configuration cases.

**F9: `/metrics` closed by default.** Without `METRICS_TOKEN` (or with a blank one) `/metrics` answers `503` `{"error":"Metrics are not available"}` and serves nothing; startup logs that it is disabled. With a token, `Authorization: Bearer <token>` is required: both sides are hashed with SHA-256 and compared with `crypto.timingSafeEqual`, so unequal lengths are compared safely; anything else is `401` with `WWW-Authenticate: Bearer`. `/api/metrics/summary` stays behind dashboard authentication. Tests: `src/metrics/metrics-auth.test.ts`, including the real route over a socket.

**F5, re-verified without changes.** `src/api/proxy-trust.test.ts` (real Express, the real exposed router and an `express-rate-limit` limiter over real sockets from two source addresses) covers each property asked for: a direct LAN client's forged `X-Forwarded-For` and `X-Forwarded-Proto` are ignored; a trusted proxy's forwarded address and scheme are used, taking only the nearest hop's view of a chain; a forged `X-Forwarded-Proto` cannot satisfy `EXPOSED_API_REQUIRE_HTTPS` (`403`); and the login limiter counts the trusted proxy's forwarded client, while a direct client cannot escape it by rotating `X-Forwarded-For`. The production login limiter uses the default key (`req.ip`), and no route reads forwarding headers itself. No regression was found.

**Limitations.** Testing from the dashboard in HTTPS-only mode needs the reverse proxy and `EXPOSED_API_TEST_URL`; the backend must be able to resolve and reach that name. A trusted certificate is checked for expiry when the connector parses its configuration (at start); one that expires while it runs makes the polls fail with `tls`, and the next start reports the configuration invalid. Prometheus scrapers of existing installations that relied on the open endpoint get `503` until `METRICS_TOKEN` is set.
## H5 validation

H5 validated H0–H4 under adverse conditions without new product features. It found no security or correctness defect in the product, so no product code changed. It added one disposable-installation drill, and the `sandbox-browser-boundary` CI job now runs on pushes to `main` as well as on pull requests, printing container logs on failure only after the credential scan.

**Method.**

- **The drill**, `scripts/h5/adverse-drill.mjs` (`npm run test:h5-drill`), runs the built backend image as an operator would: its own containers, volumes and network (all `aeolus-h5-*`, refused for any other name, removed afterwards), a Mosquitto broker, the separate data and secrets volumes, `docker kill -s KILL` for hard kills, and the documented offline CLI. It writes `test-results/h5-drill/report.md` and exits non-zero on any failed check. Run on Docker Desktop (Windows host, Linux containers): **85 of 85 checks passed**.
- **The existing suites**, unchanged: the backend security, access, secrets, CLI, auth, connector and Project API suites plus the crash, rollback, resilience, boundary, sandbox and log-safety integration suites in a Linux container (Node 24.20.0, where the crash tests end the child with a real `SIGKILL`): 1,383 passed, 2 skipped (the real-broker test, which needs Docker inside the container, and the Windows-only keyring permission test). The full backend and frontend coverage runs, the Docker integration suite and the Playwright suite on the disposable E2E stack are listed under the gates below.

**Scenarios and outcomes.**

| Area | Scenario | Where | Outcome |
|---|---|---|---|
| Process failures | SIGKILL straight after an acknowledged key revocation, then restart | Drill | Key still `401`; machine access not suspended (a crash is not taken for a restore) |
| | SIGKILL 4 ms into six concurrent revocations | Drill | Three acknowledged: all revoked. Three cut off without a response: one had committed and stayed revoked, two had not and stayed valid. The key list matched what `/api/exposed` enforced for every key; not suspended |
| | SIGKILL after a sign-out | Drill | The signed-out refresh cookie stays `401` |
| | Kill at every journal step of a revocation and of access recovery | `access-journal-crash` | Each boundary converges at the next start; no revoked key returns |
| | Kill at every boundary of key rotation, prune, recover and the secrets migration | `secrets-rotation-crash`, `secrets-migration-crash` | The old key is kept until the new one is verified; each operation resumes |
| | A restore replay, and a password change, interrupted by a crash | `dashboard-rollback` | Applied once, completely, at the next start |
| Restores | Database restored to before a key revocation, an admin deletion and a password reset, by the documented procedure | Drill | Revoked key `401`; never-revoked keys `503` (suspended, `restore-detected`); bad keys still `401`; the deleted admin and the old password refused; earlier access tokens refused; recovery from the dashboard revokes every earlier key; a new key works and survives a restart |
| | A journal line other than the last altered | Drill | Sign-in `503` (locked), valid keys `503`; `access-status` names `journal-untrusted`; recovery without `--discard-untrusted-journal` refused; with it the journal is archived, not deleted; `dashboard-recovery` restores sign-in; earlier keys revoked |
| | The journal directory deleted | Drill | The same lock and suspension (`journal-missing`), and the same recovery |
| | The keyring deleted (`keyring.prev.json` still present) | Drill | Startup exits `1` naming the keyring; no replacement is created; putting the file back restores service with nothing suspended |
| | Another installation's keyring | Drill | Startup exits `1`; the right keyring restores service |
| | Torn tail, broken chain, MAC failure, replaced, older and foreign journals; an H2 `recover` | `journal.test.ts`, `service.test.ts`, `access-journal-crash` | Each fails closed with its own reason |
| Network | Plain HTTP and a forged `X-Forwarded-Proto` from an untrusted peer, `EXPOSED_API_REQUIRE_HTTPS=true` | Drill | `403` for both; the same request from the trusted loopback address is served |
| | The dashboard test request in HTTPS-only mode with no test URL | Drill | `409` `test-url-required`; nothing sent over HTTP |
| | Rotating forged `X-Forwarded-For` at the login limiter | Drill, `proxy-trust.test.ts` | `429` from the sixth attempt: the forged header is ignored |
| | DNS rebinding (an answer that changes between check and connect), refused and mixed answers | `guarded-request.test.ts`, `outbound-http.test.ts`, `transport.test.ts` | Refused destinations are never connected to (connections counted) |
| | Unreachable and silent peers, connection and request deadlines | `transport.test.ts`, `guarded-request.test.ts`, `remote-connector.spec.ts` (peer container stopped) | Bounded failures; the reading goes stale and recovers |
| | Untrusted, wrong-host, expired and self-signed certificates; a redirect | `transport.test.ts`, `guarded-request.test.ts`, `project-api.endpoints.routes.test.ts` | Refused (`tls`); redirects never followed; no fallback to HTTP |
| Authentication | Revoked keys, deleted or demoted users, changed passwords, ended sessions after restart and restore | Drill, `dashboard-rollback` | Denied |
| | A removed MQTT credential after the older database and password file are restored | `dashboard-rollback` (real Mosquitto) | The broker refuses it |
| | Expired keys and expired or inactive sessions | `access.unit.test.ts`, `token-service.test.ts` | Refused |
| Resource limits | A handler that never returns, one that exhausts its memory (three times), an oversized response, in the built image | Drill | `504` after 5.0 s; `500` each time; `500` with a 26-byte body; the next request served; container memory 81 → 83 MiB |
| | Per-minute and per-client concurrency limits | Drill, `project-api-resilience` | `429` with `Retry-After`; slots released afterwards |
| | A caller that disconnects, mixed failures, the server-wide isolate cap | `project-api-resilience` | Isolates disposed and slots returned |
| Credential safety | Backend logs of every container run, every non-issuing response, the journal files and CLI output | Drill | `credential-scan.mjs` finds no key, and no password, access, refresh or metrics token appears in any artifact |
| | Playwright artifacts and both E2E backends' logs and journals | E2E suite | Clean |
| | Secrets in malformed bodies, errors and URLs | `log-safety.integration.test.ts` | Never logged |

**Remaining limitations** (unchanged by H5; documented in operations):

- Restoring the database **and** the secrets volume from the same snapshot is a full rollback that nothing on the host can detect; the procedure is `access-recovery --force`.
- `aeolus-secrets rotate-credentials` and direct database edits are not journaled.
- Rate and concurrency limits are in memory and reset on restart (seen in the drill each time its container was recreated).
- Kill timing in the drill is not deterministic; the exact boundaries are covered by the fault-injection suites. DNS rebinding is tested with a controlled resolver, not a real rebinding DNS server, and session expiry by elapsed time only in unit tests.
- The drill's broker is anonymous, so MQTT credential refusal is covered by the integration test with a real authenticating broker, not the drill.
- The drill and the crash suites ran on x86-64 only. Raspberry Pi validation is H6.
## H6 Raspberry Pi validation

H6 adds a validation package for a Raspberry Pi or another Linux ARM64 host. It adds no features. It was first run in linux/arm64 containers under QEMU user-mode emulation on an x86-64 Windows host (Docker Desktop 29.2.1), because the development environment has no Pi; those results are kept below. It then ran on a Raspberry Pi 5: see "Raspberry Pi 5 run". The QEMU handler was installed in Docker's VM for the run (`tonistiigi/binfmt --install arm64`) and removed afterwards.

**The package.**

- `scripts/h6/pi-validation.mjs` is the entry point. The operator command and checklist are in [Validate Aeolus on a Raspberry Pi](../how-to/validate-on-raspberry-pi.md):

  ```bash
  npm ci && node scripts/h6/pi-validation.mjs
  ```

  `--emulate` runs it elsewhere under emulation.
- **Preflight.** The script identifies the hardware (device-tree model, OS, CPUs, RAM, disk, Docker architecture, throttling and temperature) and lists the existing Aeolus containers and volumes, which it leaves alone. It refuses a non-ARM64 Docker unless `--emulate` is given, and refuses less than 4 GiB of free disk.
- **Resources.** It creates only `aeolus-h6-<run id>-*` resources through `scripts/h5/run-resources.mjs`. It refuses a name that already exists and removes only what it created.
- **Results.** It classifies the run as `raspberry-pi` only when the device-tree model names a Pi and Docker is native ARM64. The other classes are `arm64-linux` and `arm64-emulated`. Results go to `test-results/h6/<run id>/`.
- `scripts/h6/native-smoke.mjs` runs inside the image and checks the native dependencies and SQLite durability.
- **Reuse.** The package runs the existing security suites and the H5 drill (`H5_DRILL_IMAGE`, `H5_DRILL_PLATFORM`) on the ARM64 image instead of reimplementing them.

**Verification status.**

| Area | Raspberry Pi 5 (first run) | ARM64 emulation (QEMU) | Notes (emulation) |
|---|---|---|---|
| ARM64 image build and startup | Passed | Verified | Backend and frontend images build as `linux/arm64`. First start (keyring creation) 6.0 s, restart 7.1 s |
| `isolated-vm`, `better-sqlite3`, `bcrypt`, `esbuild` | Passed | Verified | Load and work under `process.arch` `arm64`: an isolate runs code, ends at its timeout (274 ms for 250 ms) and at its memory limit, and a fresh one runs afterwards |
| SQLite WAL and `synchronous=FULL` | Passed (process crashes) | Verified for process crashes | 200 rows committed one transaction at a time survive a `SIGKILL` of the writer, `integrity_check` ok. The installation's database is in WAL mode, and the backend refuses to start without both settings. **Power loss is not tested** and depends on the storage honouring `fsync` (SD card or SSD) |
| Secrets volume, encryption, keyring binding | Passed | Verified | Secrets directory `700` and keyring `600`, owned by the app user; the backend runs as UID 999; stored secrets are envelopes (2), none plaintext; the keyring is not on the data volume; `aeolus-secrets verify` confirms the binding |
| Journal, revocation, crash/restart, restore detection | Passed (drill 85/85) | Verified | The H5 drill on the ARM64 image: 85/85, including hard kills, an older-database restore, a damaged and a missing journal, and a lost and a foreign keyring |
| MQTT broker authentication, credential revocation and reload | Passed (12 real-broker tests, see below) | **Not verified** | The real-broker suites (`mqtt-broker-provisioning`, the broker part of `dashboard-rollback`) need Docker on the host. They skip inside the emulated test container, and the drill's broker is anonymous |
| Project API limits, timeouts, sandbox cleanup | Passed, including both resilience timing tests | Verified, with two timing exceptions | 200 requests at 4 concurrent were all served. Endless handlers ended at 5.0 s, the fifth was refused at the per-client cap (`429`), and slots were released. Two `project-api-resilience` assertions failed under emulation, see below |
| A real Aeolus Remote connection | Passed | Verified | Two disposable installations on one bridge network: B read A's published route, A's key was not visible in B's connector API, and after A revoked the key B failed closed (`401`, no reading) within 5.1 s |
| Login, dashboard access, automation execution | Passed | Verified | Sign-in; dashboard API with and without a session; the nginx frontend serves its page and script; 10 MQTT-triggered script runs, each recorded, state `ticks: 10` |
| Security suites (Vitest) on ARM64 | 1,364 passed, 1 skipped, 0 failed; reported as a failure by a parser defect | 1,350 passed, 13 skipped, 2 failed | See below |
| Credential safety | Passed | Verified | No API key, password or token in the run's logs, responses or CLI output |
| CPU, RAM, disk | CPU and disk measured; memory unavailable (reported as 0 MiB) | Measured, not representative | Below |

**Emulation-only failures.** In `project-api-resilience`, the deadline test expects a spinning handler to end within 1,000 ms of a short test deadline, and took 1,690 ms. The mixed-failures test expects a memory-exhausting handler to fail on memory, and under emulation it reached its deadline first (`504` instead of `500`). Both pass natively on x86-64 Linux (the H5 run). They are tight timing assertions slowed by QEMU, not a weakened control: the deadline was still enforced and every slot was released. They must pass on the Pi run for this row to count as verified there.

**Behaviour noted, not a defect.** Twenty MQTT messages sent at once on one topic ran the automation twice. This is the engine's documented keep-latest coalescing per source (`execution-gate.ts`). The first version of the package's check expected one run per message; the check now sends one trigger at a time and records the coalescing separately.

**Measurements (emulated).** QEMU on a 16-core x86-64 host makes these neither a lower nor an upper bound for a Pi, and emulation adds memory overhead. They are recorded so that the Pi run can be compared.

| Measurement | Value |
|---|---|
| Backend memory idle / peak (Project API load, 5 endless handlers) | 245 MiB / 344 MiB; 343 MiB after the sandbox runs |
| Mosquitto / nginx frontend memory | 8 MiB / 46 MiB |
| Backend CPU, 200 Project API requests 4 at a time | Peak 156 % of one core, 6.1 s; latency p50 77 ms, p95 134 ms, max 162 ms |
| Backend CPU, 4 endless handlers at once | 401 %: each running isolate holds a core until its 5 s deadline |
| MQTT publish to recorded automation run | p50 154 ms, max 303 ms |
| Database / secrets volume after the run | 0.4 MiB / 0.02 MiB |
| Backend / frontend image on disk | 608 MB / 48 MB |
| Cold ARM64 image builds | Backend 488 s, frontend 252 s |
| Security suites / H5 drill duration | 22.9 min / 3.8 min |

**Resource constraints to check on the Pi.**

- **Memory:** the backend uses about 250–350 MiB. A 2 GB Pi has headroom; the preflight refuses less than 1.5 GiB of RAM.
- **CPU:** each concurrently running handler isolate can hold a full core for up to the 5 s deadline. On a 4-core Pi 4, `EXPOSED_API_CONCURRENT_PER_CLIENT` (default 2) and the server-wide isolate cap bound how much of the CPU one client can take.
- **Storage:** SD-card write latency affects the `synchronous=FULL` commits and the journal. The Pi run's timings show whether that matters.

**Outstanding at the time of the emulated run** (now done on the Pi 5, below): the real-broker MQTT suites, the two resilience timing tests, and the Pi's own measurements.

Power-loss durability (cutting power during writes) is not part of the package: it risks the SD card and needs a deliberate, separate test.

**Defects.** None found in the product. Running the drill on the ARM64 image showed that its own name guard refused the `aeolus-h6-` image tag; that is fixed.

### Raspberry Pi 5 run

**Hardware.** Raspberry Pi 5 Rev 1.1, 16 GB RAM, Debian 12, Node 24.20.0, Docker running natively on ARM64. The package from `9e402a5` ran natively (no `--emulate`), so the report was classified `raspberry-pi`.

**What the run reported.** 49 of 50 checks passed. The one failure was "security suites pass", and it was a reporting defect, not a test failure.

**What actually happened.** The Vitest output the run saved shows:

- 74 test files passed and none failed;
- 1,364 tests passed, 1 skipped and none failed, in 244.92 s.

The native modules, SQLite durability, the disposable installation, sign-in, the dashboard and automation, Project API limits and the sandbox, the Aeolus Remote connection and revocation, the offline checks and the credential scan all passed. The H5 drill on the Pi's own ARM64 image passed 85/85.

**The reporting defect.** On the Pi, Vitest coloured its summary with ANSI escape codes. The parser matched `^\s*Test Files` against the raw text, so the escape code before "Test Files" stopped it from finding a summary. It reported "no summary" as a failure. The parser also ignored the child process's exit status. Both are fixed in `scripts/h6/report-parsing.mjs`:

- the parser strips ANSI codes first;
- a suite now passes only when the process exits `0` **and** its summary shows no failed file or test.

Regression tests (`scripts/h6/report-parsing.test.mjs`, run in CI by `npm run test:h5-harness`) use the Pi run's summary in Vitest 5's coloured format and a real Vitest 5.0.1 capture. They show that the old parser finds nothing in that format. The fix was checked against the saved summary, so the Pi run was not repeated.

**The skipped test, and the real-broker tests.** The skipped test is `secrets/keyring.test.ts` › "permissions (Windows development) does not claim to have checked permissions". It runs only on Windows (`describe.skipIf(posix)`).

The real-broker tests did run, and passed. These are the 11 tests in `__integration__/mqtt-broker-provisioning.integration.test.ts` (anonymous access refused, the backend and device credentials accepted, a device credential surviving a backend restart, a revoked credential refused) and the broker test in `__integration__/dashboard-rollback.integration.test.ts` (a removed credential refused after the older database and password file are restored). The evidence is the counts:

- **Same test list.** Both runs ran the same 1,365 tests.
- **Emulated run, 13 skipped.** The 11 broker-provisioning tests, the rollback broker test and the Windows-only keyring test. The broker-provisioning file was the "1 skipped" file.
- **Pi run, 1 skipped, 0 failed.** Only the Windows-only test can still skip on Linux, so the 12 Docker-gated tests ran and passed.

Future runs no longer depend on counts. The suite step now also writes Vitest's JSON report (`suites.json`), and the report names every skipped test. The broker check passes only if both files are present in it with every test passed and none skipped. The earlier check searched the text output for the file name.

**Memory readings of 0 MiB.** Every `docker stats` memory sample on the Pi read 0 MiB, so the Pi's memory figures are unavailable rather than zero. The likely cause is that Raspberry Pi kernels ship with the memory cgroup disabled: Docker then reports `0B / 0B` and `docker info` warns "No memory limit support". The old parser turned `0B` into 0 MiB.

Now `0B / 0B` counts as unavailable. Memory is then read as the resident size (VmRSS) of each container's PID 1 from `/proc`, labelled as such, or reported as "unavailable"; it is never zero. The preflight records `docker info`'s `MemoryLimit` in `hardware.json`.

For container-level figures on a Pi, add `cgroup_enable=memory` to `/boot/firmware/cmdline.txt` and reboot. The validation does not require it, because PID 1's RSS measures the backend's Node process.

**Measurements.** The Pi report's memory figures are void for the reason above. Its timings, CPU and disk figures are in that run's `report.md` and were not copied into this repository.

The emulated figures above remain the only memory measurements. For the backend they are 245 MiB idle and about 344 MiB peak under load; the Pi 5's 16 GB leaves ample headroom.

**Defects.** None in the product. The two package defects (the summary parser, and the memory reading) are fixed. Neither affected a security control.
## Phases and approvals after this checkpoint

| Next | Needs |
|---|---|
| H3a | Done: on `main` at `3f0b997`. Material findings from the post-push review are fixed in follow-up commits |
| H3b | Done: see "H3b as built". H3 is complete |
| Later | The automation-disable fallback while machine access is suspended (above) |
| H4 | Done: see "H4 as built" |
| H5 | Done: see "H5 validation" |
| H6 | Done: verified on a Raspberry Pi 5 (see "Raspberry Pi 5 run"). The H0–H6 programme is closed; the validation tools stay for future hardware |

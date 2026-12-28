# Changelog

Aeolus follows semantic versioning for published releases. Until the first stable release, interfaces may still change as the platform is hardened.

## Unreleased

### Before upgrading

* **Review explicit command tiers in Logic.** A command requiring acknowledgement or observation now fails before dispatch if its requirement cannot be met. A malformed condition also prevents dispatch. Scripts that accept the strongest available evidence can omit the tier. Review [single and bulk command behaviour](docs/reference/automations.md#choosing-a-completion-tier-in-logic).
* **Back up the database and secrets volume separately.** Migration 34 adds optional tab selections without changing current grants. Migration 33 records where device values came from and when a live report arrived. Existing readings start with unknown provenance. Migration 32 stores local HTTP permissions. Older backends refuse this schema. A rollback needs a compatible database backup. The [upgrade guide](docs/reference/operations.md#backups-and-upgrades) explains what to preserve and what to review before reconnecting devices.
* **Check the dashboard address.** Browser session requests accept the API's own origin and the dashboard on the same scheme and host at `FRONTEND_PORT` (default 3000). Add any other trusted dashboard origins to `CORS_ORIGINS` and recreate the backend before relying on those URLs. See [browser origin settings](docs/security/tokens-and-api.md#cors-and-rate-limits). Project API clients using a bearer key have their own access checks.
* **Review outbound requests.** Local access starts off. An admin can enable **Security → Automation networking**, approve private IPv4 networks and select saved, admin-controlled projects. Each selected project's Logic can use `http.get` and `http.post` across the approved ranges, subject to [address checks](docs/reference/automations.md#local-http-for-automation-projects). Approval follows the installed project through edits and source restores. Fresh imports start unchecked. Webhooks remain public-only.

### Dashboard

* A configured tab now shows its own devices, projects, schedules, activity, history and collections. Add a warning for an individual reading in **Tab resources**. Existing tabs keep their previous lists until configured.
* **System → Site inventory → Compare access by tab** previews how the saved choices differ from existing access. No grants change. Use **System → Search devices** to edit a site-wide reporting timeout.
* Admins can inspect background jobs and placements in **System → Site inventory** and choose [Tab resources](docs/reference/dashboard.md#tab-resources). Saving a selection leaves running Logic and access permissions intact.
* Find site-wide actions under **Data → Device History**, **Connectors → Manage bridge lights** and **System → MQTT tools**. Search on a pinned page can open the MQTT form and leaves it blank. The MQTT Inspector and System Stats panes now respect their saved display filters.
* Opening and closing **Pane settings** now preserves automation links and trigger targets. Saving an editable field keeps unrelated settings. Previously lost links need to be restored separately.

### Device readings

* A tab-scoped automation can now run on the first reading from a newly discovered device its tab exposes. Admin service triggers reach only unrestricted automations and no longer create or update a sensor.
* Device details, Logic and custom panels can now tell a live report from a retained MQTT delivery, an optimistic update or a derived value. A change to one field leaves the times of untouched fields alone. See [device state provenance](docs/reference/data-and-storage.md#device-state-provenance).
* An admin can [set a reporting timeout](docs/reference/dashboard.md#device-reporting-timeouts) for a device. The dashboard and Logic show when the last live report is overdue. Timeouts start off and never trigger actions.

### Project lifecycle and commands

* Export a multi-file project, inspect its package in Library, install a separate disabled copy and review the source and local device bindings before activation. [Moving a project](docs/how-to/manage-projects.md#move-a-project) leaves existing credentials and grants on the original site.
* **History** shows retained deployments, diffs and a restore preview. [Restoring a version](docs/how-to/manage-projects.md#restore-a-retained-version) creates a new deployment. Current state, execution history and published API snapshots stay in place. No prior command is replayed.
* A failed connector result containing circular or BigInt data now keeps its failed receipt and stops the next callback in an `automation({ actions: [...] })` sequence unless the author opted to continue. A bulk filter that throws an unreadable error records failure even if Logic catches it. In an ordinary `run` function, check `result.success` and return or throw before a dependent action. See [Logic execution](docs/reference/automations.md#isolated-logic-execution).
* Logic and pending commands share a 30-second completion budget. If work is still pending at the deadline the run fails. Receipts received before closure stay in issue order. A command already dispatched may still take effect. After a restart, [unfinished commands](docs/reference/automations.md#restart-semantics-no-physical-replay) retain earlier evidence and show **Interrupted**. Check the device before retrying.

### Resilient authoring and account sessions

* A temporary Pi/network outage now preserves the active dashboard authentication state and retries, instead of treating a fetch failure or 5xx as credential revocation. `401/403` still ends the session.
* Standard automation editors keep browser-local IndexedDB recovery snapshots of multi-file projects and form fields, with explicit restoration and a pre-save changed-project check.
* Admin user provisioning can choose per-user 1/7/30-day refresh sessions and optional idle logout; access JWTs remain 15 minutes.
* Six retrospective architectural decisions now document resource authority, authored HTTP egress, MQTT topic/identity contracts, connector ownership, public-demo isolation and golden reset. ADR-0025 records this change and is Accepted: crash recovery, concurrent-editor refusal and outage reconnect are verified in a real browser by `e2e/session-drafts.spec.ts`.
* Shared dashboard layout and Automation Project authoring now use server-owned revisions and atomic `If-Match` preconditions. Stale writes return `409` instead of silently replacing another operator's committed change; WebSocket invalidations keep passive clients current while active authors retain their local draft. Recorded in [ADR-0026](docs/adr/0026-multi-user-mutation-consistency.md), verified by a two-browser end-to-end test.
* Dashboard edits to Data Store settings and collection metadata, including deletions, now send revision checks. Execution history retention checks the setting the admin reviewed. A conflict returns `409` and leaves the change unapplied. Reload and review before saving again. [Older API clients](docs/reference/api.md#data-store) can still omit these checks.

### Automation events

* Define event names, versions, schemas and subscription aliases in `contracts/events.json`. The [Events view](docs/reference/dashboard.md#automations) checks the draft as you edit, shows the contract digest and supplies typed hints in Logic. Package inspection and export show declarations. An installation starts with its own unbound aliases.
* [Bind and approve a subscription](docs/how-to/connect-automation-events.md) for local, host-verified delivery. Admins can inspect delivery counts, compare draft and active declarations and withdraw an approval. A changed event contract requires fresh approval. Broker messages cannot trigger a trusted subscription. The broker copy remains available to MQTT triggers.
* Only the current activation can emit a declared event. Trusted delivery is best effort. A restart or broker reconnect never replays earlier events. Review [capacity and measured workloads](docs/reference/automations.md#capacity) before increasing the number of consumers.
* **Compatibility.** Aeolus now measures the 64 KiB event envelope in UTF-8 bytes. Check existing non-ASCII payloads. A declared payload also has a 16 KiB limit. An oversized envelope returns `published: false` with `reason: "too-large"`. Incoming messages over the envelope limit on `aeolus/events/` are dropped before parsing.
* Command evidence distinguishes trusted event delivery from MQTT input. [Metrics](docs/reference/automations.md#trusted-delivery-the-events-trigger) record refusals, drops and failed broker copies. Repeated broker-copy warnings are rate-limited.

### Project APIs

* An admin can publish a read-only HTTP API from a project's **Endpoints** view. Define GET routes in `api/routes.json` and handlers in `api/handlers.ts`. Review the saved API source, publish a snapshot, grant routes to clients and test a request. Each request runs the published code against current project state. Download its OpenAPI 3.1 description from the same view. See [Project APIs](docs/reference/project-apis.md) and [ADR-0027](docs/adr/0027-project-apis.md).
* **Check existing grants before publishing.** The editor confirms a hash of the API source. An unrelated UI edit can advance the project revision without changing that hash. Changing a handler's logic can change what a client reads while preserving its route grant. [Review or revoke access](docs/reference/project-apis.md#what-changes-take-effect-and-when) before publishing. Unpublishing or demoting the publisher revokes the publication's grants.
* A client granted some routes of an API gets `404`, never `503`, on its other routes, whatever the API's state. Only a granted route reports that its API is unavailable.
* Rotating an API key now requires the new key's expiry (`expiresAt`, or `null`). It is no longer copied from the old key; `overlapSeconds` separately sets how long the old key keeps working.
* A caller that disconnects has its handler's isolate disposed at once instead of at the 5 s deadline, a string far over the response limit is refused inside the isolate before being copied out (the 64 KiB limit itself is counted exactly in UTF-8 bytes on the host), and neither a state reader failing before the isolate starts nor an isolate that cannot be constructed leaks a concurrency slot. `make bench-project-api` measures latency, CPU and memory on the host it runs on.

### Connectors

* [Aeolus Remote](docs/reference/connectors.md#aeolus-remote) reads one published route per instance. The observation distinguishes source time, fetch time and staleness. A refused key or route clears current data. Earlier values can remain in `lastKnown`. Review [who can read sensor data](docs/security/permissions.md#sensor-panel-access) before adding a Sensor Panel.
* Developers can [build a private connector](scripts/connector-sdk/README.md) into a local image. It runs with backend privileges. Disabling an instance keeps its settings. Keep the type available to the offline tools while encrypted settings remain.
* Connector polls have per-instance intervals and cannot overlap on the same instance. Editing a connector preserves an existing credential when the dashboard submits the mask. Validation rejects invalid settings before applying them. A failure in the apply hook can [pause an instance](src/connectors/README.md#recover-from-a-rejected-edit).

### Security and reliability

* Request logs no longer record query strings. They used to log the full URL, so a token a caller put in a query string reached stdout, container logs and the admin log viewer even when the request was rejected. Requests carrying a credential in the query string are now refused with 400, and an API key or JWT pasted into a path is masked in logs and metrics. See [tokens and API](docs/security/tokens-and-api.md#credentials-in-urls).
* Saving the dashboard layout no longer strips tab-scoped automations of their owning tab. Every save used to delete and reinsert all tabs, which cleared `owner_tab_id` through its `ON DELETE SET NULL` constraint, so a reorder or rename left those automations with no devices or collections in scope. Deleting the owning tab still clears ownership, and re-adding a tab with the same id does not restore it.
* WebSocket access tokens are sent only in the first authenticated message and are no longer accepted from query strings.
* Refresh cookie security can be selected explicitly or left in automatic mode for local HTTP versus public HTTPS deployments.
* High rate device state now uses keep latest execution coalescing while discrete Automation Events remain separate and are never coalesced.
* Device Registry state persistence is batched and flushed transactionally, including during graceful shutdown.
* The dashboard host CSP no longer requires inline script execution.
* Version information is local only until an administrator explicitly asks Aeolus to check GitHub releases.
* The Mosquitto reload watcher is built with its dependencies instead of installing packages when the stack starts.
* Open, Shared Password and Per-Device MQTT security are now first-class capabilities of the standard Compose stack with no provisioning feature flags. Mode changes, restart persistence and Per-Device revocation were field-verified on a Raspberry Pi deployment.
* The Mosquitto reload sidecar arms its directory watch immediately and performs a startup reconciliation reload, eliminating the first Open-to-authenticated transition race.
* Dashboard copy controls now fall back to the browser selection/`execCommand` path when the modern Clipboard API is unavailable or denied, including local-LAN HTTP access to a Pi.
* The standard Compose path now explicitly propagates documented security/runtime settings from `.env` while keeping public-demo mode overlay-only.
* Reverse-proxy trust is explicit and hop-bounded so HTTPS scheme detection and per-client rate limiting work behind a known Caddy/nginx hop.
* Ordinary `interact` users can fire only named UI events or the constrained atomic state-set primitive; arbitrary fire-context injection is admin-only.
* The atomic state-set primitive clears the same key, value and allowlist bounds as a direct state write, in public-demo sessions as well, so firing is never a looser route into automation state. `saveAndFire()` now works inside the public demo.
* Philips Hue local traffic uses HTTPS with bridge-certificate identity checks and treats Hue application-level error objects inside HTTP 2xx responses as failures.
* Hue bridge exchanges are time-bounded, so a peer that accepts a connection and stalls the TLS handshake can no longer hold a command open indefinitely.
* Authored `http.get/post` accept an optional `timeoutMs` for slow public services. The default stays 10 seconds and requests are clamped to 1–25 seconds so they finish inside a run's 30-second completion budget ([ADR-0020](docs/adr/0020-authored-http-egress-boundary.md)). A timed-out request now reports `Outbound request timed out after N ms` instead of a bare abort message.

### Automation state and showcase

* In the simulated Water Management project, the flow meter now triggers the volume-based stop. Tank reports tracking the same final total no longer send a second stop for that target. Manual, high-level and battery stops remain independent.
* Existing Data Store buckets are now first-class Shared Automation State: durable current values shared between unrestricted automations, always available independently of historical Collections.
* Shared State changes can trigger automations internally with keep-latest coalescing and never publish to MQTT.
* Identical private Automation State and Shared State writes are no-ops, avoiding unnecessary SQLite writes and broadcasts.
* Bunker, mine and vessel overview composition now uses Shared State instead of snapshot-like Automation Events.
* Off-grid bunker water consumption follows wall time independently of the accelerated power simulation clock.
* A Northern Rivers showcase tab (the Regional Conditions automation) maps measured regional data on a hand-drawn SVG map: WaterNSW river heights and rainfall gauges with quality flags and retained history, plus NSW RFS fire danger and incidents. Every reading shows its freshness, and a failing source keeps its last data marked stale.
* Media capture mode (`?capture=1`) for hand-recorded showcase video hides dashboard editing chrome and demo-scenario controls. It exists only in showcase builds.
* Seeding the showcase now refuses an install that has its own automations or tabs and has never held the showcase; `FORCE=1` overrides. `make deploy` stops a leftover simulator.
* Execution history retention is an admin setting on the System page: 7 days by default, 1 to 3650 days, or kept forever. It now runs at startup, every six hours and when the setting is saved; execution history used to be pruned first 24 hours after boot, so a backend restarted daily never pruned it. Command evidence is never pruned automatically. See [history retention](docs/reference/data-and-storage.md#history-retention).
* The Northern Rivers tab draws the gauged rivers (Geoscience Australia, CC BY 4.0) with the main ones named, labels each river gauge with its height in metres, can overlay animated RainViewer radar, keeps hourly rainfall quality flags, and replaces a WaterNSW reading that is revised later. Radar comes from an optional collector (`scripts/radar/`) that publishes a sampled colour grid over MQTT; the dashboard draws it itself and loads no external images. `make showcase` runs the collector; the hosted demo needs the `radar` Compose profile. See [scripts/radar/README.md](scripts/radar/README.md).

### Operations

* Open dashboard connections now close as HTTP shutdown begins. The server disconnects peers that do not respond within one second, leaving time to flush device state and close MQTT and SQLite within the existing five-second deadline.
* The backend production image runs Node 24 on Ubuntu 24.04. The build verifies native modules for the target architecture.
* The [secrets keyring](docs/reference/operations.md#secrets-at-rest) protects declared connector passwords and other stored credentials. An exported keyring backup omits the access journal. A database restore and a rollback of both volumes require different [access checks](docs/reference/operations.md#machine-access-after-a-restore).
* Machine access recovery revokes Project API keys and route grants and withdraws event approvals. The dashboard now shows how many of each are affected. Rebind and approve each required event subscription afterwards. A locked dashboard has a separate recovery procedure.
* [JWT credential rotation](docs/reference/operations.md#key-rotation-pruning-and-credential-rotation) ends refresh sessions. Rotating only the shared MQTT password leaves them in place. The broker must load its updated files before clients can use the new password.
* Raspberry Pi installs can pin `AEOLUS_REF` to a release tag or commit.
* A repeatable MQTT load generator is available under `scripts/bench/` for Pi testing.
* Release and multi architecture CI validation has been expanded.
* Release-tag validation now repeats lint, coverage, broker-backed integration and Chromium sandbox-boundary gates before multi-architecture image validation.
* Deployment pulls are fast-forward-only and the hosted Cloudflare Tunnel image is pinned instead of following `latest`.

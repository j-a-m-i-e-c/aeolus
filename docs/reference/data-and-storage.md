# Data and storage

Aeolus keeps its runtime state on the local installation.

## SQLite

The backend uses `better-sqlite3`. The default path is:

```text
./data/aeolus.db
```

Docker stores the database in the `backend_data` volume.

Core tables cover:

- devices;
- automation rules and automation state;
- dashboard tabs and panes;
- connectors;
- device history;
- automation execution history (`execution_history`);
- durable command history (`command_records` and `command_transitions`);
- users, groups and refresh tokens;
- MQTT credentials and system settings;
- portable package metadata per automation (`automation_package_metadata`) and the inert Library of imported packages (`library_projects`, migration 024). No runtime path reads the Library. Device role bindings per automation (`automation_role_bindings`) and the digest of the package an automation was installed from (`automation_package_metadata.installed_from_digest`), migration 025;
- deployment history per script automation (`project_deployments`, migration 026): immutable copies of each version's source, trigger and condition, and package declarations, kept within the limits below. Bindings, state and credentials are never copied into it. See [Project deployment history](../architecture/project-deployments.md).
- the operator's note on a restored deployment (`project_deployments.note`, migration 028): at most 500 characters, written once and immutable like the rest of the deployment, `NULL` otherwise;
- the one pointer to the deployment each script automation runs (`automation_rules.active_deployment_id`, migration 027). The compiled columns and project files are that deployment's copy, written in the same transaction as the pointer, and startup refuses to run an automation whose stored source does not match it. A trigger refuses to delete an automation's active deployment. The migration points each script automation at its newest deployment; form rules have none. Migration 027 also adds a nullable `deployment_generation` to `execution_history` and `command_records`: the generation an execution ran and its commands came from, `NULL` for records made before it and for form rules;
- event subscriptions (`project_event_subscriptions`) and every decision about them (`project_event_subscription_decisions`, append-only), migration 029. A row binds one declared consumer alias to one producer automation; an approval of the producer's contract digest exists only while the row is `approved`. The database itself refuses to approve a row without a new approval decision, to change an approved row in place, to end an approval without a journaled reduction decision, to delete an approved row (so neither automation can be deleted while one is in force), and more than 32 approved rows per producer event. Ending an approval is journaled like a Project API revocation ([Machine access after a restore](operations.md#machine-access-after-a-restore)). Migration 029 also adds four nullable trigger-provenance columns to `command_records` (`trigger_provenance`, `trigger_deployment_generation`, `trigger_cause_provenance`, `trigger_subscription_id`), `NULL` until trusted dispatch writes them. Migration 030 refuses approving a `withdrawn` subscription directly: it must be bound again first. Admins bind and approve through the [event subscription API](api.md#event-subscriptions-admin-only); see [Declared application events](../architecture/application-events.md);
- schema migration history.

Generic MQTT devices may carry an optional `mqtt_command_profile` (a validated
JSON column on the device row) describing acknowledgement capability and QoS;
see [Automations](automations.md) and [Microcontrollers](../MICROCONTROLLERS.md).
`command_records` holds one durable summary per verified command (keyed by
`command_id`, with `terminal_at` authoritative for completeness) and
`command_transitions` is an append-only lifecycle timeline.

`command_records` also carries write-once snapshot columns, frozen at acceptance, that
let a command explain the evidence stages it never reached and name what triggered it:
the capability ceiling, acknowledgement availability, whether the command carried an
observation contract, the observing device and condition, the transport, both device
display names, the author's intent labels, and the trigger's kind, id and topic. All
are nullable with no backfill, so an absent value means *not recorded* rather than
`false`. See [Automations](automations.md) and
[ADR-0014](../adr/0014-fixed-command-proof-scaffold.md).

The Data Store creates its own configuration, collection and record tables when initialised. The Shared State table is created unconditionally, because Shared State is a core facility rather than part of optional historical storage.

## Migrations

Versioned migrations live in:

```text
src/db/migrations/
```

The migration runner:

1. creates the migration history table;
2. validates migration IDs;
3. detects pending migrations;
4. refuses to run an older binary against a newer schema;
5. checkpoints the WAL and creates a pre-migration backup;
6. applies each migration transactionally;
7. restores foreign-key enforcement;
8. retains a bounded set of checkpoints.

Fresh and legacy databases use the same migration path.

## Device registry

The device registry loads persisted device records at startup and keeps the current in-memory view used by the API and automations.

Updates arrive through the internal event bus. Registry records contain the latest state, integration and last-seen time.

### Device state provenance

A controller reports 24 °C and a fan setting. You toggle the fan a minute later. The fan can show the requested value immediately while the temperature keeps its original receipt time.

The device snapshot includes `stateProvenance`, keyed by the same top-level field names as `state`. For each field, `receivedAt` is the local receipt or update time in Unix milliseconds. An optional `sourceAt` records the timestamp supplied by the connector. For Hue and Kasa this can be when the connector discovered the device. The timestamp can come from the connector’s clock. Aeolus Remote uses the configured source timestamp for `data` when available. A missing entry means the origin and time are unknown.

| `origin` | How the current value arrived |
|---|---|
| `mqtt` | A live MQTT message. Payload fields named `timestamp` or `origin` are ordinary device data. |
| `retained` | The broker replayed a saved message. Its receipt time tells you when this copy arrived. |
| `connector` | A connector supplied the field in its inventory. |
| `optimistic` | A local action updated the displayed value before observation. |
| `derived` | The connector calculated the value or supplied a default, such as brightness converted to a percentage. |

The optional `reportTimeoutSeconds` setting survives a restart with the device. Aeolus calculates the [reporting status](dashboard.md#device-reporting-timeouts) from the current time whenever a client requests a snapshot or Logic starts. It stores no status transitions.

`lastReportAt` records the latest live report for the device as a whole. An optimistic update, retained replay or failed Remote poll cannot advance it. A successful Remote fetch can still contain an old measurement. Check the [Remote freshness fields](connectors.md#aeolus-remote) as well. A live report describes the information Aeolus received. For example, a Hue bridge can report that a lamp is unreachable. For the outcome of a specific action, inspect [command evidence](automations.md#command-evidence).

The registry saves the current metadata and state together in its normal telemetry batch. There is no backfill for existing readings and no change to historical snapshots. Later reports replace metadata only for the fields they include.

## Device state history

`StateHistory` stores bounded snapshots for trend views.

Configuration:

| Variable | Default | Purpose |
|---|---:|---|
| `STATE_HISTORY_MAX` | `100` | Maximum retained history entries per device |
| `HISTORY_RECORD_INTERVAL` | `5000` | Minimum interval between stored snapshots in milliseconds |

These variables are shown in `.env.example` and are read by the backend configuration.

## Storage limits

Aeolus is meant to run unattended for months, including with the showcase left on.
High-volume diagnostic data is pruned or bounded automatically. Command evidence is kept
indefinitely:

| What | Kept | Set by |
|---|---|---|
| Execution history (one row per automation run) | 7 days by default, or forever | **System → History retention** (admin) |
| Command history (completed commands and their transitions) | Indefinitely; no automatic pruning | no expiry setting |
| Device state history | `STATE_HISTORY_MAX` entries per device | environment |
| Data Store Collections | per-collection retention, plus the record and size limits set when the store is enabled | Data Store settings |
| Automation State, Shared State | one value per key, overwritten in place | — |
| Deployment history | 25 versions and 8 MiB per automation, 128 MiB in total; the current and pinned versions are never pruned, and a save is refused (`409 history-full`) if only they remain | fixed limits; pinning per version |
| Container logs | 10 MB × 5 files per service (Compose `json-file`) | `docker-compose.yml` |

### History retention

Execution history keeps 1 to 3650 days, or everything. The default is seven days. An
admin changes it on the System page. Aeolus stores the value in `system_settings`
across restarts and upgrades.

Read `GET /api/system/retention` before changing the period. Send the returned
`executionHistoryDays` as `expectedExecutionHistoryDays` alongside the proposed new
`executionHistoryDays` in `PUT /api/system/retention`. Either field may be `null`
to mean forever. Aeolus compares the reviewed value with the current setting
in the same SQLite transaction as the write. A mismatch returns `409` without
changing the setting or running cleanup. The comparison checks the current value
only, so it cannot detect an intervening change that has already been reversed.

Older clients that omit the expectation still write unconditionally. The dashboard
always supplies it. If the request conflicts or its outcome is uncertain, refresh
retention to compare the latest setting with your proposed period before saving
again. A missing reply can mean cleanup has already run. Refreshing reads the
setting without resending the change.

Retention runs at startup, every six hours, and straight after the setting is saved
(`src/core/housekeeping.ts`), so it applies even to a backend that is restarted often.
Shortening the period therefore deletes older execution history immediately, and the
System page asks for confirmation first.

**Command evidence is never pruned automatically.** There is no command-history
retention setting and no background deletion, so `command_records` and
`command_transitions` grow for as long as commands are sent. Monitor disk space and keep
backups. An install that ran the short-lived build with a 7-day command-history default
(`bf50274`) may already have lost older completed commands; this does not restore them.

Size follows the period and how often automations run. Measured on SQLite including
indexes, an execution row takes about 270 bytes, or about 465 bytes when the run issued
two device commands, and a completed command with three transitions about 1.3 KB. An
automation triggered every two seconds adds 43,200 runs a day, about 12–20 MB a day of
execution history. An automation that sends 1,000 commands a day adds about 1.3 MB a day
of command history, kept indefinitely.

Freed space is reused by SQLite rather than returned to the filesystem, so the database
file stays at its largest size. Plan around the size the chosen periods reach, not the
current file size.

## What stores what

Aeolus keeps five kinds of information, and each has one mechanism. Choosing between
them is the decision that matters; the rest of this page is mechanics.

| You have | It lives in | Because |
|---|---|---|
| Current truth about a device | Device State | Latest value matters; it comes from MQTT or a connector |
| Durable state scoped to one project | Automation State | Its Logic, UI and published handlers need the current value |
| Durable current value shared between automations | Shared Automation State | Latest value matters, and a change can wake a consumer |
| Timestamped observations you want to query later | Data Store Collections | History matters, and it accumulates |
| Something happened | Automation Events | Every occurrence matters |

Shared Automation State works independently of historical recording.
Enable Collections when you need a time series and can allocate space to keep it.
See
[ADR-0016](../adr/0016-shared-state-and-automation-events.md).

## Automation state

Each automation has a private key-value namespace stored in `automation_state`.

Logic uses synchronous `state.get()` and `state.set()` calls inside the sandbox. State changes are pushed to the paired UI over WebSocket.

Writes are idempotent. `state.set()` with the value a key already holds performs no
SQLite write and sends no WebSocket broadcast, so a projection that recomputes the same
value on every device publish costs nothing. Change detection is exact serialized-JSON
equality, so two objects with the same entries in a different key order count as
different.

## Shared Automation State

Durable current values that automations intentionally share. This is where one automation
tells the others what is true *now*.

The dashboard calls this **Shared Automation State**, to pair it with the private
[Automation state](#automation-state) above: one is private to a single automation, the
other is deliberately shared between them. **Shared State** is the shorthand used in code
and in the rest of this page — the sandbox global is `shared`, the routes are
`/api/shared-state`, and the class is `SharedStateStore`.

```ts
if (typeof shared !== "undefined") {
  shared.set("bunker-summary", "power", { battery, solar, load, net });
  const power = shared.get("bunker-summary", "power");
}
```

A **bucket** is a namespace inside Shared State. Entries survive a backend restart.

Use `shared.delete(bucket, key)` to remove an entry. Four properties govern updates.

- **Independent of recording.** Admin-authored Logic can use Shared State with
  historical recording switched off. Existing Collections and their records remain
  available for authorised reads. Deleting a Collection is a separate operation.
- **Idempotent.** `set()` returns whether the stored value actually changed. An identical
  write performs no SQLite write, does not move `updated_at`, and triggers nothing.
- **Reactive.** A real change can wake automations using the `shared-state` trigger type
  with a `<bucket>/<key>` path pattern. Pending work for one key is coalesced
  keep-latest, because the durable value already holds the newest state. See
  [Automations](automations.md).
- **Internal.** Shared State is never published to MQTT, under any namespace.

Writing 72, 73, then 74 to one key leaves 74. Use a separate Collection to keep
the series. Try this in an **admin-authored** project on a test site. Send
`{ "battery": 72 }` from the paired UI with `aeolus.fire("sample", { battery: 72 })`.
The project should update the current reading even with recording off.

<!-- example: history logic/index.ts -->
```ts
export default function run(context: EventContext) {
  const battery = context.state.battery;
  if (typeof battery !== "number" || !Number.isFinite(battery) || battery < 0 || battery > 100) return;
  if (typeof shared === "undefined") throw new Error("Shared State unavailable");

  shared.set("bunker-summary", "power", { battery });
  if (typeof db !== "undefined" && !db.write("bunker-power-history", { battery })) {
    log.warn("Battery history sample was not saved");
  }
}
```

With recording off, check the current value in `bunker-summary/power`. With
recording on, also look for the sample in `bunker-power-history`. The sandbox
can omit the `db` binding entirely. Even `db?.write(...)` would then throw after
the shared value had changed. Use `typeof db` before referencing it.

When the next step requires a durable sample, check availability and make a
[required write](automations.md#handling-a-rejected-collection-write) **before**
that step. Earlier writes and device actions survive a later failure.

### Bounds

Shared State is small current state, not a document or blob store. It has its own limits
and is deliberately not governed by the Data Store's `maxStorageMb`:

| Bound | Value |
|---|---:|
| Serialized value size | 64 KiB |
| Bucket or key name length | 200 characters |
| Total entries | 5,000 |

Bucket and key names may not contain `/`, `+` or `#`, so one stored value has exactly one
unambiguous reactive path. A refused write throws rather than failing quietly, because a
silently dropped write would leave a consumer reading a stale value with no sign the
producer had tried to update it.

Entries are stored in the `ds_buckets` table, which keeps its name from when Shared State
lived inside the Data Store. That is a storage detail, not the product model.

### Access

Shared State is global and has no bucket-to-tab ownership model, so:

- unrestricted (admin-authored) automations may use `shared.*`;
- tab-scoped automations cannot reach it, and are not woken by changes to it;
- REST management under `/api/shared-state` is admin-only.

See [Permissions](../security/permissions.md).

### Deprecated aliases

In Logic, `db.get()`, `db.set()` and `db.delete()` access the same shared values.
They depend on the optional `db` binding and observe the same scope restrictions.
Use `shared.*` instead.

The legacy HTTP routes under `/api/data-store/buckets/*` still reach Shared
State while historical recording is off, subject to access checks. New clients
should use `/api/shared-state`.

## Data Store

The Data Store records historical observations in Collections.

### Collections

Time-series records with:

- timestamp;
- JSON data;
- optional tags;
- retention and capacity settings.

Collections support time-range queries, filtering, JSON record pages and CSV export.

The HTTP record route defaults to 100 records and caps `limit` and `maxPoints`
at 5,000. These bounds control the response size. Finding totals, time spans or
aggregates can still require work across the entire matching range.

In **Logic**, `db.query` can return all matching rows if you omit both bounds.
Choose a time range and a result size. For example, to fetch up to 100 recent
samples when recording is enabled, use

```ts
if (typeof db !== "undefined") {
  const page = db.query("bunker-power-history", { from: "24h", limit: 100 });
  if ("records" in page) log.info(String(page.records.length) + " recent samples");
}
```

Data Explorer requests one page for the table and a separate sample across the
selected time range for the chart. CSV export reads the whole collection up
to the start of the export.

CSV downloads keep the header and records from one snapshot, newest first.
Changes made during export appear in the next download. The server releases its
SQLite reader before sending the file, so a slow download cannot hold the
database journal open. It keeps the stored payload and tag text in memory and
generates CSV in chunks as the client reads. The dashboard receives the whole
file before saving it. A collection with many distinct field names can produce
a large file even when most records have few values.

Each server handles one CSV export at a time, including the download. A second
authorised export receives HTTP 503 with code `CSV_EXPORT_BUSY`, even for a
different collection. The dashboard shows the busy message and leaves retrying
to the operator. Normal reads and writes can continue during an export.

The two queries are also bounded differently, because they answer different
questions. A table page wants the newest rows, so it uses `limit` and `offset`. A
chart wants the shape of an interval, so it asks for `maxPoints` and the store
returns one stored record from each equal-width slice of the range — spread across
the whole window rather than clustered at its newest edge, and reporting the bucket
width it used so the chart can state the spacing it is drawing. The points remain
real observations; nothing is averaged into a value the site never recorded.

## Retention and safeguards

Historical Collections are disabled until configured, because history accumulates without
bound and a constrained edge device has to be told how much of it to keep. Shared State is
unaffected by this setting.

The history budget counts 200 bytes per record. Administrators can select
**Data → Storage Settings → Measure stored JSON** to see the actual UTF-8
bytes in payloads and tags at a particular time. This read leaves the budget
and eviction rules unchanged. It excludes Shared State, indexes and other
database overhead. Check disk usage separately.

The scan reads all collections in batches and allows writes to continue.
A long snapshot can delay reclamation of SQLite journal space. Cancel the
measurement or leave Storage Settings to release your request.

The Data Store supports the following safeguards.

- global size limits;
- per-collection capacity;
- age-based retention;
- FIFO eviction;
- periodic cleanup;
- usage statistics.

## Backups

A useful Aeolus backup must include:

- the SQLite database;
- Mosquitto data and configuration where broker-managed credentials matter;
- deployment configuration and secrets;
- any externally stored custom assets.

See [Production deployment](../production-deployment.md) for commands and recovery guidance.

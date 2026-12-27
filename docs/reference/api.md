# API and WebSocket reference

The backend serves JSON over HTTP and live updates over WebSocket.

Use a dashboard access token for authenticated dashboard routes. Public routes and [Project APIs](#project-apis) have separate access rules.

```http
Authorization: Bearer <access-token>
```

Exact request schemas are defined under `src/api/schemas/` and tested with the route handlers.

## Public routes

| Method | Path | Purpose |
|---|---|---|
| `GET`, `HEAD` | `/api/health` | Health check |
| `GET` | `/api/auth/status` | Whether first-run setup is required |
| `POST` | `/api/auth/setup` | Create the initial admin |
| `POST` | `/api/auth/login` | Sign in |
| `POST` | `/api/auth/demo-session` | Public demo only. Issues a short-lived visitor access token and user details without a refresh cookie. The handler returns `404` elsewhere. Session origin and rate limits apply |
| `POST` | `/api/auth/refresh` | Refresh an access token using the cookie |
| `GET` | `/metrics` | Prometheus output with `Authorization: Bearer <METRICS_TOKEN>`. `503` until `METRICS_TOKEN` is set, `401` without the token |

## Devices and MQTT

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/devices` | List devices |
| `GET` | `/api/devices/:id` | Read one device |
| `PUT` | `/api/devices/:id/reporting-timeout` | Set or disable the reporting timeout (admin only) |
| `GET` | `/api/devices/:id/actions` | Read its action catalog |
| `GET` | `/api/devices/:id/completion-tiers` | Read the dispatch/acknowledgement/observation tiers this device can prove |
| `POST` | `/api/devices/:id/action` | Execute a device action |
| `GET` | `/api/devices/:id/history` | Query state history |
| `DELETE` | `/api/devices/:id/history` | Clear one device history |
| `DELETE` | `/api/devices/history/all` | Clear all device history |
| `GET` | `/api/devices/:id/mqtt-command-preview` | Inspect routing and example payloads without sending a command (requires device `read`) |
| `GET` | `/api/devices/:id/mqtt-command-profile` | Read a generic MQTT device's command profile (requires device `read`) |
| `PUT` | `/api/devices/:id/mqtt-command-profile` | Set/clear the profile (requires device `write`; MQTT devices only) |
| `GET` | `/api/state` | Devices keyed by ID |
| `POST` | `/api/mqtt/publish` | Publish an MQTT message |

The MQTT command profile declares generic-MQTT acknowledgement capability and
optional QoS (see [Microcontrollers](../MICROCONTROLLERS.md)). The body is
validated and sanitized: QoS must be `0`/`1`/`2`, the acknowledgement response
topic must be a concrete topic (no `+`/`#`), and unknown fields are dropped. A
non-MQTT device returns `400`.

### Device reporting timeout

`GET /api/devices`, `GET /api/devices/:id` and `GET /api/state` include `lastReportAt` in Unix milliseconds once Aeolus receives a [live report](data-and-storage.md#device-state-provenance). When a timeout is enabled, the snapshot also includes `reportTimeoutSeconds` and `reportingStatus`. The status is `no-report` until the first live report, `reporting` while the latest report is within the timeout, and `overdue` once its age reaches the timeout. With the timeout off, both fields are absent.

An admin can send the following body to `PUT /api/devices/:id/reporting-timeout` to turn on a five-minute timeout for a device that has it off.

```json
{ "timeoutSeconds": 300, "expectedTimeoutSeconds": null }
```

Use 1 to 31,536,000 whole seconds, or `null` to turn it off. Always include the previous setting in `expectedTimeoutSeconds`. A `409` means the setting changed. Read the device again and review that change before saving. Success returns `deviceId` and `reportTimeoutSeconds` (nullable), leaving the last report and device state untouched.

### Device history reads

`GET /api/devices/:id/history` returns retained snapshots newest first.
Without a time range, `limit` defaults to 50 and is capped at 500.
Supply both `from` and `to` in Unix milliseconds to include both endpoints.
Range reads still return every matching snapshot unless you specify
`rangeLimit`. The older `limit` parameter has no effect on a range.

For example, `?from=1750000000000&to=1750000900000&rangeLimit=100` returns
up to the newest 100 matching snapshots in that 15-minute interval.
`rangeLimit` accepts positive integers up to an effective maximum of 500.
It requires integer bounds with `from` no later than `to`.

### Device IDs in requests

Pass the exact device ID from the registry to dashboard and SDK controls.
If your code pre-encodes the ID before calling `control`, remove that encoding.
The client now escapes the ID once when it builds the URL. When constructing
a REST request yourself, encode the ID as a single path segment.

| Registry ID | REST action path |
|---|---|
| `fan one` | `/api/devices/fan%20one/action` |
| `fan%20one` | `/api/devices/fan%2520one/action` |

The dashboard cannot address an empty ID or an ID consisting solely of `.`
or `..` because URL parsing can remove those segments. MQTT topic names
and command payloads are unchanged.

### MQTT command preview

Open **System** for site-wide search or a custom tab for its selection.
Press **Ctrl+K** or **Cmd+K**, select an MQTT device
and expand **Routing and example payloads**. The preview is a snapshot.
Use **Refresh** after changing the profile or telemetry. Opening and refreshing
the preview both perform a read. Neither sends a command.

The response includes the resolved `commandTopic`, its `source` (device,
telemetry, state-topic or id), the publish `qos` and `sharedWithVisibleDevice`.
The comparison covers other generic MQTT devices readable by the caller.
Hidden devices and actual broker subscriptions are outside this check.
A shared destination may be deliberate.

The `examples` array contains example JSON strings for supported actions
using default REST completion settings. The custom command uses the
[extractor sketch](../MICROCONTROLLERS.md#2-receive-commands) as an example.
The brightness example uses 50%. The device firmware determines which
payloads it accepts. A tracked example uses `<generated>` for the correlation ID.

`acknowledgement` is null when disabled. Otherwise it includes `responseTopic`,
`filter` and `matchesFilter`. A match means the topic reaches the reply
handler if received. It provides no evidence of delivery or physical state.

### Device action outcomes

`POST /api/devices/:id/action` returns the full command result as the body
(`success`, `lifecycleState`, `error`, `failureKind`) and maps the outcome to an
expressive HTTP status. The body is authoritative; the status lets clients that
only read status codes react correctly.

When a lifecycle transition could not be saved, the command result also carries
`commandHistoryRecorded: false`. This warning leaves the outcome and HTTP status
unchanged. A command row may still exist with an earlier state or a gap in its
timeline. Check the device before retrying. A missing history entry does not
mean the action failed to reach the device.

| Outcome | Status |
|---|---|
| Success (`DISPATCHED` / `ACKNOWLEDGED` / `OBSERVED`) | `200` |
| Missing/empty action type (pre-flight) | `400` |
| Not authorized for the device | `403` |
| Device not found (`failureKind: not_found`) | `404` |
| Observed state conflicts with the request (`STATE_MISMATCH`) | `409` |
| Unsupported action / invalid params (`unsupported` / `invalid_params`) | `422` |
| Connector/device errored downstream (`execution`) | `502` |
| Broker or connector unavailable (`transport`) | `503` |
| Command timed out (`TIMED_OUT`) | `504` |

There is no `202`: the route awaits the configured completion outcome within the REST action
timeout, so a dispatched-but-unconfirmed command resolves to `DISPATCHED` (200)
or `TIMED_OUT` (504).

`DISPATCHED` and `ACKNOWLEDGED` are successful completion tiers, not necessarily lifecycle-final states. While a command remains under observation, later evidence can still advance it to `ACKNOWLEDGED` or `OBSERVED`; only `OBSERVED`, `FAILED`, `TIMED_OUT` and `STATE_MISMATCH` are lifecycle-final.

## Automations

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/automations` | List rule metadata (`hasUi`, not authored UI source). `package` is `{ installed }` for an automation with package metadata (`installed: true` when it came from the Library) and `null` otherwise. `activeGeneration` is the deployment a script automation runs (`null` for form rules), and `runtime` its [runtime status](#deployment-history) |
| `POST` | `/api/automations` | Create a rule; new script rules require an Automation Project |
| `PUT` | `/api/automations/:id` | Update rule metadata/trigger; script source updates use Project data |
| `DELETE` | `/api/automations/:id` | Delete a rule |
| `PATCH` | `/api/automations/:id/toggle` | Enable or disable a rule. Enabling is refused with `409` (`details.reason: "bindings-incomplete"`, `problems`) while a required role its package declares is unbound or its device cannot fill it. Enabling an automation installed from a package needs the reviewed revision as `If-Match` (`428` without it); a stale revision is `409` (`details.reason: "revision-changed"`, `revision`). For other automations `If-Match` is optional and checked when sent. Disabling takes no revision and is never refused for these reasons |
| `POST` | `/api/automations/:id/fire` | Fire a rule manually |
| `POST` | `/api/automations/trigger/:name` | Fire a named API trigger |
| `GET` | `/api/automations/history` | Recent execution history |
| `GET` | `/api/automations/:id/command-evidence` | **Evidence** for one readable automation, including command transitions. Returns `{ commands, limit }`. The optional `limit` defaults to 100, bounded to 1–200. This grants no access to other automations’ commands |
| `GET` | `/api/automations/:id/draft-access` | Internal editor check for write permission and project editability. Returns `{ automationId, userId }` without transferring the local draft. Saving checks permissions and revision again |
| `PATCH` | `/api/automations/:id/demo-access` | Internal admin operation for the demo seeder. Sets the rule’s visitor permissions with `{ writableStateKeys?, fireEvents? }`. An empty object clears them |
| `GET` | `/api/automations/snippets` | Editor snippets |
| `GET` | `/api/automations/types` | Logic editor type declarations |
| `GET` | `/api/automations/ui-types` | Custom UI type declarations |
| `GET` | `/api/automations/:id/project` | Read the authored Automation Project source tree |
| `PUT` | `/api/automations/:id/project` | Compile and replace the authored Project atomically |
| `GET` | `/api/automations/:id/ui-module` | Compiled custom UI module, with the active generation in `X-Aeolus-Deployment-Generation`. With `?generation=` (the generation the client presents), `409` (`details.reason: "generation-changed"`, `generation`) once another generation is active, and `400` for a value that is not a positive integer |
| `GET` | `/api/automations/:id/state` | Read private automation state |
| `PUT` | `/api/automations/:id/state` | Save a state value |
| `DELETE` | `/api/automations/:id/state/:key` | Delete a state value |
| `GET` | `/api/automations/:id/package-metadata` | The package identity and requirements set on a script automation (read on the automation). `404` when none is set |
| `PUT` | `/api/automations/:id/package-metadata` | Set them: `{ package: { id, name, version, description?, license? }, requirements: { roles, connectors } }`. Write on the automation; `If-Match` is the project revision, which this advances like a source save (`428` without it, `409` when stale). `422` with `problems` for invalid declarations, any unknown field or a key shape |
| `GET` | `/api/automations/:id/role-bindings` | Each declared role with its device and `status` (`bound`, `unbound`, `missing-device`, `incompatible`), and `activation: { ready, problems }`. Read on the automation; `404` without package metadata |
| `GET` | `/api/automations/:id/activation` | What enabling decides on, read together: `revision` (send it as `If-Match` to enable), `package`, `installedFrom: { digest }` (the original package document, or `null` when authored here), each role's binding and `status` with `candidates` (devices that can fill it, at most 50, with `candidateCount`), `activation: { ready, problems }`, and `trustNotice`, the exact text to show before enabling an installed package (`null` otherwise). Read on the automation; a scoped automation is offered only devices its tab exposes, and only admins are offered devices for an unrestricted one. `404` without package metadata. Writes nothing |
| `PUT` | `/api/automations/:id/role-bindings` | `{ bindings: { role: deviceId \| null } }`. Write on the automation (never `interact`); a non-admin cannot change an admin-authored automation; `If-Match` is the project revision, which this advances. Each device must exist and report the role's type and capabilities, and a scoped automation may bind only devices its tab exposes (`422` `invalid-bindings`). A required role cannot be cleared while the automation is enabled. `409` `no-package-metadata` when no roles are declared |
| `GET` | `/api/automations/:id/package` | Export as a [portable package](../architecture/portable-automation-projects.md), `application/vnd.aeolus.project-package+json`, with the project revision as `ETag`. An `If-Match` the project has moved on from is `409`. `409` with `details.reason` `no-package-metadata`, `not-a-project` or `has-condition`; `422` when the source holds a key shape |

Package routes are refused in the public demo.

### Deployment history

Package metadata responses and the inspect, import and Library detail summaries can include `events` with `publishes` (name and version) and `subscribes` (alias, event and version). The field is absent without a contracts file and may be null for unreadable historical declarations. The exported document still carries declarations only as source. Bindings and approvals stay local.

Every save of a script automation that changes its deployable content (source, trigger and condition, or package declarations) records an immutable deployment in the same transaction: creating, installing, `PUT /:id/project`, `PUT /:id` and `PUT /:id/package-metadata`. Renames, bindings and enable or disable do not, nor does a save whose content equals the newest deployment. If retention cannot make room because only the current and pinned versions remain, the save is refused with `409` (`details.reason: "history-full"`, `limit`) and nothing changes. History is source and is never cached; reading it needs the same permission as reading the automation's source. Refused in the public demo.

The saved deployment is active at once. Create, `PUT /:id/project`, `PUT /:id`, `PUT /:id/package-metadata`, install and toggle check what is stored against the active deployment before registering it, and the automation routes return the resulting `runtime`. It is one of:

- `{ state: "running", generation }`;
- `{ state: "stopped", generation }` for a disabled automation;
- `{ state: "not-running", generation, reason, message }`: enabled, but failing closed. Nothing runs, and no older version runs in its place. `reason` is `projection-mismatch` (what is stored is not the active deployment, for example after a direct database edit), `no-active-deployment`, `active-deployment-missing`, `registration-failed` or `cron-not-started`. The next deployable save or a restore clears it;
- `{ state: "paused", generation, reason: "restoring", running }` while a restore drains it.

Lists report `runtime: null` for an automation this process has not reconciled yet. Execution history and command records carry the `deploymentGeneration` that ran; it is absent on older records and form rules.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/automations/:id/deployments` | Newest first (`limit` up to 100, default 50; `before` a generation), with `revision`, `supported` (false for form rules), retention `usage`, `activeGeneration` and `runtime`. `current` marks the active deployment. Read on the automation |
| `GET` | `/api/automations/:id/deployments/:generation` | One deployment with its `content`: files, entries, `trigger`, `condition` and `declarations`. Read on the automation |
| `POST` | `/api/automations/:id/deployments/:generation/pin` | `{ pinned }`. A pinned version is never pruned. A pin that would leave no room for the next save is `409` (`pin-limit`). Write on the automation, and a non-admin cannot change an admin-authored one. Does not advance the revision |
| `POST` | `/api/automations/:id/deployments/preview` | `{ fromGeneration, trigger?: "current" \| "historical" }`. What restoring that version would change: the file diff, the current and historical trigger and condition pair (`current` is kept by default), whether it compiles today, roles added and removed and how current bindings fill them, and its Project API against the published snapshot (`matchesPublished`, `republishRequired`). Also the executions `running` now, the `runtime`, and whether another restore is in progress (`restoring`). Returns `basedOnRevision` and `candidateFingerprint`. Writes, registers, publishes and emits nothing. At most two at once with restores (`503 busy`). Write on the automation |
| `POST` | `/api/automations/:id/deployments/:generation/restore` | Restore that version as a new deployment (`origin: "restored"`). `If-Match` is the preview's `basedOnRevision` (`428` without it, `409 revision-changed` when stale). Body `{ trigger?: "current" \| "historical", note?: string (≤ 500), disable?: boolean, drainTimeoutMs?: 0–120000 }`. An enabled automation is drained first (default 40 s): it takes no new work, its queued requests are dropped and running executions finish on their own version. Until the restore ends, other saves, enables, disables and restores get `409 restore-in-progress`. Current bindings are kept; only roles the version no longer declares lose theirs. Refusals: `already-current`, `compile-failed` (`422`), `bindings-incomplete` (restore with `disable: true` instead), `drain-timeout` (with `running`), `declarations-required`, `history-full`, `busy` (`503`). Every refusal's `details.runtime` is what runs afterwards: the current version again. A restore that would end an event subscription approval journals it with the restore; `503` when the access journal cannot record it, changing nothing. Returns `{ revision, deployment, runtime }`. Never touches state, evidence, commands, credentials, grants or published API snapshots. Write on the automation, and a non-admin cannot restore an admin-authored one |

### Checking event contracts

Any signed-in user may check a draft [`contracts/events.json`](automations.md#declared-events-contractseventsjson); the editor's Events view does this while the file is written. The check runs the parser a save uses, so its errors and digests are the ones a save and an approval see. It reads and writes nothing, needs no automation and is never cached (`Cache-Control: no-store`). Refused in the public demo (`403`).

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/event-contracts/inspect` | `{ source }`, the file's text, at most 131,072 characters (a file over its own 32 KiB limit is reported as an error). Returns `{ ok: true, contracts: { strict, publishes, subscribes } }`, each published event with `name`, `version`, `description`, `schema` and contract `digest`, and each subscription with `alias`, `event`, `version` and `description`. A file that would not save returns `200` with `{ ok: false, errors }`, each error with `path`, `line` (from 1), `column` (from 0) and `message` |

### Event subscriptions (admin only)

Not available in the public demo (`403`). Every mutation needs a revision precondition on the subscription: `If-Match` with its `revision` (`428` without it, `409 revision-changed` when stale), or `If-None-Match: *` to bind an alias that has no subscription yet. Successful mutations send a `configuration-invalidated` (`resource: "event-subscription"`) to admins; refused ones send nothing. See [Declared application events](../architecture/application-events.md#6-subscriptions-and-approvals-e2-design-for-review).

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/automations/:id/event-subscriptions` | The aliases the automation's active version declares, each with its subscription or `null` (`status`, `reason`, `producerAutomationId`, `approvedDigest`, `revision`, and `delivery`: `delivered`, `dropped` by reason, `lastDeliveryAt` and `lastDrop` since the backend started), and `undeclared` subscriptions whose alias it no longer declares |
| `GET` | `/api/event-producers` | Query with `?event=&version=` for automations whose active version publishes that event at that version, with `digest`, `schema` and `description` |
| `PUT` | `/api/automations/:id/event-subscriptions/:alias/binding` | `{ producerAutomationId }`: bind or rebind to a producer (`pending`). Rebinding an approved subscription ends its approval (journaled). Refusals: `alias-not-declared`, `producer-missing`, `self-subscription` |
| `POST` | `/api/automations/:id/event-subscriptions/:alias/approve` | `{ expectedDigest }`: approve the producer's contract digest the admin reviewed. Refusals: `contract-changed` (`409`, with the current `digest`; nothing changes), `already-approved`, `needs-rebind` (a withdrawn subscription), `declaration-changed`, `producer-not-declaring`, `producer-missing`, `fan-out-limit` (32 per producer event), and `503 machine-access-suspended` |
| `POST` | `/api/automations/:id/event-subscriptions/:alias/withdraw` | Withdraw. Ending an approval is journaled; `503` when the access journal cannot record it, changing nothing |

### Portable packages (admin only)

Inspecting or importing a package never creates, enables or runs an automation, and never publishes an API, sends a command, publishes MQTT or grants access. Uploads are the package document itself as `application/vnd.aeolus.project-package+json`, at most 2 MiB (`415` for another type, `413` when larger). A package that fails validation or the compile check is `422` with `details: { reason: "package-refused", stage: "validation" | "compile", problems }`; compiling bundles the source and never evaluates it. At most two compile checks run at once; more get `503` (`details.reason: "busy"`).

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/project-packages/inspect` | Verify a package and report `summary`, `connectors` (whether each is built in and enabled here), `roles` with candidate local devices (matching `deviceType` and every capability), any Library entry with the same id and version, and `notices`. Writes nothing |
| `POST` | `/api/project-packages/library` | Verify and store in the inert Library: `201` when new, `200` with the existing entry for the same id, version and content, `409` (`version-conflict`) for the same id and version with different content |
| `GET` | `/api/project-packages/library` | Entries without their documents |
| `GET` | `/api/project-packages/library/:libraryId` | One entry, verified again, with its read-only source, trigger and requirements, and `roles` and `connectors` as `inspect` reports them, for the install form. `409` (`stored-package-invalid`) when the stored document no longer verifies |
| `POST` | `/api/project-packages/library/:libraryId/install` | `{ trigger: { type, topic?, cronExpression? }, name?, bindings?: { role: deviceId }, submission?: { id, digest } }`. Create a new, **disabled**, admin-authored automation from the entry, with its metadata, provenance and bindings committed together (`201`). The trigger is required: the package's is only a suggestion. Registers no rule and creates no Project API record, client, key or grant. Required roles may be left unbound; `activation` then lists what stops enabling. The response carries the trust notice to show before enabling |
| `GET` | `/api/project-packages/library/:libraryId/installations/:submissionId` | Read the signed-in admin’s installation status. Returns the current `{ automationId, name, enabled }`, `410` for a deleted installation or `404` if no matching receipt has committed. An installation may still be in progress after a `404` |
| `DELETE` | `/api/project-packages/library/:libraryId` | Remove the stored document (`204`). Automations installed from it are unaffected |

For a retriable install, choose a fresh random 128-bit `submission.id` (32 lowercase hex digits) and set `submission.digest` to the reviewed entry’s document digest. The server commits a receipt with the disabled automation. A repeat by the same admin with the same entry, digest, name, trigger and device bindings returns the original installation response (`200`), including the status at creation. Use the read endpoint for current status. A changed request or stale digest gives `409`. Repeating an installation whose automation was deleted gives `410`. Use a new ID for a deliberate new copy. Legacy requests without `submission` create a distinct copy on each successful POST.

`POST /api/automations/:id/fire` exposes bounded interaction forms to ordinary `interact` users: `{ "eventName": "...", ...payload }` for a named UI event, or `{ "stateSet": { "key": "...", "value": ... } }` for an atomic persist-and-fire operation. `stateSet` applies the same key bound as `PUT /api/automations/:id/state`. Supplying an arbitrary `{ "context": { "topic": "...", "state": ... } }` envelope, or firing with no named UI event, is an admin-only authoring/debug capability.

## Command history

Durable history for every verified physical command (see
[Automations](automations.md)). Admin only, because command history can
disclose device names and behaviour.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/commands` | Bounded, newest-first list. Filters: `deviceId`, `ruleId`, `executionId`, `state`, `sourceKind`, `limit` (clamped) |
| `GET` | `/api/commands/:commandId` | One command with its chronological transition timeline |

The list never returns an unbounded result; `limit` defaults to 50 and is
clamped to a maximum of 200. Completed commands and their evidence are retained indefinitely: `/api/system/retention` only configures execution-log retention (seven days by default).

## Connectors

Signed-in dashboard users can list connector types and enabled instances and check
instance health. The remaining routes below require an admin.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/connectors/available` | List registered connector types and configuration schemas |
| `GET` | `/api/connectors` | List enabled instances with password fields masked |
| `POST` | `/api/connectors` | Create or enable an instance; the config is validated first (`400` with the problems) |
| `PATCH` | `/api/connectors/:id` | Update configuration. A `password` field posted as `********` keeps its stored secret (refused when none is stored); an invalid config is `400` and nothing is saved |
| `DELETE` | `/api/connectors/:id` | Disable an instance. Its saved configuration, including encrypted secrets, stays in the database |
| `GET` | `/api/connectors/:id/status` | Connector health |
| `POST` | `/api/connectors/:id/retry` | Retry connection |
| `GET` | `/api/connectors/:id/setup-steps` | Read setup flow |
| `POST` | `/api/connectors/:id/setup/:stepId` | Execute a setup step |
| `POST` | `/api/connectors/:id/search-lights` | Start Hue light search |
| `GET` | `/api/connectors/:id/search-lights/status` | Read Hue search status |

## Shared State

Durable current values shared between automations. Admin-only, and available whether or
not the historical Data Store is enabled.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/shared-state` | List buckets |
| `GET` | `/api/shared-state/:bucket` | Read every entry in a bucket |
| `GET` | `/api/shared-state/:bucket/:key` | Read one value |
| `PUT` | `/api/shared-state/:bucket/:key` | Write one value |
| `DELETE` | `/api/shared-state/:bucket/:key` | Remove one value |

`PUT` and `DELETE` answer `{ "success": true, "changed": <boolean> }`. `changed: false`
means the value was already exactly this, so nothing was written and no reactive
automation ran. `DELETE` is idempotent and reports `changed: false` for a key that was not
set, rather than 404.

`GET /api/shared-state/:bucket/:key` returns 404 when the key is not set, which is how a
caller distinguishes a missing key from one deliberately holding `null`.

A write is refused with 400 when it exceeds a bound: 64 KiB serialized value, 200-character
names, 5,000 total entries, or a name containing `/`, `+` or `#`. See
[Data and storage](data-and-storage.md).

## Data Store

| Method | Path | Purpose |
|---|---|---|
| `GET`, `POST` | `/api/data-store/collections` | List or create collections |
| `PATCH`, `DELETE` | `/api/data-store/collections/:name` | Update or remove a collection |
| `GET`, `POST` | `/api/data-store/collections/:name/records` | Query or write records. On GET an optional `tabGeneration` checks the saved collection identity and returns 409 for a missing or replaced collection. Existing read permissions apply first. |
| `GET` | `/api/data-store/collections/:name/export` | Export a collection |
| `GET`, `PUT` | `/api/data-store/config` | Read or update configuration |
| `GET` | `/api/data-store/stats` | Usage statistics and the estimated history budget |
| `GET` | `/api/data-store/stats/history-json` | Measure stored history JSON on request (administrator only) |
| `POST` | `/api/data-store/enable` | Enable and configure historical Collections |
| `POST` | `/api/data-store/disable` | Disable historical Collections |

`GET /api/data-store/stats/history-json` returns `asOf` (Unix milliseconds at
snapshot start), `rows`, `payloadBytes` and `tagBytes`. The byte counts cover the
UTF-8 JSON in all historical records, including retained data while recording
is disabled. Concurrent requests share a snapshot. The server discards the
result after the scan and stops if all clients disconnect. A file database
without WAL or UTF-8 returns HTTP 503. See [storage limits](data-and-storage.md#retention-and-safeguards).

For an administrator, `GET /api/data-store/config` includes a positive integer
`revision`, even before setup. Each row from `GET /api/data-store/collections`
has its own metadata revision. To protect an edit, send the revision from the
view you reviewed as an HTTP header such as `If-Match: "7"`.

- Use the configuration revision for `PUT /config`, `POST /enable` and `POST /disable`.
- Use the collection revision for `PATCH` or `DELETE` on `/collections/:name`.
  Admin list entries also include `generation`, which stays fixed across metadata
  edits. Recreating a collection under the same name changes both values, even
  if its creation timestamp repeats. Discard cached records for the old generation.
  Appending or pruning records leaves metadata revisions unchanged. A successful
  delete removes all records in the collection, including those appended since review.

The server compares the revision and commits the change in one transaction.
A stale revision or a missing collection on a conditional write returns
`409 Conflict` without applying the change. Fetch the current resource and
review it before submitting again. Malformed revisions return `400` and an
empty header returns `428`. A successful write still returns `{ "success": true }`.
Read the resource again for its current revision.

Existing clients that omit the header can still write unconditionally. Those
changes advance the revision too. A revision in the JSON body does not guard
the request. Older servers may ignore the header, so check for revision support
in the read response before relying on conflict protection.

These **deprecated** admin aliases require an enabled Data Store. Use
[Shared State](#shared-state) to access the same values independently of recording.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/data-store/buckets` | List buckets |
| `GET` | `/api/data-store/buckets/:bucket` | Read entries in the bucket |
| `PUT`, `DELETE` | `/api/data-store/buckets/:bucket/:key` | Set or delete a shared value |

### Collection queries

A record query accepts `from` (duration string such as `24h`, or epoch ms), `to`,
`limit`, `offset`, `maxPoints`, `tags`, and `aggregate` with `field`.

Record queries are always bounded. `limit` defaults to 100 and is clamped to a
maximum of 5000; a `limit` below 1 or a negative `offset` is rejected. The
response `total` still reports how many records matched the range, so a caller
can tell it received a bounded window. The export route is the deliberate
exception and returns the whole collection.

`limit` and `offset` page a newest-first list, which is what a table needs.
`maxPoints` instead returns up to that many records spread across the whole
matching range, which is what a chart over a time range needs: a dense 30-day
collection under `limit=1000` answers with only its most recent few days. It is
clamped to the same maximum of 5000 and cannot be combined with `limit`, `offset`
or `aggregate`.

When a range has to be sampled, the response carries `sampling` with the
`bucketMs` width used and the `from`/`to` it bucketed, so a caller can state the
spacing it received. The records are real stored observations — one per bucket,
keeping its own id, payload and timestamp — not synthesised bucket averages.
`sampling` is absent when everything matching the range fitted inside
`maxPoints`, in which case every matching record is returned.

## Platform and layout

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/system` | Host diagnostics |
| `GET` | `/api/system/logs` | Recent structured logs |
| `GET` | `/api/system/version` | Local build information, without any network request |
| `POST` | `/api/system/version/check` | Admin-only; compares the installed version against the latest published release |
| `GET`, `PUT` | `/api/system/retention` | Admin-only. Read or change [execution log retention](data-and-storage.md#history-retention). The optional `expectedExecutionHistoryDays` protects against stale updates. |
| `GET`, `PUT` | `/api/system/automation-networking` | Admin-only, unavailable on the public demo. GET returns `enabled`, `networks`, `suggestions`, `projects` (id, name, allowed) and `revision`. PUT saves `enabled`, `networks`, `projectIds` and the current `revision` together and returns the updated settings. A stale revision or ineligible project returns 409 without saving. See [Local HTTP](automations.md#local-http-for-automation-projects). |
| `GET` | `/api/health` | Service health. Includes `"e2e": true` only when the backend runs with `AEOLUS_E2E=true` (the disposable E2E stack) |
| `GET` | `/api/metrics/summary` | Dashboard metrics summary |
| `GET`, `PUT` | `/api/layout` | Read or replace dashboard layout |
| `GET` | `/api/layout/inventory` | Admin-only snapshot of projects, devices and collections across tabs. Unavailable on the public demo. |

A configured custom tab in `GET /api/layout` includes `resources`. Members receive only links they can already read. Missing settings preserve the existing view. An empty selection is intentional. Ordinary layout writes ignore supplied resource lists and must retain configured tabs.

| Method | Path | Purpose |
| --- | --- | --- |
| `PUT` | `/api/layout/resources` | Admin only, outside the public demo. Send `{tabId, resources}` with the current layout revision in `If-Match`. Returns the new `revision`. |

Supply lists of `deviceIds`, `projectIds`, `homeProjectIds` (a subset), `collections` with `name` and `generation`, and `warnings` with `deviceId`, `field` and `seconds` (1–31,536,000). Send `resources: null` to reset the selection. A stale revision, unavailable resource or second home returns 409 without committing. A missing precondition returns 428. Changing this list has no effect on grants, runtime ownership or installed code.

The inventory includes disabled rules and resources with no pane. Reading it leaves permissions and running projects unchanged.

- `projects` lists each rule’s `id`, `name`, `enabled`, `trigger` type, `ownerTabId`, `unrestricted` flag and pane placements (`tabIds`). The owner can differ from the placements. Entries in `bindings` (`role`, `deviceId`) can point to a missing device. Logic can also use devices without bindings.
- For each project, `lan` indicates a saved local HTTP grant and `published` a selected API snapshot. Neither guarantees live availability. `consumerIds` lists approved event subscribers. `clientIds` lists API clients with unrevoked grants.
- `devices` lists each registered device’s `id`, `name` and `tabIds` matching the current pane filters. `collections` lists each collection’s `name`, `generation` and `tabIds` from collection panes. A missing collection referenced by a pane has a null generation.

## Project APIs

Published, read-only Automation Project endpoints ([ADR-0027](../adr/0027-project-apis.md)).
The [Project APIs reference](project-apis.md) covers declaring routes, statuses and limits.

### Serving

| Method | Path | Purpose |
|---|---|---|
| `GET`, `HEAD` | `/api/exposed/v1/:slug/*` | Call a published route with `Authorization: Bearer aeo_<keyId>_<secret>`. Mounted before dashboard authentication; dashboard JWTs, cookies and demo sessions are not accepted. Not served in public-demo mode. While machine access is suspended (a restored database or an untrusted access journal), a caller with a valid key and grant gets `503 { "error": "Machine access is suspended pending administrator review" }` with `Retry-After: 300` and no handler runs; `401` and `404` are unchanged |

### Management

These routes require a real admin: a public-demo session is refused on every method, and none
of them is on the public-demo allowlist. On a public-demo server every one of them answers
`403` to every session, a real admin's included. Machine keys are refused by dashboard
authentication. Every response, refusals included, carries `Cache-Control: no-store`. A
refusal the Endpoints UI can act on carries a stable `details.reason`: `slug-retired`,
`slug-taken`, `content-changed`, `revision-changed` or `no-slug`. A change the machine-access journal
refuses, here or on the user and automation routes, is `503` with `details.reason: "unavailable"`; a
refused recovery is `409` with `not-suspended`, `needs-discard` or `not-allowed`.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/project-apis/:automationId` | What the saved source declares (routes, files, `contentHash`, compile errors), the slug, the published snapshot and its routes (`publishedRoutes`), `unpublishedChanges`, `routeChanges` (each published or declared route as `unchanged`, `changed`, `removed` or `added`, which decides whether its grants survive a republish), why it is or is not being served (`status`), and the last publish, unpublish or withdrawn approval (`lastPublicationEvent`) |
| `GET` | `/api/project-apis/:automationId/openapi.json` | An OpenAPI 3.1 document of the published snapshot, never the editable source. `404` when nothing is published |
| `GET` | `/api/project-apis/:automationId/grants` | The API's live grants, with each client's name and status |
| `POST` | `/api/project-apis/:automationId/try` | `{ routeId, params?, key }`: call one published route through this server's own `/api/exposed` pipeline, as a client would, and return `{ path, status, durationMs, requestId, retryAfter, body }`. The key is used for that request only: not stored, logged, audited or returned. It counts against the key's rate limit. It goes over loopback HTTP, or with `EXPOSED_API_REQUIRE_HTTPS=true` to `EXPOSED_API_TEST_URL` through the proxy ([operations](operations.md#project-apis-in-operation)). `400` for a parameter that is `.` or `..`, contains `/`, `\` or a control character, or exceeds 128 bytes; `409` (`details.reason` `test-url-required` or `test-url-invalid`) when HTTPS-only mode has no usable test URL; `502` when the endpoint cannot be reached or its certificate does not verify |
| `PUT` | `/api/project-apis/:automationId/slug` | `{ slug, reclaim? }`: create the API or change its slug. A changed slug is retired; reusing one requires `reclaim: true`, and the response's `reclaimedFrom` names the previous API |
| `POST` | `/api/project-apis/:automationId/publish` | Publish with `{ contentHash }` from `GET`. The hash covers the manifest and handler import graph. A change to these inputs, or a revision change during publication, gives `409`. An unrelated edit before publication can advance the revision without changing the hash. [Review retained grants](project-apis.md#what-changes-take-effect-and-when) even for handler body changes |
| `POST` | `/api/project-apis/:automationId/unpublish` | Stop serving and revoke every grant to the API. Returns `revokedGrants` |
| `POST` | `/api/project-apis/:automationId/grants` | `{ clientId, routeId }`: grant one route of the current publication |
| `POST` | `/api/project-apis/:automationId/grants/revoke` | `{ clientId, routeId }`: revoke one grant |
| `GET`, `POST` | `/api/project-apis/clients` | List clients, or create one: `{ name }` |
| `GET` | `/api/project-apis/clients/:clientId` | A client's keys (id, last four, expiry, last used; never secrets) and grants, revoked ones included |
| `POST` | `/api/project-apis/clients/:clientId/disable` | Suspend use of the client's keys without revoking them |
| `POST` | `/api/project-apis/clients/:clientId/enable` | Let the client's valid keys work again |
| `POST` | `/api/project-apis/clients/:clientId/keys` | `{ expiresAt? }`: issue a key. The response holds the full key once |
| `POST` | `/api/project-apis/clients/:clientId/keys/:credentialId/rotate` | `{ expiresAt, overlapSeconds? }`: issue a replacement. `expiresAt` (required; a future millisecond timestamp or `null`) is the new key's expiry and is never copied from the old key. `overlapSeconds` is how long the old key keeps working: `0` (default) revokes it at once, at most a week, never past its own expiry |
| `POST` | `/api/project-apis/clients/:clientId/keys/:credentialId/revoke` | Revoke a key |
| `GET` | `/api/project-apis/access` | Machine access: `suspended`, `reason` (a stable code), `explanation` (plain language), `recovery` (`journaled`, or `discard-untrusted-journal` when the journal must be replaced), `invalidates` (`{ credentials, grants, eventApprovals }` recovery would revoke or withdraw now) and `reapplied` (revocations re-applied to a restored database) |
| `POST` | `/api/project-apis/access/recovery` | `{ confirm: "revoke-all-machine-access", discardUntrustedJournal? }`: revoke every Project API key and grant, withdraw every event subscription approval and lift the suspension. Refused (`409`) unless suspended, and without `discardUntrustedJournal: true` when the journal must be replaced. Returns `{ mode, revokedCredentials, revokedGrants, revokedEventApprovals, archivedJournal, status }`. The offline equivalent is `aeolus-secrets access-recovery` ([operations](operations.md#machine-access-after-a-restore)) |
| `GET` | `/api/project-apis/audit` | Append-only history of publication, client, key and grant changes, newest first: `?limit=` (1–200), `?before=<event id>`, `?apiId=`. Includes storage use |

Only admin-authored automations can have an API. Each change writes its audit record in the
same transaction, recording the admin, the request's `X-Aeolus-Mutation-Id` (or a generated
id) and, where relevant, the old and new content hashes. Audit records never hold keys or
source.

## Authentication and MQTT provisioning

See [Security](../security/README.md) for authentication and [MQTT provisioning](../security/mqtt.md)
for managed broker changes. These legacy credential routes remain available to admins.

| Method | Path | Purpose |
|---|---|---|
| `GET`, `POST` | `/api/auth/mqtt-credentials` | List credentials or create one with `{ deviceName }` |
| `DELETE` | `/api/auth/mqtt-credentials/:id` | Delete a credential |

## WebSocket

The WebSocket server shares the HTTP server and authenticates the connection with an access token supplied by the frontend.

On connection, the server sends an initial device snapshot. Live message types include:

- `device-reporting-changed` carries `deviceId` and `reportTimeoutSeconds` (or `null` when disabled) to readers of that device. Calculate elapsed time from `lastReportAt`. Crossing a timeout causes no WebSocket event.
- `state-change` carries the device ID, state and registry timestamp. As with the REST device snapshot, `stateProvenance` and `lastReportAt` describe [where the values came from](data-and-storage.md#device-state-provenance). Replace the entire metadata map on each update. The first update for a new device includes `device`. A connector rename includes `name` on the update that changes it.
- `mqtt-message`
- `automation-fired`
- `automation-state`
- `data-store-write`
- `data-store-collection-deleted`
- `command-lifecycle` — a command lifecycle transition was durably recorded (admin-only)
- `automation-event` — an automation event was seen on the reserved namespace (admin-only)

The WebSocket layer maps internal event names to public message types at startup rather than hardcoding each event in the server class.

Broadcast visibility is fail-closed. Each mapping carries a server-derived
`BroadcastEnvelope` that decides who may observe an event; the server never
trusts a visibility hint on the payload:

- `public` — every authenticated client. Used for the raw `mqtt-message` feed,
  which is a discovery firehose (its value is seeing topics before anything
  consumes them), so scoping it to already-known devices would defeat its
  purpose. Admins can carve out sensitive topics with private topic filters (see
  below); a message matching one is downgraded to `admin`.
- `admin` — admins only. This is the default for any event without an explicit
  scope, so a new producer leaks nothing until its scope is defined. The
  `data-store-*` events are admin-only today, as is any `mqtt-message` whose
  topic matches a private topic filter.
- `tabs` — non-admins receive it only when they can access one of the listed
  tabs, using the same resolvers as REST authorization. `state-change` resolves
  to the device's exposing tabs and the `automation-*` events resolve to the
  automation's exposing tabs. An empty tab set reaches admins only.

See:

```text
src/websocket/ws-server.ts
frontend/src/lib/ws-client.ts
```

### Private topic filters

These endpoints control which raw MQTT topics are withheld from non-admins on
the live feed. A filter is a standard MQTT topic filter (`+` for one level, `#`
as the last level); a message whose topic matches any filter is broadcast to
admins only.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/mqtt/private-topics` | List the filters. Any authenticated user |
| `POST` | `/api/mqtt/private-topics` | Add a filter such as `{ "pattern": "home/locks/#" }`. Any authenticated user can hide topics. Invalid `+` or `#` placement returns `400` |
| `DELETE` | `/api/mqtt/private-topics/:id` | Remove a filter. Admin only because this can expose data again |

Matching and filter validation live in `src/mqtt/topic-filter.ts` and are used
by both `src/mqtt/private-topic-store.ts` and the request schema so evaluation
and validation never diverge.

## Error shape

Expected API failures use a consistent JSON shape:

```json
{
  "error": "Description",
  "details": {}
}
```

Validation errors include Zod issues in `details`. Unexpected errors are logged server-side and do not expose stack traces in production.

# Project deployment history and safe rollback (F2)

**F2 is accepted and implemented.** [ADR-0028](../adr/0028-project-deployment-history.md) records the decision. For the current workflow, see [Restore a retained version](../how-to/manage-projects.md#restore-a-retained-version).

* [D1](#d1-as-built) added immutable history, bounded retention and preview.
* [D2](#d2-as-built) added the active deployment and activation service. Validation on a Raspberry Pi 5 used `520f259`.
* [D3](#d3-as-built) added restore as a new deployment, the history view and diff. Validation on a Raspberry Pi 5 used `03762cb`.

**Historical baseline.** The design approved on 10 December 2026 describes `458406e` after F1, with migration 025. The inventory and proposal below explain the starting point and design choices. See the as-built sections above for the implementation and [stage boundaries](#stage-boundaries) for acceptance.

## The promise

An operator whose new Logic misbehaves picks a source version that worked and deploys it again, as a **new** deployment. Nothing else moves back in time: not device readings, automation state, Shared State, Data Store records, command evidence, execution history, MQTT credentials, the keyring, Project API publications, keys, grants or the access journal. Nothing runs to "catch up", and no command is sent again.

Only D3 may call this "safe rollback". History and source compare-and-swap alone do not meet the promise.

## Four kinds of revision at the design baseline

They stay separate. Each already has one owner, except the deployment, which F2 adds.

| Axis | What it is | Where it lives now | F2 rule |
|---|---|---|---|
| Authoring revision | Compare-and-swap counter over an automation's source, trigger, package metadata and bindings | `automation_rules.revision`, checked by `If-Match` (ADR-0026) | Kept as the only concurrency guard. Every deployment, including a restore, advances it. It never rewinds. |
| Deployment | An immutable copy of the source and its deployable configuration, with a whole-project fingerprint | Does not exist. `saveAutomationProject` deletes and rewrites the file tree in place | Added in D1. Restoring creates a new deployment from an old one's content. |
| Published API snapshot | An admin's approval of the API manifest, its transitive sources and the compiled handler bundle | `project_api_snapshots`, immutable by trigger; `project_apis.published_snapshot_id` | Never written, moved or relabelled by a deployment or a restore. |
| Runtime and physical history | Device state, automation state, Shared State, Data Store, command records, execution history, API audit, the access journal | Their own tables and files, keyed by automation id or device, never by revision | Never part of a deployment and never restored. |

Three digests already exist and are not the deployment fingerprint: the API `contentHash` (the API import graph only), the package `integrity.document` (a transport checksum over a package document) and the snapshot `bundle_hash`.

## Before F2 (code-path inventory)

### Saving source

All four write paths compile before opening the transaction, then do the compare-and-swap, the write and the revision bump in one synchronous transaction, then re-register synchronously and emit `configuration:invalidated`.

| Route | Before the transaction | In one transaction | After commit (synchronous) |
|---|---|---|---|
| `PUT /api/automations/:id/project` | `requireAutomation("write")`, schema, 404, authority (`assertMayMutateAuthority`), `If-Match`, then `await compileAutomationProject` | `UPDATE … compiled_js, compiled_ui, script_source, ui_source, revision = revision + 1 WHERE id = ? AND revision = ?` (409 on no row), then `saveAutomationProject` (deletes every file row and re-inserts) | `engine.unregister`, re-read, `registerUiRule` if enabled, emit |
| `PUT /api/automations/:id` | The same checks; compile only when a project is sent | Full-row compare-and-swap including trigger and condition | Same |
| `POST /api/automations` | `await compileAutomationProject` | `insertScriptAutomation` (`enabled` from the caller; revision defaults to 1) | `registerUiRule`, emit |
| `POST /api/project-packages/library/:id/install` (F1) | Bindings checked, compile | Bindings checked again, `insertScriptAutomation` with `enabled: false`, metadata with provenance, bindings | No registration, emit |

The only `await` is the compile, between reading the row and the transaction; the revision compare-and-swap covers that gap. Package metadata (`PUT /:id/package-metadata`) and role bindings (`PUT /:id/role-bindings`) advance the same revision but change no compiled code.

`PATCH /:id/toggle` never advances the revision. Enabling takes `If-Match` (required for installed packages), checks the revision and then the binding guard in one transaction, and registers. Disabling goes through `disableAutomation`, which is journaled as the `automation.disable` reduction while the automation has a published API, then unregisters.

### Registration and triggers

- `registerUiRule` builds the engine's `Rule` from the stored row **by value**. A script rule carries `compiled_js` as a string, and nothing reads the database again when it fires.
- `RuleRegistry` is a `Map`. Registering an id that exists replaces it.
- `CronTimerManager.start` stops any timer for the id before scheduling, so one rule never has two timers.
- MQTT, Automation Events, Shared State changes and named triggers each iterate `listRules()` and submit a thunk that closes over that `Rule` object to the `ExecutionGate`.
- **Startup:** `reconcileInterrupted` marks unfinished commands failed, then `loadUiRules` registers every `enabled = 1` row and starts its cron, then MQTT connects. Nothing fires on startup.

### Executions in flight

- The source is fixed when the request is **submitted** to the gate, not when it runs. Each execution gets a fresh isolate with a 32 MB limit, a 5 s synchronous timeout and a 30 s budget for async completion. After that budget, host-side command promises may still settle.
- The gate is in memory. It has a global limit of 10 active executions and 3 queued per rule, coalesces device state per source, and has **no per-rule lock and no cancel or purge by rule**.
- Unregistering or disabling cancels nothing: active executions finish, and queued requests still run the old `Rule`. `CommandService` does not check `enabled`, so for up to the drain budget a just-disabled automation can still command devices its scope allows.

### Physical commands

- No code path re-sends a command. `CommandHistoryStore` never re-dispatches. At startup, unfinished commands become terminal `FAILED` with `failureKind: "interrupted"`. `PendingCommandTracker` is in memory and loses outstanding commands on restart.
- MQTT has no offline queue: `publish` throws while disconnected. Default QoS is 0. A QoS > 0 message already accepted by the broker can still be delivered for up to 30 s, which is broker behaviour, not a replay.

### Runtime state

`automation_state` (keyed by rule id and key, no foreign key), `execution_history`, `command_records` and Shared State are not keyed by revision and survive every source change. The only revision-keyed record is `project_api_snapshots.automation_revision`.

### Custom UI

`GET /:id/ui-module` reads `compiled_ui` on each request and carries no revision or `ETag`. The dashboard fetches it once per mount and does not remount on invalidation. A mounted UI can therefore stay on revision N while Logic runs N+1, and the reverse.

### Project API publication and serving

- **Publish** compiles the current stored source, checks the reviewed `contentHash` and the automation revision, then in one journaled reduction inserts a **new** snapshot, moves `published_snapshot_id`, and revokes grants whose route fingerprint changed.
- **Serving** (`resolve(slug)`) reads only the snapshot and, from `automation_rules`, `enabled`, `authored_unrestricted` and `revision`. It refuses for `unpublished`, `disabled`, `authority-lost`, `publisher-not-admin`, `contract-mismatch` (runtime contract or an unparsable stored manifest) and `integrity` (bundle hash). It never reads current source, so edits, and even removing `api/routes.json`, leave the reviewed API serving.
- **Handlers** run the snapshot bundle in their own isolate and can only read the owning automation's state.
- **Unpublish** and **delete** are journaled and revoke every grant for good. Disable is journaled while published and revokes nothing.

### Access and revocation

- Keys and grants are checked on every request. A grant belongs to an API, a route and a route fingerprint, not to a snapshot.
- Revocation sets `revoked_at` through `withReduction`: the journal entry is fsynced, the change commits, then the commit marker is written. No code clears `revoked_at`.
- After a database restore, the journal is re-applied and machine access is suspended until recovery, which revokes every key and grant.
- Publication itself is not journaled. Restoring an older database can bring back an older `published_snapshot_id`, though not its grants. That is H3 behaviour and is not an F2 path.

### F1 bindings

`automation_role_bindings` is local, server-owned configuration. Changing it advances the revision. `roles.device()` and the enable guard re-check the binding against the live registry on every call, and never substitute a device. `installed_from_digest` records original provenance only.

## Original design

The decision is recorded in [ADR-0028](../adr/0028-project-deployment-history.md). The parts marked **(decision n)** follow the [approved decisions](#decisions-approved-10-december-2026).

### What a deployment contains

A deployment is an immutable row, created in the same transaction that changes the running source. It holds:

- **Source:** the file tree, `logicEntry` and `uiEntry`, exactly as saved. Compiled bundles are not stored: a restore compiles again with the current compiler, and preview shows the result.
- **Deployable configuration:** trigger type, topic and cron expression; trigger condition; package declarations (identity, roles and connectors), when the automation has them. The trigger and condition are one pair.
- **Identity and lineage:** a per-automation `generation` (1, 2, 3 …, unique per automation), the authoring revision it produced, `origin` (`baseline`, `saved`, `installed`, `restored`) and, for a restore, the generation it was copied from. For an installed package it also holds the provenance digest.
- **Who and when:** actor, time and an optional note.
- **Fingerprint:** SHA-256 of the canonical JSON (the codec's `canonicalJson`) of the source and the deployable configuration. It is used to detect identical content and to check, at startup, that the running source matches the active deployment.

It never holds bindings (not even as evidence), state, API slugs, snapshots, clients, keys, grants or journal data, and nothing copies a managed secret, keyring or credential table into it. The source itself is treated as sensitive: authored files can contain credential literals, so history is readable only by those who can read the automation's current source, and is never logged.

**When a deployment is captured.** Every save that changes deployable content creates one, in the same transaction as the save:

- creating a script automation (`created`), installing from the Library (`installed`, with the provenance digest);
- `PUT /:id/project` and `PUT /:id` (`source`);
- `PUT /:id/package-metadata` (`metadata`): package declarations are deployable, and change the fingerprint even when no compiled code changes;
- the migration baseline (`baseline`) and, in D3, restores (`restored`).

Binding changes, enable, disable, renaming and automation state never create one. A save whose content is identical to the newest deployment (for example a rename, or saving unchanged source) creates none: the history records content changes, and an identical entry would only use quota. Form rules have no history.

### One active source

`automation_rules.active_deployment_id` (D2) is the one pointer to the running source. The existing compiled columns and `automation_project_files` become its projection, written in the same transaction as the pointer. No second "active" flag exists anywhere. Nothing lets a client write the pointer directly: it changes only through the activation service.

### Activation service (D2)

Save, restore, install, enable and startup all go through one service:

1. **Validate outside any transaction:** permission and authority; `If-Match`; compile, including the API import graph; the binding guard (for an enabled automation); preview data.
2. **Commit in one short synchronous transaction:**
   - check the revision again;
   - check the bindings again (as F1's enable already does);
   - insert the deployment row;
   - write the projection;
   - move the pointer;
   - advance the revision.
3. **Reconcile after commit, synchronously and idempotently:** unregister, register from the active deployment, emit the invalidation. Registering twice is harmless: the registry replaces the entry and cron stops the old timer.
4. **If registration fails after commit**, the pointer stays at the new deployment, nothing is registered, and the automation reports "active source not running" with the error (decision 3). The failure is a runtime status kept apart from the deployment row, which never changes; there is no automatic rollback and no retry loop. The previous source is never run silently in its place.

A failed compile or a stale revision leaves the active deployment, the projection and the runtime untouched. The [D0 tests](#d0-proof) show the current save path already behaves that way.

### Executions during an activation (decision 6, approved)

- **Running executions finish on the source they started with**, within the existing 5 s and 30 s bounds, and keep their original deployment identity in evidence even if they finish after the next activation. Their commands are allowed. Aeolus does not claim that a command already dispatched can be cancelled or reversed.
- **Superseded queued requests are dropped** on activation, disable and delete. At dequeue the engine checks that the request's `Rule` is still the registered one; if not, the request is dropped and logged as superseded. This closes the seam the D0 test pins.
- **The next trigger after commit runs the new source.** Nothing runs to catch up for triggers that arrived during the swap.
- **Restoring an enabled automation drains first by default.** The automation stops taking new work, the restore waits until it has no running executions, then the restored source starts. Two versions never overlap in this mode. If draining does not finish within a stated timeout, or fails, the restore is refused with that reason and the automation is left in a state the response names; it is never silently overlapped.
- **Evidence (D2):** execution history and command records gain a nullable deployment generation. Existing records keep `NULL`. The generation comes from the `Rule` the execution started with, so an old in-flight execution keeps its own.
### Restart recovery (D2)

- A crash leaves either the old state (revision, projection and pointer) or the new one, because they commit together.
- At startup, `loadUiRules` registers each enabled automation from its active deployment. It first checks the projection's fingerprint against the deployment's. If they differ (for example after a manual database edit), it does not register the automation and reports why.
- Startup does not fire, replay queued requests or resume commands. `reconcileInterrupted` already closes unfinished commands. Cron timers start once, on their schedule.

### Restore (D3)

Restore is a new deployment with `origin: "restored"`, built from an old deployment's content and committed through the activation service. It is never a database restore.

1. **Preview** (pure, no side effects) shows:
   - the source diff;
   - trigger changes;
   - roles added or removed, and whether current bindings satisfy the restored roles;
   - the compile result;
   - the API impact: what keeps serving, whether the restored API differs from the published snapshot, and that republishing is a separate admin action that revokes grants whose route changed;
   - the number of running executions.

   It returns the revision it was based on.
2. **Restore** requires that revision as `If-Match`. If anything changed since the preview, it gets `409` and nothing is restored.
3. **Triggers and bindings** (decision 2, approved):
   - source and package declarations come from the old deployment;
   - by default the current trigger and condition are kept, as a pair; the operator can choose the historical pair instead, and the preview shows both;
   - bindings are never taken from history;
   - a role the restored version no longer declares has its binding removed;
   - a role it adds starts unbound;
   - for an enabled automation, an unusable required role refuses the restore (`409 bindings-incomplete`), unless the operator restores it disabled.
4. **Project API:** nothing changes. Callers keep getting the published snapshot, subject to its live checks. A restore never publishes, even when the restored API matches an earlier snapshot, and never revives a grant, key, client or slug.
5. **Installed packages:** provenance is unchanged, and a restore needs the same authority as an edit.

### Permissions (decision 4, approved)

| Action | Who |
|---|---|
| List deployments (metadata) | Read on the automation |
| Read a deployment's source | The same as `GET /:id/project` today: read on the automation |
| Preview, restore, pin, note | Write on the automation, with the existing rule that a non-admin cannot change an admin-authored automation |
| Public demo | Refused, as for packages |

### Retention (decision 5, approved)

Limits: **25 deployments and 8 MiB per automation, 128 MiB across the installation.** Bytes are the stored content size. Every deployment counts, including protected ones.

**Protected deployments** are never pruned: each automation's active deployment, its newest deployment (the same one while Save is immediately active), and every pinned deployment.

**Capture** inserts the new deployment and then, in the same transaction:

1. while the automation is over its count or byte limit, deletes its oldest unprotected deployment (lowest generation);
2. while the installation is over its byte limit, deletes the oldest unprotected deployment of any automation (ordered by creation time, then automation id, then generation);
3. if a limit is still exceeded because only protected deployments remain, refuses with `409` (`details.reason: "history-full"`, the limit, and what is protected). The transaction rolls back: the save does not happen, and nothing is pruned.

A save can therefore be refused over quota. Aeolus does not promise that saves always succeed when protected history fills the space.

**Pinning** keeps room for the next save. A pin is refused (`409`, `details.reason: "pin-limit"`) if, with it, an automation would have more than 24 pinned deployments, its pinned bytes would leave less than 1 MiB under its byte limit, or the installation's protected bytes would leave less than 1 MiB under the installation limit. Unpinning always works. Pinning does not advance the authoring revision.
### Audit

The deployment rows are the record: actor, time, origin, lineage, note and outcome. They are also logged at info. There is no new audit system, and Project API audit is not used for source events.

## Invariants

Every D1–D3 change must keep these, and each has a named test.

1. **One active source:** what runs is the active deployment. The UI and Logic of a mounted automation come from the same generation once D2 lands.
2. **The authoring revision only moves forward.** Every deployment, including a restore, advances it, so stale editors, previews and F1 activation reviews get `409`.
3. **A deployment never touches publication:** it never writes `project_api_snapshots`, moves `published_snapshot_id`, or changes `project_apis`, `api_clients`, `api_credentials`, `api_grants`, `machine_access_state` or the journal.
4. **No runtime or physical record is restored or deleted** by a deployment.
5. **Nothing is replayed:** no fire on activation, restore or restart, no queued request across an activation, and no command re-sent.
6. **No device is chosen by history:** bindings are always the current local ones, checked live.
7. **Authority never grows:** a restore needs the same permission as an edit and does not change `authored_unrestricted`, `owner_tab_id` or `enabled`. Disabling keeps its current path.
8. **Storage is bounded:** history has a count and byte limit per automation, and pruning is synchronous.

## D0 proof

`src/__integration__/f2-d0-baseline.integration.test.ts` (4 tests, real isolated-vm, no product change) runs through the real automation routes, publication and access stores, exposed router and handler sandbox:

1. **A published API holds through edits.** It serves its snapshot through a handler edit, through removing `api/routes.json`, and through re-saving the original source, which is today's only rollback. A grant revoked along the way stays revoked. The snapshot rows are byte-for-byte unchanged and the pointer does not move. The revision goes 1, 2, 3, 4 even when the content returns to version 1. Republishing creates a new snapshot and still restores no grant.
2. **Re-saving keeps one rule and one timer.** Re-saving an enabled cron automation three times leaves one registered rule and one timer. A restarted engine registers it once, on the last saved source, with no execution and no command record.
3. **An execution finishes on its source.** One that started on N finishes on N while the rule is replaced by M, and the next trigger runs M.
4. **The seam D2 closed.** Before D2, a request queued before the swap, or before unregistering, still ran N. D2 rewrote this test to pin the new behaviour: the queued request is dropped, and only the running execution finishes on N.

Earlier proofs this design relies on:

- the snapshot keeps serving through edits, restarts and in-flight requests (`project-api-publication.integration.test.ts`, `project-api-exposed.integration.test.ts`);
- republishing restores no grant (`project-api-exposed.integration.test.ts`);
- revocations survive a crash and a restore (`access-journal-crash.integration.test.ts`, `access/service.test.ts`);
- interrupted commands are closed, never replayed (`command-history-store` tests).

## D1 as built

**Migration 026** (`src/db/migrations/026-project-deployments.ts`) adds `project_deployments`:

- one row per deployment: `generation` (unique per automation), `origin`, the `authoring_revision` its save produced, `fingerprint`, the canonical `content` and its byte size, `pinned`, `restored_from_generation` (for D3), `provenance_digest` (installed packages), who and when;
- removed with the automation (`ON DELETE CASCADE`);
- immutable by trigger: only `pinned` may change;
- **baseline:** every script automation gets generation 1, `origin: "baseline"`, from what it stores now, with its current revision and, for an F1 installation, its provenance digest. Nothing else is invented. Form rules get none. The baseline is written whatever the limits; they apply from the next save. Running it again adds nothing. If any baseline cannot be read, the whole migration rolls back and the database stays at 025.

**Content** (`src/project-deployments/deployment-content.ts`) is format 1: the file tree sorted by path, the entries, the trigger columns and condition as stored, and the package declarations, encoded as canonical JSON. The fingerprint is its SHA-256. Automations without a stored project are read as the editor projects them. A test pins one format-1 fingerprint, so the encoding cannot drift.

**Capture** (`src/project-deployments/deployment-store.ts`) runs inside the save's own transaction, after the save has written, and reads back what is stored. It is wired into create, install, `PUT /:id/project`, `PUT /:id` and `PUT /:id/package-metadata`. It creates a deployment only when the fingerprint differs from the newest one. So after every capture the newest deployment matches what is stored, and each deployment's `authoring_revision` is the revision its save produced. Binding, enable, disable and rename saves advance the revision as before but add no deployment. Save behaviour is otherwise unchanged: what is saved runs, as before.

**Retention and pinning** are as specified in "Retention". A quota refusal is a `409 history-full` thrown inside the save's transaction, so the save's writes and any pruning roll back together, and the engine, the compiled source and every event are untouched.

**Routes** (`src/api/routes/deployment.routes.ts`): list, read, pin and preview, as in the [API reference](../reference/api.md#deployment-history). Preview compiles the historical source with today's compiler (at most two at a time) and writes nothing. Its bindings view uses `RoleBindings.evaluate`, which applies the F1 rule to the current bindings against the historical roles.

**Tests:**

- `deployment-content.test.ts` (5): canonical encoding, the pinned fingerprint, projection of legacy automations, declarations and conditions, and refusal of another format.
- `deployment-store.test.ts` (14): transaction-only capture, deduplication, count, byte and installation pruning in their deterministic orders, quota refusal rolling back the save and its pruning, pin limits that always leave room (counting the unpinned newest deployment as protected), original provenance kept on later deployments, immutability and cascade.
- `026-project-deployments.test.ts` (5): a fresh database; an upgrade from 025 with a project, a legacy automation with a condition, an F1 installation with a binding, a form rule, automation state and a published API with a grant, leaving every other row byte-for-byte unchanged and the API serving; repeat runs; the first save after upgrade; and an atomic failure.
- `project-deployments.integration.test.ts` (10), through the real routes:
  - every capture path, and none for renames, bindings, enablement or refused saves;
  - coherence after each step;
  - installation provenance, kept through later source and metadata edits; form rules and delete;
  - quota refusal changing nothing (rows, files, compiled source, registration, events) and then succeeding after an unpin;
  - pin limits;
  - read permission and no caching;
  - pure preview, including the historical trigger pair reproducing a generation exactly;
  - a version that no longer compiles;
  - roles and bindings, and the API against the published snapshot, which nothing moves;
  - the public demo.

**Not in D1:** the active pointer, the activation service, dropping superseded queued requests, the drain, deployment identity in evidence, running executions in preview, and restore. Those are D2 and D3.

## D2 as built

**Migration 027** (`src/db/migrations/027-active-deployments.ts`):

- adds `automation_rules.active_deployment_id`, and a nullable `deployment_generation` on `execution_history` and `command_records`;
- `project_deployments_active_kept` refuses to delete a deployment that is some automation's active one; `automation_rules_clear_active_before_delete` clears the pointer before an automation is deleted, so its history still cascades;
- points each script automation at its newest deployment, which migration 026 made equal to what it stores. Form rules get none, older evidence stays `NULL`, nothing else changes, and running it again moves no pointer.

**The activation service** (`src/project-deployments/activation-service.ts`) is the one place that decides what runs. The [automation runtime](../../src/bootstrap/automation-runtime.ts) creates one instance. The [entry point](../../src/index.ts) passes it to startup and the routes so they see the same runtime status.

- `commit` runs inside the save's transaction, after the route has written the projection. It records the deployment (the D1 capture, quota and all) and moves the pointer to it before retention runs, so the version it replaces is no longer protected as active. Pointer and projection commit together or not at all. The route keeps its existing checks (permission, revision, compile, bindings) before and inside that transaction.
- `reconcile` runs after the commit. It unregisters the automation, which also stops its timer and drops its queued requests, and checks the stored projection's fingerprint against the active deployment. It then registers that deployment with its generation and confirms the engine holds the rule and, for cron, a running timer. A failure leaves nothing registered and a `not-running` status with a reason and message (decision 3). No older source runs and nothing retries. The status is in memory, kept apart from the deployment rows, and recomputed at the next reconcile or restart.
- `startup` reconciles every automation without firing or replaying anything. It adopts a pointer only when that is unambiguous. A script automation with no history at all (an older binary, a direct write) gets a `baseline` deployment of what it stores, created by `startup`. One whose stored source equals its newest deployment points at that deployment. Anything else keeps no pointer and fails closed as `no-active-deployment`.
- `drain` is for D3's restore and has no route yet. It stops the automation taking new work, drops its queued requests, and waits for running executions, by default 40 s and at most 120 s. It returns `drain-timeout` with the number still running rather than hiding it. Intake stays stopped until the next reconcile or `resume`.
- With no deployment store (a test composition) or no migration 027, it registers what is stored, as before D2.

Startup, creation, F1 install (recorded, then `stopped` because installs are disabled), `PUT /:id/project`, `PUT /:id` and `PUT /:id/package-metadata` all use this service. The [lifecycle service](../../src/api/automations/lifecycle.ts) calls `reconcile` after a toggle or deletion. The [automation routes](../../src/api/routes/automation.routes.ts) return the resulting `runtime` on create, update and toggle. The [list query](../../src/api/automations/queries.ts) and deployment history report `activeGeneration` and `runtime`. In history, `current` marks the active deployment.

**Queued and running work.** `ExecutionGate.purge` drops a rule's queued requests when it is unregistered. At dequeue the gate also checks that the request's `Rule` object is still the registered one, and drops it if not. A dropped request settles its caller with "Superseded" and is logged, never run on the replaced source and never replayed. Running executions are not touched. Each registered `Rule` carries `deploymentGeneration`, which the execution context, the execution log and command records take from the rule the execution started with. An execution that finishes after the next activation therefore keeps its own generation.

**F2-T1.** `AutomationScopeResolver.exists` reports whether the automation still exists. `CommandService.checkScope` refuses every action type for a deleted automation, including connector actions and custom handlers, before any handler runs or any command record is made. The sandbox checks the same thing at each host write, so an execution still running after a delete is refused automation state, Shared State, Data Store collections and buckets, `events.emit` and outbound HTTP.

**F2-T2.** The delete transaction now removes the automation's state rows (`AutomationStateStore.deleteRows`). After the commit, `forgetDeleted` drops its cache and refuses any later write for that id in this process. No execution survives a restart, so nothing can recreate the state afterwards.

**UI coherence.** `GET /:id/ui-module` sends the active generation in `X-Aeolus-Deployment-Generation`. With `?generation=` it answers `409 generation-changed` once another generation is active. It reads the module and the generation together, synchronously, so no activation falls between them. The automation pane passes the listed `activeGeneration` and remounts the sandbox host, with a fresh error boundary, when it changes.

**Tests:**

- `activation-service.test.ts` (18), with a real engine and a sandbox that records which compiled source ran:
  - registration with the generation, and pointer moves on deployable saves only;
  - stopped and deleted automations;
  - each `not-running` reason, with no fallback;
  - registration failure, with its cause;
  - a schedule that did not start;
  - form rules, and compositions without history;
  - queued requests dropped on a swap;
  - startup on a mixed installation, with pointer adoption and on a pre-027 schema;
  - the drain: success, idle, unknown, timeout, and the default, clamped and negative limits.
- `027-active-deployments.test.ts` (5): a fresh database; an upgrade from 026 with history and evidence that changes nothing else; repeat runs that move no pointer; both triggers.
- `deployment-store.test.ts` (3 more): activation before retention, and an active deployment that is not the newest is never pruned, per automation or across the installation.
- `execution-gate.test.ts` (3 more): purge, the dequeue check, and idle waits.
- Unit tests for the `CommandService` refusal of a deleted automation, the state tombstone, and generation stamping in the execution log and command records, including older records and pre-027 schemas.
- `f2-d2-activation.integration.test.ts` (5), through the real routes:
  - pointer, stored source and registered generation coherent after every path;
  - installation;
  - retention never pruning the active deployment;
  - `ui-module` generation handling;
  - a restart that fails closed, visibly, on a mismatch, as enabling does, with no deployment rewritten.
- `f2-d2-runtime.integration.test.ts` (3), in a real isolate behind the real routes, against a simulated actuator that records each command and can hold one open:
  - a swap, a disable and a delete each drop the queued trigger;
  - executions and commands record generations 1 then 2;
  - a restart sends nothing;
  - an execution still running when its automation is deleted reaches the actuator with nothing more, publishes nothing, and writes no state.
- `sandbox-deleted-automation.integration.test.ts` (2), in a real isolate: Shared State, Data Store, events, HTTP and state writes all pass while the automation exists, and are all refused after it is deleted mid-execution.
- `f2-d2-activation-crash.integration.test.ts` (5): a create, a source save and a metadata save, each killed with `SIGKILL` in a child process inside the save's transaction and between commit and reconcile, then a fresh start. Each restart is coherent: the pointer names a deployment equal to what is stored, and startup runs that generation.
- `useSandboxedComponent.test.tsx` (3) and an `AutomationPane` test: the module request names the generation, a new generation rebuilds the frame, a `409` is reported as a changed UI, and the pane remounts on a new generation.

`scripts/h6/pi-validation.mjs` now runs these suites on the ARM64 image as well (see [Validate Aeolus on a Raspberry Pi](../how-to/validate-on-raspberry-pi.md)).

**Raspberry Pi validation (passed).** The native H6 run at `520f259` was on a Raspberry Pi 5 (ARM64, 16 GB RAM, Debian Bookworm, Node 24.20.0).

- All 52 checks passed.
- 85 of 85 security and deployment test files passed, including the D2 activation, crash-point, runtime and deleted-automation suites. One test unrelated to D2, which applies only to Windows development, was skipped.
- The H5 drill passed 85 of 85.
- Package compile: 21.1 ms for a typical project (warm), 61.9 ms near the size limits, and 105.5 ms for two near-limit compiles at once.
- Project API p95 latency was 30 ms, and a fresh start took 1.2 s.

**Accepted** at `520f259`.

**Not in D2:** restore and its preview of running executions, a drain route, the Deployment History UI, and the Playwright and restore-time actuator tests. Those are D3.

## D3 as built

**Restore** is `POST /api/automations/:id/deployments/:generation/restore` (`src/api/routes/deployment.routes.ts`). It takes the previewed revision as `If-Match` and a body of `{ trigger?, note?, disable?, drainTimeoutMs? }`. Its steps are:

1. **Check without holding anything.** The route checks write permission and the edit rule, refuses a non-project automation, and requires `If-Match` (`428` without it, `409 revision-changed` when stale). It refuses a version identical to what runs (`409 already-current`), and an installed package without declarations (`409 declarations-required`).
2. **Take the restore lease.** From here until the restore ends, every other activation of the automation is refused with `409 restore-in-progress`: a source, trigger or metadata save, an enable or disable, and a second restore. A reconcile from any other path registers nothing while the lease is held.
3. **Compile and check bindings.** The candidate is compiled with today's compiler (`422 compile-failed`, sharing the preview's concurrency limit). For an automation that will run enabled, current bindings must fill every required role of the restored version (`409 bindings-incomplete`), unless `disable: true` restores it disabled. These refusals happen before the drain, so the runtime is untouched.
4. **Drain.** An enabled automation stops taking new work, its queued requests are dropped, and the restore waits for running executions: 40 s by default, at most 120 s. Its status meanwhile is `paused` with reason `restoring` and the number still running. A drain that runs out of time is refused with `409 drain-timeout`, giving `running` and `timeoutMs`.
5. **Commit in one transaction.** The route checks the revision and the bindings again. It then writes:
   - the projection: compiled columns, files and entries;
   - the trigger and condition columns: the current pair by default, the historical pair with `trigger: "historical"`;
   - the package declarations, keeping `installed_from_digest`;
   - `enabled = 0` with `disable`;
   - one advance of the revision.

   Bindings of roles the restored version no longer declares are removed. Every other binding is kept as it is, and a role it adds starts unbound. The lease records the deployment with `origin: "restored"`, `restored_from_generation` and the note, and makes it active. The stored content must equal the previewed candidate, or the transaction rolls back.
6. **Release.** Ending the lease reconciles. If the restore committed, the restored generation registers. After any refusal from the drain onwards, the current generation registers again, so no paused state outlives a restore. Every refusal's `details.runtime` says what is running afterwards. The lease is in memory, so a crash releases it, and startup reconciles the active deployment.

Running executions finish on their own version, and their commands stand. A trigger that arrives during the drain is not run then or later. Two versions never run at once. A restore writes no state, Shared State, Data Store record, execution or command record. It never touches a Project API snapshot, the published pointer, a client, key, grant, machine-access state or the journal. A restored API that differs from the published snapshot only changes what callers get once an admin publishes again.

There is no option to skip the drain. Neither the design nor the approved scope asked for overlap, and leaving it out keeps "two versions never run at once" unconditional.

**Migration 028** (`src/db/migrations/028-deployment-notes.ts`) adds `project_deployments.note`. It holds at most 500 characters and is written once with a restore. The immutability trigger is recreated to cover it, so only `pinned` may change. Existing rows get `NULL`.

**Preview** now also returns `running`, `runtime` and `restoring`, so the operator sees how many executions a restore would wait for.

**The Deployment History UI** (`frontend/src/components/deployments/DeploymentHistoryDialog.tsx`) opens from **History** in a script automation's pane. When the automation's active source is not running, the pane also shows that notice with a link to the history. The dialog shows:

- every version with its origin, lineage, note, author and pin, and which one is active;
- the runtime and the retention usage;
- a review of an earlier version: what a restore keeps, compile problems, running executions, the trigger choice (shown when the pairs differ), roles added and removed, binding problems with the option to restore disabled, and the published-API notice;
- a line diff of each changed file (`frontend/src/lib/line-diff.ts`; above about two million table cells it says the file is too large to compare);
- a note, and the restore button.

Refusals are shown in plain words with what runs afterwards, and a stale preview is loaded again rather than retried. The activity feed now shows a failed execution's reason even when no action failed.

**Tests:**

- `activation-service.test.ts` (6 more):
  - the lease drains, commits and registers with nothing overlapping;
  - it refuses every other activation while held;
  - a drain timeout, a refusal inside the transaction, and release before draining each leave the current version running;
  - a disabled automation needs no drain;
  - an automation deleted while held is forgotten.
- `028-deployment-notes.test.ts` (3) and `deployment-store.test.ts` (1 more): the note column's bounds, immutability and repeat runs, and the note and lineage in history.
- `f2-d3-restore.integration.test.ts` (9), through the real routes:
  - a forward restore with the current trigger pair, then the historical one;
  - every table a restore may not write stays byte for byte the same: state, Shared State, Data Store, evidence, snapshots, clients, keys, grants and machine access;
  - `If-Match`, and a stale preview;
  - each refusal (`already-current`, `compile-failed`, unknown generation, bad bodies, `not-a-project`) and over quota, each leaving the current version running;
  - bindings kept, undeclared roles removed, an absent pump refused for an enabled restore and allowed disabled, with no other pump chosen;
  - a published API, its revoked grant and keys unchanged and still serving;
  - two restores from one preview, and a restore racing a save: exactly one commits;
  - the edit rule for a non-admin, including read-only refusal and no widened authority;
  - the public demo.
- `f2-d3-restore-runtime.integration.test.ts` (2), in a real isolate against a simulated actuator:
  - a restore during a running two-step sequence waits for the sequence to finish on its own version;
  - meanwhile a save, a metadata change, a disable, an enable and a second restore are each refused;
  - a trigger during the drain never runs, and nothing is re-sent or caught up;
  - a drain timeout is refused with the current version running again.
- `f2-d2-activation-crash.integration.test.ts` (2 more): a restore killed with `SIGKILL` after its drain, inside its transaction, or after its commit. Each restart is coherent and runs either the current or the restored generation, with nothing left paused.
- Frontend: `DeploymentHistoryDialog.test.tsx` (5), `line-diff.test.ts` (4, one a property test), and pane and activity feed tests.
- `e2e/deployment-history.spec.ts` (1, Playwright on the disposable stack): edit the project in the browser and break it, see the failure, open the history, review version 1 and its diff, restore it with a note, see version 3 running, and confirm the published API serves the same snapshot to the same key.

During development each restore guard was disabled in turn: the commit refusal, the toggle refusal, the held reconcile, and the resume after a failed drain. Each made tests fail.

The review asked for one wording correction, made in `03762cb`. The restore notice now says that bindings are kept for roles the restored version still declares, that bindings for roles it no longer declares are removed, and that no device is assigned automatically.

**Raspberry Pi validation (passed).** The native H6 run at `03762cb` (report `test-results/h6/8ec7ae4f/report.md`) was on a Raspberry Pi 5:

- All 52 checks passed.
- 88 of 88 security and deployment test files passed: 1,466 tests, including the D3 restore, restore-runtime and restore crash-point suites. One test unrelated to D3, which applies only to Windows development, was skipped.
- The H5 drill passed 85 of 85.
- `vcgencmd get_throttled` reported `0x0`.
- The existing Aeolus containers and volumes were left untouched.

**Accepted** at `03762cb`. With D3, F2 is complete.

## Integration test proposal

Each row maps the programme's acceptance table to the stage that proves it.

| Scenario | Proof | Stage |
|---|---|---|
| History is captured without changing behaviour | Every save, install and create writes exactly one deployment in the same transaction. A refused save (stale revision, compile error, invalid API) writes none and leaves the runtime untouched. | D1 |
| Upgrade of a real database | A copy of a representative database with script, form and legacy rules, and published APIs with grants: after migration each script automation has one `baseline` deployment, form rules have none, every API serves as before, no rule is registered differently, and no execution or command happens. A repeated run changes nothing. | D1 |
| Retention | At the count and byte limits the oldest unpinned deployments go. Active and pinned ones stay. The total stays within the cap after many saves. | D1 |
| Preview is pure | Preview writes no row, advances no revision, registers nothing and emits nothing. It reports compile errors, the diff, trigger, role and API impact. Running executions are added with the drain in D2. | D1 |
| Concurrent restores and edits | Two restores from the same preview: one commits, the other gets `409`, and exactly one new generation exists. A restore against an editor's save: one wins and no work is lost silently. | D2/D3 |
| Broken candidate | A compile error, invalid API import graph or failed binding guard leaves the active deployment, projection, registration and timer exactly as they were. | D2 |
| Crash points (child process, `SIGKILL`) | A kill after compile, after commit, and between commit and registration. Each restart gives one deterministic active generation, one rule, at most one timer, a projection matching its fingerprint, no execution on startup and no command record. | D2 |
| Registration fails after commit | Stub registration to throw. The pointer stays at the new deployment, nothing runs, the status is reported, and the old source does not run. | D2 |
| In-flight and queued work | Running N finishes on N. Queued requests submitted before the swap are dropped. The next trigger runs M. No execution runs N's Logic with M's UI or API. The "disable first" path waits until the rule has no running executions. | D2 |
| UI coherence | After an activation the mounted UI remounts on the new generation. `ui-module` carries the generation and rejects or labels a stale fetch. | D2 |
| A published API through a restore | The snapshot is unchanged and serving. The restore does not publish. A grant revoked before the restore stays revoked. Republishing is separate, and revokes changed routes through the journal. | D3 |
| A revoked key with old source restored | The key stays revoked, the journal epoch only grows, and restore of the database copy still suspends machine access. | D3 |
| Historic binding to an absent pump | Restoring an enabled automation whose current binding is unusable is refused. Restoring disabled works. No other pump is chosen. A role that the restored version adds starts unbound. | D3 |
| Runtime history is untouched | Automation state, Shared State, Data Store, execution history and command records are byte-for-byte unchanged by a restore. | D3 |
| Physical side effects | With a simulated actuator: restoring a version during an active sequence never re-sends an earlier command and never sends one to catch up. | D3 |
| End to end | Playwright: edit, break, see the failure, open history, preview, restore with a note, see the restored source running, and confirm the published API is unchanged. | D3 |
| Raspberry Pi | The crash-point and activation tests on ARM64, with the deferred F1 compile benchmark in the same run. | D2/D3 |

## Decisions (approved 10 December 2026)

1. **Save stays immediately active.** Every source or configuration save that changes deployable content is a deployment. F2 v1 has no separate draft and deploy workflow.
2. **Restore** brings back source and package declarations. It keeps the current trigger and condition as a pair by default, with an explicit option to restore the historical pair. Historical bindings are never restored, and deployments do not store binding values.
3. **Registration failure fails closed.** The automation shows "active source not running", with no automatic rollback and no retry loop. The failure status is kept apart from the immutable deployment content.
4. **History follows source-read permission.** Historic source is treated as potentially sensitive.
5. **Retention:** 25 deployments and 8 MiB per automation, 128 MiB per installation. Active and pinned deployments count and cannot be pruned. Pruning is deterministic, and saves are refused explicitly when protected history leaves no room.
6. **Executions:** running ones finish on their original source; superseded queued requests are dropped on activation, disable and delete. Restoring an enabled automation drains current executions first by default, with no overlap; a timeout or failure is explicit.
7. **Deleting an automation deletes its history.**
8. **Deployment identity in evidence:** nullable generation fields on execution history and command records (D2). An old in-flight execution keeps its original identity.
9. **Creation, F1 installation and the migration baseline are deployments.**

Corrections approved for D1:

- Package metadata changes are captured as deployments. Binding-only and enable or disable changes are not. Revisions, generations and the active projection stay coherent: after every capture, the newest deployment's fingerprint equals the fingerprint of what is stored.
- Pinning and retention are consistent, including quota exhaustion and atomic failure (see "Retention").

## Tracked issues outside F2

Found during D0. They are present behaviour, not caused by F2, and each is tracked on its own.

| Id | Issue | Gate |
|---|---|---|
| F2-T1 | After an automation is deleted, `EMPTY_SCOPED` refuses device, publish and webhook actions, but `CommandService.checkScope` lets other action types through. | Fixed in D2 (see [D2 as built](#d2-as-built)) |
| F2-T2 | `stateStore.deleteAll` runs outside the delete transaction and `automation_state` has no foreign key, so an in-flight `state.set` can recreate state for a deleted automation. | Fixed in D2 (see [D2 as built](#d2-as-built)) |
| F2-T3 | A Project API grant's route fingerprint covers method, path, handler name and response schema, not handler code, so republishing changed handler code keeps existing grants (ADR-0027 behaviour). | Separate security review. F2 never republishes. |
## Stage boundaries

- **D1 (accepted):** migration 026 (deployments, no pointer yet), capture on every deployable save (create, install, source, trigger and package metadata), baseline backfill, list, read, pin and pure preview, bounded retention. Save semantics are unchanged, and nothing is called staged deployment or rollback.
- **D2 (accepted at `520f259`, validated on a Raspberry Pi 5):**
  - the active pointer and the activation service used by every path;
  - queued-request dropping;
  - the startup fingerprint check and the failure state;
  - the generation in execution history and command records;
  - fixes for F2-T1 and F2-T2, before D2 lifecycle safety is accepted;
  - UI coherence;
  - crash-point tests and an ARM64 run.
- **D3 (accepted at `03762cb`, validated on a Raspberry Pi 5):** restore with preview and note, the Deployment History UI with diff and warnings, integration, Playwright and simulated-actuator tests. See [D3 as built](#d3-as-built).

F2 is accepted and complete.

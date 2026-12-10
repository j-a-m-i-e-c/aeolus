# Project deployment history and safe rollback (F2)

Status: **D0 design proof, for review.** Nothing in this document is implemented. D0 adds no migration, route or product code: only this design, [ADR-0028](../adr/0028-project-deployment-history.md) (Proposed) and characterization tests in `src/__integration__/f2-d0-baseline.integration.test.ts`. D1–D3 need approval first.

Baseline: `main` at `458406e` (F1 accepted). Latest migration: 025. Planning reference: the v3 programme, F2 (`docs/temp/AEOLUS_FIVE_PLATFORM_FEATURES_V3_COMBINED_2026-12-07.md`). Where that document's pseudocode differs from the code, the code and this document are authoritative.

## The promise

An operator whose new Logic misbehaves picks a source version that worked and deploys it again, as a **new** deployment. Nothing else moves back in time: not device readings, automation state, Shared State, Data Store records, command evidence, execution history, MQTT credentials, the keyring, Project API publications, keys, grants or the access journal. Nothing runs to "catch up", and no command is sent again.

Only D3 may call this "safe rollback". History and source compare-and-swap alone do not meet the promise.

## Four kinds of revision

They stay separate. Each already has one owner, except the deployment, which F2 adds.

| Axis | What it is | Where it lives now | F2 rule |
|---|---|---|---|
| Authoring revision | Compare-and-swap counter over an automation's source, trigger, package metadata and bindings | `automation_rules.revision`, checked by `If-Match` (ADR-0026) | Kept as the only concurrency guard. Every deployment, including a restore, advances it. It never rewinds. |
| Deployment | An immutable copy of the source and its deployable configuration, with a whole-project fingerprint | Does not exist. `saveAutomationProject` deletes and rewrites the file tree in place | Added in D1. Restoring creates a new deployment from an old one's content. |
| Published API snapshot | An admin's approval of the API manifest, its transitive sources and the compiled handler bundle | `project_api_snapshots`, immutable by trigger; `project_apis.published_snapshot_id` | Never written, moved or relabelled by a deployment or a restore. |
| Runtime and physical history | Device state, automation state, Shared State, Data Store, command records, execution history, API audit, the access journal | Their own tables and files, keyed by automation id or device, never by revision | Never part of a deployment and never restored. |

Three digests already exist and are not the deployment fingerprint: the API `contentHash` (the API import graph only), the package `integrity.document` (a transport checksum over a package document) and the snapshot `bundle_hash`.

## How it works today (code-path inventory)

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

## Proposed design

The decision is recorded in [ADR-0028](../adr/0028-project-deployment-history.md). The parts marked **(decision n)** depend on the [decisions below](#decisions-needing-approval).

### What a deployment contains

A deployment is an immutable row, created in the same transaction that changes the running source. It holds:

- **Source:** the file tree, `logicEntry` and `uiEntry`, exactly as saved. Compiled bundles are not stored: a restore compiles again with the current compiler, and preview shows the result.
- **Deployable configuration:** trigger type, topic and cron expression; trigger condition; package declarations (identity, roles and connectors), when the automation has them.
- **Identity and lineage:** a per-automation `generation` (1, 2, 3 …, unique per automation), the authoring revision it produced, `origin` (`baseline`, `saved`, `installed`, `restored`) and, for a restore, the generation it was copied from. For an installed package it also holds the provenance digest.
- **Who and when:** actor, time and an optional note.
- **Fingerprint:** SHA-256 of the canonical JSON (the codec's `canonicalJson`) of the source and the deployable configuration. It is used to detect identical content and to check, at startup, that the running source matches the active deployment.

It never holds bindings, state, secrets, API slugs, snapshots, clients, keys, grants or any journal data. Bindings at the time of a deployment may be recorded as read-only evidence (decision 2), and are never restored from it.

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
4. **If registration fails after commit**, the pointer stays at the new deployment, nothing is registered, and the automation reports "active source not running" with the error (decision 3). The previous source is never run silently in its place.

A failed compile or a stale revision leaves the active deployment, the projection and the runtime untouched. The [D0 tests](#d0-proof) show the current save path already behaves that way.

### Executions during an activation (decision 6)

The proposed contract:

- **Running executions finish on the source they started with**, within the existing 5 s and 30 s bounds. Their commands are allowed. Refusing a later command in a sequence could leave equipment half-way (a valve opened and never closed), which is worse than letting a bounded execution finish.
- **Queued requests do not survive an activation, a disable or a delete.** At dequeue the engine checks that the request's `Rule` is still the registered one. If it is not, the request is dropped and logged as superseded. This closes the seam the D0 test pins: today a request queued before a swap runs the old source.
- **The next trigger after commit runs the new source.** Nothing runs to catch up for triggers that arrived during the swap.
- **Evidence (D2, optional):** the execution context carries the deployment generation, so execution history and command evidence can say which source issued a command.
- **For equipment that must not overlap two versions**, restore offers "disable first". It disables, waits until the rule has no running executions (the engine reports a per-rule active count), then activates disabled or re-enables.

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
3. **Triggers and bindings** (decision 2):
   - the operator chooses between the restored trigger and the current one, and the preview shows both;
   - bindings are never taken from history;
   - a role the restored version no longer declares has its binding removed;
   - a role it adds starts unbound;
   - for an enabled automation, an unusable required role refuses the restore (`409 bindings-incomplete`), unless the operator restores it disabled.
4. **Project API:** nothing changes. Callers keep getting the published snapshot, subject to its live checks. A restore never publishes, even when the restored API matches an earlier snapshot, and never revives a grant, key, client or slug.
5. **Installed packages:** provenance is unchanged, and a restore needs the same authority as an edit.

### Permissions (decision 4)

| Action | Who |
|---|---|
| List deployments (metadata) | Read on the automation |
| Read a deployment's source | The same as `GET /:id/project` today: read on the automation |
| Preview, restore, pin, note | Write on the automation, with the existing rule that a non-admin cannot change an admin-authored automation |
| Public demo | Refused, as for packages |

### Retention (decision 5)

Each automation keeps its active deployment, any pinned deployments, and the most recent ones up to a count and a byte cap. The oldest unpinned deployments go first. Pruning runs inside the deployment transaction, so there is no background job. The active deployment is never pruned. Deleting an automation deletes its history (decision 7).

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
4. **The seam D2 must close.** A request queued before the swap, or before unregistering, still runs N. This test is expected to change in D2.

Earlier proofs this design relies on:

- the snapshot keeps serving through edits, restarts and in-flight requests (`project-api-publication.integration.test.ts`, `project-api-exposed.integration.test.ts`);
- republishing restores no grant (`project-api-exposed.integration.test.ts`);
- revocations survive a crash and a restore (`access-journal-crash.integration.test.ts`, `access/service.test.ts`);
- interrupted commands are closed, never replayed (`command-history-store` tests).

## Integration test proposal

Each row maps the programme's acceptance table to the stage that proves it.

| Scenario | Proof | Stage |
|---|---|---|
| History is captured without changing behaviour | Every save, install and create writes exactly one deployment in the same transaction. A refused save (stale revision, compile error, invalid API) writes none and leaves the runtime untouched. | D1 |
| Upgrade of a real database | A copy of a representative database with script, form and legacy rules, and published APIs with grants: after migration each script automation has one `baseline` deployment, form rules have none, every API serves as before, no rule is registered differently, and no execution or command happens. A repeated run changes nothing. | D1 |
| Retention | At the count and byte limits the oldest unpinned deployments go. Active and pinned ones stay. The total stays within the cap after many saves. | D1 |
| Preview is pure | Preview writes no row, advances no revision, registers nothing and emits nothing. It reports compile errors, the diff, trigger, role and API impact, and running executions. | D1 |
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

## Decisions needing approval

1. **Does Save stay immediately active?** *Recommended: yes.* Every successful save is a deployment and runs at once, as today. "Staging" means the pure preview before a restore, not a draft that is saved but not running. The alternative is a saved-but-inactive draft with a separate Deploy action. That gives a cleaner history, but changes both editors, local drafts, F1 activation and the Endpoints view, and two sources (draft and active) must be shown everywhere. If you prefer it, it should land in D2 together with the activation service, not half in D1.
2. **What does a restore carry?** *Recommended:*
   - source and package declarations come from the old deployment;
   - the trigger is the operator's choice, shown against the current one, defaulting to the current trigger;
   - bindings never come from history; roles the restored version drops lose their binding, and roles it adds start unbound;
   - bindings at deployment time are kept only as read-only evidence.

   Also choose whether the trigger condition follows the source or the trigger.
3. **What happens when registration fails after commit?** *Recommended:* the pointer stays at the new deployment, nothing runs, and the automation is visibly "active source not running", in the list, the pane and `/api/health`. There is no automatic fallback to the previous source and no retry loop; a restart, an enable or a restore retries. The alternatives are disabling it through the journaled reduction, or a compensating transaction back to N. Both run, or stop, something the operator did not choose.
4. **Who can read history?** *Recommended:* the same as reading source today, read on the automation. Today anyone with read access to a tab that exposes an automation can read its full source. F2 does not narrow that. A separate "source" permission would be its own change.
5. **What are the retention limits?** *Recommended:* per automation, the active deployment, pinned ones, and the 25 most recent, within 8 MiB (oldest unpinned pruned first). Installation-wide, 128 MiB, beyond which saving still works but the oldest unpinned deployments across all automations are pruned and a warning is logged. A typical 40 KiB project keeps 25 versions in about 1 MiB; a project at the 512 KiB limit keeps about 16.
6. **What happens to executions during an activation?** *Recommended:*
   - running executions finish on their source and their commands are allowed;
   - queued requests are dropped at dequeue;
   - the next trigger runs the new source;
   - there is no fencing of later commands from a superseded execution;
   - "disable first" is offered for equipment that must not overlap two versions.

   The alternative is to refuse commands from superseded executions after commit. It stops a defective N sooner, but can leave equipment mid-sequence.
7. **Does deleting an automation delete its history?** *Recommended: yes, with the automation.* Source may contain literals the operator meant to delete. The alternative is to keep history after delete for undelete, which F2 does not otherwise need.
8. **Is the deployment generation recorded in execution history and command evidence?** *Recommended: yes, in D2*, as nullable columns, so evidence says which source issued a command. That is a schema change to two existing tables.
9. **Should installs, creates and the baseline count as deployments?** *Recommended: yes*, with `origin` `installed`, `saved` or `baseline`, so every automation's history starts at a known point. The baseline invents no package id, version or earlier ancestry.

## Stage boundaries (not started)

- **D1:** migration 026 (deployments, no pointer yet), capture on every save, install and create, baseline backfill, list, read and pure preview, retention. Save semantics are unchanged, and nothing is called staged deployment or rollback.
- **D2:**
  - the active pointer and the activation service used by every path;
  - queued-request dropping;
  - the startup fingerprint check and the failure state;
  - the generation in evidence (if decision 8 is approved);
  - UI coherence;
  - crash-point tests and an ARM64 run.
- **D3:** restore with preview and note, the Deployment History UI with diff and warnings, integration, Playwright and simulated-actuator tests.

## Seen during D0, outside F2

These are present behaviour, not caused by F2. They are recorded for a separate decision rather than fixed here.

- After an automation is deleted, `EMPTY_SCOPED` refuses device, publish and webhook actions but not every action type (`CommandService.checkScope`).
- `stateStore.deleteAll` runs outside the delete transaction, and `automation_state` has no foreign key, so a `state.set` in flight can recreate rows for a deleted automation.
- A Project API grant's route fingerprint covers method, path, handler name and response schema, not handler code. Republishing changed handler code keeps existing grants (ADR-0027 behaviour). F2 does not republish, so it does not make this worse.

# ADR-0028: Project deployment history and rollback as a new deployment

- **Status:** Accepted and implemented (design 2026-12-10). D1, D2 and D3 are accepted; D2 (`520f259`) and D3 (`03762cb`) were validated on a Raspberry Pi 5.
- **Date:** 2026-12-10

## Context

An automation's source is overwritten in place on every save: `saveAutomationProject` rewrites the file tree and the compiled columns. The server-owned revision (ADR-0026) protects concurrent editors but keeps no earlier version. An operator whose new Logic misbehaves cannot get back to the version that worked, except by re-typing it.

Several things sit next to the source and must not move with it:

- **Published Project API snapshots** are immutable admin approvals with their own live checks (ADR-0027).
- **Keys and grants** are revoked through the machine-access journal.
- **F1 device bindings** are local.
- **Runtime records** (automation state, Shared State, Data Store records, command evidence and execution history) are history, and physical commands cannot be undone.

The detailed inventory and the approved decisions are in [Project deployment history](../architecture/project-deployments.md).

## Decision

1. **Deployments.** Aeolus keeps an immutable, bounded **deployment** history for each script automation. A deployment holds the source tree, entries, the trigger and condition pair, and package declarations, plus a whole-project fingerprint and lineage. It holds no bindings, state, API data, managed secrets, keyrings or credential tables. Its source is treated as sensitive, because authored files can contain credential literals.
2. **Save stays immediately active.** Every save that changes deployable content is a deployment, in the same transaction: creating, installing, source and trigger saves, and package metadata changes. Binding changes, enable, disable and renames are not. F2 v1 has no draft and deploy workflow.
3. **One active source (D2).** One pointer, `active_deployment_id`, names the active deployment. The compiled columns and file tree are its projection, written in the same transaction. It changes only through one activation service, which save, restore, install, enable and startup all use.
4. **Rollback is a forward deployment (D3).** Restoring creates a new generation from old source and package declarations, and advances the authoring revision. By default it keeps the current trigger and condition as a pair; the historical pair is an explicit choice. Nothing is rewound: not the revision counter, publication, grants, keys, the journal, bindings, or runtime and physical records.
5. **A deployment never publishes.** It does not touch Project API snapshots, the published pointer, clients, keys, grants or the journal.
6. **No replay, no overlap by default.** Activation, restore and restart fire nothing and re-send no command. Running executions finish on their original source and keep its identity in evidence. Superseded queued requests are dropped on activation, disable and delete. Restoring an enabled automation drains its running executions before starting the restored source, with an explicit timeout or failure. Aeolus does not claim a dispatched command can be cancelled or reversed.
7. **Bindings are always current.** Historic bindings are never stored or applied. Current bindings are revalidated by the F1 rule at activation.
8. **Registration failures fail closed.** If registration fails after commit, the automation shows "active source not running". There is no automatic rollback and no retry loop. The status is kept apart from the immutable deployment.
9. **Bounded history.** 25 deployments and 8 MiB per automation, 128 MiB per installation. The active and pinned deployments count toward the limits and are never pruned. Pruning is synchronous and deterministic. When only protected history remains, the save is refused explicitly and nothing changes.
10. **Lifecycle.** Deleting an automation deletes its history. Creation, F1 installation and the migration baseline are deployments.

## Why this fits Aeolus

The design reuses the contracts that already hold:

- the revision compare-and-swap for concurrency;
- immutable API snapshots for publication;
- the journal for revocation;
- the F1 binding rule for hardware;
- the single synchronous transaction for persistence.

It adds one table, and in D2 one pointer, and needs no background job. Pruning is bounded, which suits SQLite on a Raspberry Pi.

## Alternatives considered

### Restore an earlier database or row set

This would be the shortest path to "go back". But it would rewind the revision counter, which lets stale editors overwrite work. It could revive approvals and grants that the journal has revoked, and it would set state and evidence back in time. Rejected.

### Use the API `contentHash` or the package digest as the version

These cover only the API import graph or a transport document, not the whole project and its trigger. Rejected.

### Saved-but-inactive drafts with a separate Deploy action

This would give a cleaner history, but adds a second source (draft and active) that every editor, local draft, F1 activation and the Endpoints view would have to show. Not in F2 v1.

### Record historic bindings as evidence

This would show which device a version drove. But it stores physical resource ids in a record whose only use is restore, which must never apply them. Rejected; command evidence already records the devices commanded.

## Consequences

### Positive

- An operator can return to a known-good source without touching readings, evidence, credentials or API approvals.
- Every running source is traceable to a deployment, and from D2 to command evidence.
- Queued work no longer runs a source that has been replaced, disabled or deleted (D2).

### Negative / accepted trade-offs

- History costs storage, and a save can be refused when pinned and active history fill the quota.
- A restore compiles with today's compiler. A version that compiled long ago may not compile now, and preview says so.
- A drain on restore delays the restored source by up to the running executions' bounds (5 s CPU, 30 s async).
- Restoring handler code that differs from the published snapshot does not change what callers get until an admin republishes.

## Revisit when

- Packages gain upgrades over an installed automation, which would add an `upgraded` origin.
- Retention limits prove too small or too large on real installations.
- Fencing commands from superseded executions becomes a safety requirement.

## Implementation anchors

- `src/db/migrations/026-project-deployments.ts`, `src/project-deployments/`
- `src/api/routes/automation.routes.ts` (save paths, `registerUiRule`, `loadUiRules`), `src/api/routes/deployment.routes.ts`
- `src/automations/automation-engine.ts`, `execution-gate.ts`
- `src/project-api/publication-store.ts`, `src/project-api/access-store.ts`, `src/access/`
- `src/project-package/role-bindings.ts`
- `docs/architecture/project-deployments.md`

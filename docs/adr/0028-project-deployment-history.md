# ADR-0028: Project deployment history and rollback as a new deployment

- **Status:** Proposed
- **Date:** 2026-12-10

## Context

An automation's source is overwritten in place on every save: `saveAutomationProject` rewrites the file tree and the compiled columns. The server-owned revision (ADR-0026) protects concurrent editors but keeps no earlier version. An operator whose new Logic misbehaves cannot get back to the version that worked, except by re-typing it.

Several things sit next to the source and must not move with it:

- **Published Project API snapshots** are immutable admin approvals with their own live checks (ADR-0027).
- **Keys and grants** are revoked through the machine-access journal.
- **F1 device bindings** are local.
- **Runtime records** (automation state, Shared State, Data Store records, command evidence and execution history) are history, and physical commands cannot be undone.

The detailed inventory is in [Project deployment history](../architecture/project-deployments.md).

## Decision

1. **Deployments.** Aeolus will keep an immutable, bounded **deployment** history for each script automation. A deployment holds the source tree, entries, trigger, condition and package declarations, a whole-project fingerprint, and lineage. It holds no bindings, state, secrets or API data.
2. **One active source.** One pointer, `active_deployment_id`, names the active deployment. The compiled columns and file tree are its projection, written in the same transaction. It changes only through one activation service, which save, restore, install, enable and startup all use.
3. **Rollback is a forward deployment.** Restoring creates a new generation from old content and advances the authoring revision. Nothing is rewound: not the revision counter, publication, grants, keys, the journal, bindings, or runtime and physical records.
4. **A deployment never publishes.** It does not touch Project API snapshots, the published pointer, clients, keys, grants or the journal. Callers keep the reviewed snapshot, subject to its live checks. Serving restored handlers needs a separate admin publish.
5. **No replay.** Activation, restore and restart fire nothing and re-send no command. Running executions finish on the source they started with. Queued requests from before an activation are dropped, and the next trigger runs the new source.
6. **Bindings are always current.** Historic bindings are never applied. Current bindings are revalidated by the F1 rule at activation.
7. **Registration failures are visible.** If registration fails after commit, the automation is reported as "active source not running". The previous source is never run in its place.

The open choices (whether Save stays immediately active, what a restore carries, retention limits, failure handling, permissions, and in-flight fencing) are listed for approval in the design document. This ADR becomes Accepted when they are settled.

## Why this fits Aeolus

The design reuses the contracts that already hold:

- the revision compare-and-swap for concurrency;
- immutable API snapshots for publication;
- the journal for revocation;
- the F1 binding rule for hardware;
- the single synchronous transaction for persistence.

It adds one table and one pointer, and needs no background job. Pruning is synchronous and bounded, which suits SQLite on a Raspberry Pi.

## Alternatives considered

### Restore an earlier database or row set

This would be the shortest path to "go back". But it would rewind the revision counter, which lets stale editors overwrite work. It could revive approvals and grants that the journal has revoked, and it would set state and evidence back in time. Rejected.

### Use the API `contentHash` or the package digest as the version

These cover only the API import graph or a transport document, not the whole project and its trigger. Rejected.

### Saved-but-inactive drafts with a separate Deploy action

This gives a cleaner history. But it adds a second source (draft and active) that every editor, local draft, F1 activation and the Endpoints view must show. It is kept as an alternative for approval, to land with the activation service, not before it.

## Consequences

### Positive

- An operator can return to a known-good source without touching readings, evidence, credentials or API approvals.
- Every running source is traceable to a deployment, and optionally recorded in command evidence.
- Queued work no longer runs a source that has been replaced or disabled.

### Negative / accepted trade-offs

- History costs storage. It is bounded per automation and per installation, so very old versions are pruned unless pinned.
- A restore compiles with today's compiler. A version that compiled years ago may not compile now, and preview says so.
- An execution that started on the defective version may finish, within 5 s of CPU and 30 s for async completion. "Disable first" is offered where that matters.
- Restoring handler code that differs from the published snapshot does not change what callers get until an admin republishes.

## Revisit when

- Packages gain upgrades (installing a newer version over an installed automation), which would add an `upgraded` origin.
- Retention limits prove too small on real installations.
- Fencing commands from superseded executions becomes a safety requirement.

## Implementation anchors

- `src/api/routes/automation.routes.ts` (save paths, `registerUiRule`, `loadUiRules`)
- `src/automations/automation-project.ts`, `automation-engine.ts`, `execution-gate.ts`
- `src/project-api/publication-store.ts`, `src/project-api/access-store.ts`, `src/access/`
- `src/project-package/role-bindings.ts`
- `docs/architecture/project-deployments.md`
- `src/__integration__/f2-d0-baseline.integration.test.ts`

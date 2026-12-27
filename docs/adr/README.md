# Architecture Decision Records

Aeolus uses Architecture Decision Records (ADRs) to preserve the reasoning behind important technical choices.

The implementation and tests remain the authority for current behaviour. ADRs answer a different question: **why is Aeolus shaped this way, which alternatives were considered, and what trade-offs were accepted?**

This is especially useful for decisions that are easy to misunderstand from code alone, such as using V8 isolates rather than Node's `vm`, choosing SQLite instead of a network database, or keeping MQTT and vendor connectors behind one device model.

## Status

- **Proposed** — under discussion; not yet a project commitment.
- **Accepted** — current architectural direction.
- **Superseded** — replaced by a later ADR; retained for history.
- **Deprecated** — still present for compatibility but no longer preferred.

## Index

| ADR | Decision | Status |
|---|---|---|
| [0001](0001-local-first-single-site.md) | Local-first, single-site deployment model | Accepted |
| [0002](0002-mqtt-and-connectors.md) | MQTT for custom hardware, connectors for external ecosystems | Accepted |
| [0003](0003-sqlite-local-persistence.md) | SQLite with `better-sqlite3`, WAL and versioned migrations | Accepted |
| [0004](0004-isolated-v8-automation-runtime.md) | Isolated V8 contexts for user-authored Logic | Accepted |
| [0005](0005-opaque-origin-ui-sandbox.md) | Opaque-origin iframe plus capability-scoped host RPC for custom UI | Accepted |
| [0006](0006-truthful-command-lifecycle.md) | One command boundary with evidence-based completion tiers | Accepted |
| [0007](0007-automation-projects-esbuild.md) | Bounded multi-file Automation Projects bundled in memory with esbuild | Accepted |
| [0008](0008-modular-monolith-process-boundaries.md) | Modular monolith with a small number of explicit process boundaries | Accepted |
| [0009](0009-pinned-node-22-runtime.md) | One exact pinned Node 22 runtime across dev, CI and Docker | Superseded by [0010](0010-node-24-runtime.md) |
| [0010](0010-node-24-runtime.md) | Pinned runtime moves to Node 24 | Accepted |
| [0011](0011-command-evidence-surface.md) | Command evidence read by the automation that issued the command | Accepted, extended by [0014](0014-fixed-command-proof-scaffold.md) |
| [0012](0012-automation-project-portability.md) | Automation Project packages, library projects and logical device binding | Original proposal, partly superseded by the [shipped package format and workflow](../architecture/portable-automation-projects.md) |
| [0013](0013-simulated-physical-transitions.md) | Timed physical transitions as a simulator primitive | Accepted |
| [0014](0014-fixed-command-proof-scaffold.md) | A fixed four-stage command proof, explained from a snapshot | Accepted |
| [0015](0015-first-run-trust-and-mqtt-security.md) | First run trust and MQTT security model | Accepted |
| [0016](0016-shared-state-and-automation-events.md) | Shared State for current truth, Automation Events for occurrences | Accepted |
| [0017](0017-mqtt-security-modes.md) | Open, Shared Password and Per-Device as first-class MQTT security modes | Accepted |
| [0018](0018-mosquitto-reload-sidecar.md) | Mosquitto reload sidecar with shared PID namespace, no Docker socket | Accepted |
| [0019](0019-resource-authorization-and-automation-authority.md) | Resource authorization and scoped automation authority | Accepted |
| [0020](0020-authored-http-egress-boundary.md) | Separate outbound HTTP boundary for authored code | Accepted |
| [0021](0021-mqtt-device-identity-and-topic-contract.md) | MQTT identity, reserved topics and correlated replies | Accepted |
| [0022](0022-multi-instance-connector-ownership.md) | Multi-instance connector ownership and action routing | Accepted |
| [0023](0023-public-demo-backend-isolation.md) | Backend-enforced public demo isolation | Accepted |
| [0024](0024-reproducible-demo-and-reset.md) | Showcase ownership and reproducible hosted reset | Accepted |
| [0025](0025-resilient-sessions-and-local-automation-drafts.md) | Resilient sessions, local drafts and admin session policies | Accepted |
| [0026](0026-multi-user-mutation-consistency.md) | Multi-user mutation consistency with optimistic concurrency | Accepted |
| [0027](0027-project-apis.md) | Project APIs: published, read-only HTTP endpoints | Phases 0–4 accepted. [Aeolus Remote](../architecture/project-apis-plan.md) implemented in Phase 5 |
| [0028](0028-project-deployment-history.md) | Project deployment history and rollback as a new deployment | Accepted |
| [0029](0029-declared-application-events.md) | Declared application events with host-attested delivery | Accepted for staged implementation. See the [load decision](../architecture/application-events.md#decision-c4-accepted-and-closed-21-december-2026) and [separate E3 check](../TESTING.md#declared-events-on-a-raspberry-pi) |
| [0030](0030-tab-resources.md) | Keep a tab’s working selection separate from access and execution | Accepted |

## Writing a new ADR

Copy [0000-template.md](0000-template.md), assign the next number, and keep it focused on one decision.

Good ADRs explain:

1. the constraint or problem;
2. the chosen approach;
3. meaningful alternatives;
4. consequences, including the bad ones;
5. the condition that would justify revisiting the decision.

Do not turn ADRs into implementation manuals. Link to the narrow reference document or code path for current mechanics.

# ADR-0029: Declared application events with host-attested delivery

- **Status:** Accepted for staged implementation. Decisions 1 to 9 were provisionally approved on 2026-12-19. Decisions 10 to 12 and amendments A and B were approved with E1. Decision 13 was approved provisionally, pending bounded-dispatch load testing on a Pi; in E2-C4 its load target was replaced by practical limits, and its bucket kept as an admission bound. **E1 is implemented and accepted** at `62596f9`. The E2 design (decision 9 below; [design §6 to §9](../architecture/application-events.md#6-subscriptions-and-approvals-e2-design-for-review)) was accepted at `39e86d6`. E2-C1 is accepted at `d85874c`, E2-C2 at `3ffa9f1` and E2-C3 (the `events` trigger, trusted dispatch, provenance and limits) at `91e50fe`. **E2-C4 is accepted and closed** (21 December 2026, owner decision under a revised evidence scope). Realistic workloads (1 to 4 consumers per event) were the acceptance; the original 200-per-second × 32 target failed on x86-64 at every rate and is not a release requirement. The formal Pi run was not made and its result stays NOT ASSESSED; the owner's Raspberry Pi 5 run screened 1 emit per second to 1, 2, 4 and 8 consumers and soaked 4 consumers for 10 minutes ([the decision](../architecture/application-events.md#decision-c4-accepted-and-closed-21-december-2026)). E3 is authorised.
- **Date:** 2026-12-19, revised for E1

## Context

Automation Events (`events.emit`, `aeolus/events/<automationId>/<name>`, envelope `aeolus.automation-event.v1`) let one automation signal another without raw MQTT authority. Emission is attributed on the host. Delivery, however, is a broker round trip: Aeolus subscribes to `aeolus/events/#` and triggers every rule whose topic pattern matches.

A received envelope's metadata is an unauthenticated JSON claim. Several principals other than the producer can write one:

- any broker client, in every security mode, since no mode writes an ACL;
- an admin through the REST publish API, retained if they choose;
- any admin-authored automation through `mqtt.publish`.

The consumer cannot tell a forged event from a real one. The claimed source is persisted in its command evidence, and a forged depth resets the cycle guard. Before E1, the envelope limit was measured in UTF-16 code units rather than bytes, and ingest parsed a message of any size. The F3-D0 baseline test showed each of these. The inventory and the full design are in [Declared application events](../architecture/application-events.md).

F3 asks for declared, schema-checked events, delivered only through approved subscriptions to an exact installed producer, with an identity a forger cannot claim.

## Decision

1. **Host-attested dispatch, on a separate path.** For a declared event, `events.emit` validates the payload against the producer's active contract on the host. It then delivers the event in-process to approved subscriptions.
   - Declared subscriptions belong to rules with the new `events` trigger. Those rules never wake on the legacy path, and topic rules never receive a host dispatch.
   - Authorization and dispatch are separate on the two paths. A declared subscriber runs once per dispatch, and nothing received from the broker reaches it.
2. **Host-generated provenance, with its limit stated.** The host generates the producer identity, deployment generation and id, contract digest, event id, causation and depth from the producer's own execution. It never reads them from a payload, topic or envelope.
   - What is verified is the **immediate** provenance: this producer, on this generation, emitted this event under this contract. The producer's own trigger, the **upstream cause**, is verified only when it was itself host-attested. When the producer ran because of an MQTT message (device state or a legacy broker event), the event records that cause as `mqtt` and unverified, and nothing presents the whole chain as trusted.
   - The trusted causal chain is tracked apart from legacy metadata, so a forged legacy depth cannot reset it.
   - Command evidence records whether a trigger was host-attested or claimed by an MQTT message (`trigger_provenance`), and the producer's deployment generation for a trusted event. Broker-claimed provenance is shown as unverified and never described as authenticated.
3. **The broker copy stays.** Every event is still published to `aeolus/events/...` with its current envelope, for legacy topic triggers, the simulator and external listeners. Legacy metadata remains diagnostic. Nothing is authenticated from MQTT.
4. **Declarations in source.** An optional, strict `contracts/events.json` declares published events, each with a version and a bounded schema from the subset Project APIs already use, plus subscription aliases.
   - It is data, never executed, and cannot name a producer.
   - It is part of the deployment fingerprint (F2), and travels in packages (F1) with no codec change.
   - **Contract digest (amendment B):** SHA-256 over the canonical JSON of the event's name, version and schema, with every `description` removed and object keys sorted. Rewording documentation or reordering keys does not change it. Any change to what the schema accepts does.
5. **Exact, local, non-reviving approvals.** An admin approves one consumer alias to one producer automation, event, version and contract digest.
   - Only that explicit approval enters `approved`, and it binds the digest active at that moment.
   - A deployment, an F2 restore, a contract change, an import or startup can take an approval away (`stale`, `unavailable`). None of them can grant or revive one, even when an old approved digest becomes active again. A withdrawal stays withdrawn until an admin rebinds the alias and approves it.
   - **Reductions survive a database rollback.** Every transition out of `approved` is written to the H3a access journal on the secrets volume before its database change commits, and replayed onto an older database: an admin's withdrawal or rebind, and the automatic `stale` and `unavailable` reductions that saves, restores, deletes and startup make (proposed refinement E2-2). Replay is keyed by approval id, so it is exact and never re-adds anything. The decisions table in SQLite is the audit view, never the authority record.
   - **Fail closed with machine access.** Trusted delivery runs only while machine access is not suspended: any suspension (a detected restore, an untrusted, missing or unwritable journal, a lost keyring) suspends it, approvals are refused meanwhile, and `access-recovery` withdraws every event approval before lifting the suspension (proposed, E2-1 and E2-4). A reduction whose journal intent cannot be made durable is refused with the transaction that needed it, and trusted delivery is suspended: H3a's write-ahead rule has no exception (E2-3, revised).
   - Approvals and producer choices are local to the installation: packages carry declarations only, and an import creates no subscription.
6. **Only the current activation emits declared events (amendment A).** An execution that started on an older generation, or that is still finishing after its automation was disabled, drained, held by a restore, deleted or left not running, has its declared emits refused (`superseded`, `disabled`, `paused`, `not-running`). Eligibility is also keyed by an ephemeral activation instance that changes at every registration, so such an execution stays refused (`superseded`) after the same generation is registered again by a re-enable, a resume or a refused restore. Nothing is cancelled, and execution and command evidence are unchanged. Generations and digests are never mixed. Each execution uses the contracts of the deployment it started on, read from that verified deployment at registration. Invalid contracts in an active deployment fail closed as `registration-failed`.
7. **Best effort, bounded and truthful.** No durable queue, replay or exactly-once. `published` keeps its meaning, and local dispatch is reported separately, including while the broker is down.
   - Each declared emit takes one token from a per-producer-event bucket (20 per second, burst 40) and one from an installation bucket (200 per second, burst 400, provisional). The two are taken **atomically**: both or neither. An empty bucket refuses the emit, with no broker copy and no dispatch.
   - Fan-out is at most 32 subscriptions. Dispatch is a synchronous enqueue into each subscriber's existing gate queue, at most 3 deep, and an overflow is a counted drop that is never retried.
   - The host-tracked depth limit of 16 and the buckets bound cycles.
   - Sizes are UTF-8 bytes: a declared payload is at most 16 KiB and an envelope at most 64 KiB. The legacy check counts bytes too, and ingest drops a larger message on the namespace before decoding or parsing it.
8. **No new authority.** An event grants the consumer nothing. Its actions go through its own scope and `CommandService`.
9. **E2 design (proposed for review).** The [design document](../architecture/application-events.md) specifies, for review before any E2 code:
   - migration 029: `project_event_subscriptions`, the append-only `project_event_subscription_decisions`, and four provenance columns on `command_records`, with their constraints, triggers and indexes (§6.1);
   - the state machine, re-evaluation in every save path, restore, delete and at startup, and the admin approval API (§6.2 to §6.4);
   - the journal operation `event.subscriptions.reduce`, its replay, the extended recovery, the startup order and the crash matrix (§6a);
   - the `events` trigger, `context.event`, the provenance of every trigger path, and evidence (§7);
   - the dispatcher, reachable only from `events.emit`, with consumer admission at dispatch and again at dequeue (§8);
   - atomic buckets, bounded fan-out, cycle bounds, metrics and the Pi load test for decision 13 (§9);
   - the test plan, the checkpoints E2-C1 to E2-C4 with their acceptance gates, and twelve open decisions (E2-1 to E2-12).

## Alternatives considered

### Broker ACLs on `aeolus/events/#`

These would bind a broker credential, not an automation. Open mode has no identity, and Shared Password gives every device one identity. Per-Device has no ACLs today; adding them is a broker-wide change for every security mode. Rejected for v1. Broker ACLs remain a separate security issue (F3-T1), which matters most for the acknowledgement namespace and is not resolved by this design.

### Verify the envelope's metadata

There is nothing to verify it against. A signature would need a host key, and since only the host's own messages would be valid, this would just be host dispatch with extra steps.

### Deduplicate the broker echo against host dispatch

This is unnecessary if declared subscriptions never read the broker. Mixing the two paths would make one forged message able to stand in for a real one.

### Subscriptions as a second wake source beside any trigger type

This is more flexible, but it breaks the one-trigger model that the engine, the editor, packages and deployment content assume. It can be revisited later.

### Record withdrawals only in a SQLite audit table

Simpler, but a database restore would bring back an approval that an admin had withdrawn. The H3a journal already solves this for machine access, with fail-closed recovery. Rejected.

### Let an old generation finish its emits under its own contract

This was considered for in-flight executions after a new save. It would deliver events under a digest that is no longer active, beside events under the new one. Rejected in favour of refusing them (amendment A).

## Consequences

### Positive

- A forged MQTT envelope cannot reach a declared subscriber, whatever the broker configuration.
- Producer identity, generation and contract are attested, so evidence and diagnostics can name the real producer, and say which upstream causes were not verified.
- Contracts follow F2 deployments, and approvals only ever narrow automatically, so a restore or schema change never widens or revives one. A database restore does not revive one either.
- Evidence says which trigger provenance was verified.
- From E1, a declared payload is checked on the host, sizes are bytes, and ingest is bounded.

### Negative / accepted trade-offs

- An event is delivered twice in two different forms: host dispatch to declared subscribers, and the broker copy to legacy listeners. Documentation has to keep them apart.
- Approvals are admin-only in v1.
- One more trigger type for the editor and the package trigger options.
- A crash loses an event in flight, as today. Rate buckets reset at restart.
- The byte-accurate legacy check refuses a non-ASCII legacy event between 64 KiB in bytes and 64 Ki code units, which was accepted before E1 (changelog note).
- An execution still running when its automation is saved, disabled or restored cannot emit declared events; it can still emit legacy ones in a non-strict project.
- Trusted event delivery shares the H3a journal's failure mode: any machine-access suspension stops it, and recovery withdraws every event approval, so each must be approved again.
- While the journal cannot be written, a save, restore or delete that would end an approval, and an admin's withdrawal, are refused until it can.
- A crash after a reduction's journal intent but before its transaction applies the reduction at the next start, even though the save that caused it rolled back. This errs toward less authority, as H3a does.

## Revisit when

- Broker ACLs are introduced (F3-T1), which might make an attested broker path possible.
- Many consumers per event become a real use case. Each delivery is an execution (about 6 ms of the main thread on x86-64), so the cost of an execution, or a bound on deliveries per emit, would need a design of its own; `scripts/h6/event-load.mjs --benchmark` measures it.
- Cross-site events are designed (F5).
- Non-admin approval within one tab is wanted.

## Implementation anchors

- E1: `src/automations/event-contracts.ts`, `src/automations/json-schema-subset.ts`, `src/automations/automation-event-service.ts`, `src/project-deployments/activation-service.ts` (`eventEmissionEligibility`), `src/mqtt/mqtt-service.ts` (ingest bound), `src/automations/automation-project.ts` (save-time validation)
- `src/core/event-metadata.ts`, `src/automations/sandbox.ts` (`setEventsRefs`), `src/automations/automation-engine.ts` (`evaluateAutomationEvent`)
- `src/__integration__/f3-d0-baseline.integration.test.ts`, `src/__integration__/f3-e1-contracts.integration.test.ts`
- E2 (planned): `src/access/journal.ts`, `src/access/reductions.ts`, `src/access/service.ts` (the journal and recovery), `src/automations/execution-gate.ts`, `src/db/migrations/` (029)
- E2-C4: `scripts/h6/event-load.mjs`, `scripts/h6/event-load-criteria.mjs`, `src/__test-helpers__/event-load-worker.ts`, `src/automations/event-rate-limiter.ts`
- `docs/architecture/application-events.md`

# ADR-0029: Declared application events with host-attested delivery

- **Status:** Proposed (F3-D0, for architecture review). The nine design decisions were provisionally approved on 2026-12-19; decisions 10 to 13 of the design were added by that review and are open. Nothing is implemented.
- **Date:** 2026-12-19

## Context

Automation Events (`events.emit`, `aeolus/events/<automationId>/<name>`, envelope `aeolus.automation-event.v1`) let one automation signal another without raw MQTT authority. Emission is attributed on the host. Delivery, however, is a broker round trip: Aeolus subscribes to `aeolus/events/#` and triggers every rule whose topic pattern matches.

A received envelope's metadata is an unauthenticated JSON claim. Several principals other than the producer can write one:

- any broker client, in every security mode, since no mode writes an ACL;
- an admin through the REST publish API, retained if they choose;
- any admin-authored automation through `mqtt.publish`.

The consumer cannot tell a forged event from a real one. The claimed source is persisted in its command evidence, and a forged depth resets the cycle guard. The envelope limit is measured in UTF-16 code units rather than bytes, and ingest parses any size. The F3-D0 baseline test shows each of these. The inventory and the full proposal are in [Declared application events](../architecture/application-events.md).

F3 asks for declared, schema-checked events, delivered only through approved subscriptions to an exact installed producer, with an identity a forger cannot claim.

## Decision (proposed)

1. **Host-attested dispatch, on a separate path.** For a declared event, `events.emit` validates the payload against the producer's active contract on the host. It then delivers the event in-process to approved subscriptions.
   - Declared subscriptions belong to rules with the new `events` trigger. Those rules never wake on the legacy path, and topic rules never receive a host dispatch.
   - Authorization and dispatch are separate on the two paths. A declared subscriber runs once per dispatch, and nothing received from the broker reaches it.
2. **Host-generated provenance.** The host generates the producer identity, deployment generation and id, contract digest, event id, causation and depth from the producer's own execution. It never reads them from a payload, topic or envelope.
   - The trusted causal chain is tracked apart from legacy metadata, so a forged legacy depth cannot reset it.
   - Command evidence records whether a trigger was host-attested or claimed by an MQTT message (`trigger_provenance`). Broker-claimed provenance is shown as unverified and never described as authenticated.
3. **The broker copy stays.** Every event is still published to `aeolus/events/...` with its current envelope, for legacy topic triggers, the simulator and external listeners. Legacy metadata remains diagnostic. Nothing is authenticated from MQTT.
4. **Declarations in source.** An optional, strict `contracts/events.json` declares published events, each with a version and a bounded schema from the subset Project APIs already use, plus subscription aliases.
   - It is data, never executed, and cannot name a producer.
   - It is part of the deployment fingerprint (F2), and travels in packages (F1) with no codec change.
5. **Exact, local, non-reviving approvals.** An admin approves one consumer alias to one producer automation, event, version and contract digest.
   - Only that explicit approval enters `approved`, and it binds the digest active at that moment.
   - A deployment, an F2 restore, a contract change, an import or startup can take an approval away (`stale`, `unavailable`). None of them can grant or revive one, even when an old approved digest becomes active again. A withdrawal stays withdrawn until an admin rebinds the alias and approves it.
   - Every decision is recorded in an append-only table.
   - Approvals and producer choices are local to the installation: packages carry declarations only, and an import creates no subscription.
6. **Best effort, bounded and truthful.** No durable queue, replay or exactly-once. `published` keeps its meaning, and local dispatch is reported separately, including while the broker is down.
   - Each declared emit takes one token from a per-producer-event bucket (20 per second, burst 40) and an installation bucket. An empty bucket refuses the emit, with no broker copy and no dispatch.
   - Fan-out is at most 32 subscriptions. Dispatch is a synchronous enqueue into each subscriber's existing gate queue, at most 3 deep, and an overflow is a counted drop that is never retried.
   - The host-tracked depth limit of 16 and the buckets bound cycles.
   - Sizes are measured in UTF-8 bytes, and ingest is bounded before parsing.
7. **No new authority.** An event grants the consumer nothing. Its actions go through its own scope and `CommandService`.

## Alternatives considered

### Broker ACLs on `aeolus/events/#`

These would bind a broker credential, not an automation. Open mode has no identity, and Shared Password gives every device one identity. Per-Device has no ACLs today; adding them is a broker-wide change for every security mode. Rejected for v1. Broker ACLs remain a separate security topic (F3-T1).

### Verify the envelope's metadata

There is nothing to verify it against. A signature would need a host key, and since only the host's own messages would be valid, this would just be host dispatch with extra steps.

### Deduplicate the broker echo against host dispatch

This is unnecessary if declared subscriptions never read the broker. Mixing the two paths would make one forged message able to stand in for a real one.

### Subscriptions as a second wake source beside any trigger type

This is more flexible, but it breaks the one-trigger model that the engine, the editor, packages and deployment content assume. It can be revisited later.

## Consequences

### Positive

- A forged MQTT envelope cannot reach a declared subscriber, whatever the broker configuration.
- Producer identity, generation and contract are attested, so evidence and diagnostics can name the real producer.
- Contracts follow F2 deployments, and approvals only ever narrow automatically, so a restore or schema change never widens or revives one.
- Evidence finally says which trigger provenance was verified.

### Negative / accepted trade-offs

- An event is delivered twice in two different forms: host dispatch to declared subscribers, and the broker copy to legacy listeners. Documentation has to keep them apart.
- Approvals are admin-only in v1.
- One more trigger type for the editor and the package trigger options.
- A crash loses an event in flight, as today. Rate buckets reset at restart.
- Correcting the legacy size check to bytes can refuse a non-ASCII legacy event accepted today.
- Event approvals have no revocation journal. Whether a withdrawal must survive a database restore is open.

## Revisit when

- Broker ACLs are introduced (F3-T1), which might make an attested broker path possible.
- Cross-site events are designed (F5).
- Non-admin approval within one tab is wanted.

## Implementation anchors

- `src/automations/automation-event-service.ts`, `src/core/event-metadata.ts`, `src/automations/sandbox.ts` (`setEventsRefs`)
- `src/mqtt/mqtt-service.ts` (`handleAutomationEvent`), `src/automations/automation-engine.ts` (`evaluateAutomationEvent`)
- `src/project-api/manifest.ts` (schema subset), `src/project-deployments/activation-service.ts`
- `src/__integration__/f3-d0-baseline.integration.test.ts`
- `docs/architecture/application-events.md`

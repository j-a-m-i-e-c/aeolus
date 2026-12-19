# ADR-0029: Declared application events with host-attested delivery

- **Status:** Proposed (F3-D0, for architecture review). Nothing is implemented.
- **Date:** 2026-12-19

## Context

Automation Events (`events.emit`, `aeolus/events/<automationId>/<name>`, envelope `aeolus.automation-event.v1`) let one automation signal another without raw MQTT authority. Emission is attributed on the host. Delivery, however, is a broker round trip: Aeolus subscribes to `aeolus/events/#` and triggers every rule whose topic pattern matches.

A received envelope's metadata is an unauthenticated JSON claim. Several principals other than the producer can write one:

- any broker client, in every security mode, since no mode writes an ACL;
- an admin through the REST publish API, retained if they choose;
- any admin-authored automation through `mqtt.publish`.

The consumer cannot tell a forged event from a real one. The claimed source is persisted in its command evidence, and a forged depth resets the cycle guard. The F3-D0 baseline test shows each of these. The inventory and the full proposal are in [Declared application events](../architecture/application-events.md).

F3 asks for declared, schema-checked events, delivered only through approved subscriptions to an exact installed producer, with an identity a forger cannot claim.

## Decision (proposed)

1. **Host-attested dispatch.** For a declared event, `events.emit` validates the payload against the producer's active contract on the host. It then delivers the event in-process to approved subscriptions, carrying the producer's automation id and deployment generation from the execution context. Declared subscriptions never receive anything from the broker.
2. **The broker copy stays.** Every event is still published to `aeolus/events/...` with its current envelope, for legacy topic triggers, the simulator and external listeners. Legacy metadata remains diagnostic. Nothing is authenticated from MQTT.
3. **Declarations in source.** An optional, strict `contracts/events.json` declares published events, each with a version and a bounded schema from the subset Project APIs already use, plus subscription aliases. It is data, never executed. It is part of the deployment fingerprint (F2) and travels in packages (F1) with no codec change.
4. **Exact, approved subscriptions.** An admin approves one consumer alias to one producer automation, event, version and contract digest. A changed digest makes the subscription stale until it is approved again. A deleted or undeclared producer makes it unavailable. Re-evaluation happens in the activation service, so it covers restore. Subscriptions are never exported.
5. **A new trigger type, `events`**, for consumers. The host-built `context.event` carries the validated payload and the attested producer.
6. **Best effort, truthful results.** No durable queue, replay or exactly-once. `published` keeps its meaning, and local dispatch is reported separately, including while the broker is down. Fan-out, rate, depth and queue limits are counted and visible.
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
- Contracts and approvals follow F2 deployments, so a restore or schema change never widens an old approval.

### Negative / accepted trade-offs

- An event is delivered twice in two different forms: host dispatch to declared subscribers, and the broker copy to legacy listeners. Documentation has to keep them apart.
- Approvals are admin-only in v1.
- One more trigger type for the editor and the package trigger options.
- A crash loses an event in flight, as today.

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

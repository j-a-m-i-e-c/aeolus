# Declared application events (F3)

**Status:** D0 design and code-path inventory, for architecture review. Nothing here is implemented. Baseline `03762cb`; the latest migration is 028. The decision record is [ADR-0029](../adr/0029-declared-application-events.md) (Proposed).

## The promise

Automation Project A declares that it publishes `tank.low` with a bounded payload schema. Project B declares that it consumes `tank.low`, and an admin approves B's subscription to one specific installed producer, A. When A emits, the host checks the payload against A's active declared contract. It delivers the event to B only through that approved subscription, with the producer identity attested by the host. A broker client that forges the JSON envelope cannot impersonate A. B still acts only with its own device and data permissions.

Events are occurrences, not current truth. "Latest tank level" stays in Shared State, collections in the Data Store, internal memory in automation state, and physical outcomes in Command Evidence. Delivery is local and best effort: no durable queue, no replay, no exactly-once and no global ordering.

## How it works today (code-path inventory)

### Emission

- **`events.emit(name, payload)`** is a sandbox global for automation Logic. It is exposed only when an `AutomationEventService` is wired (`src/index.ts`), and scoped automations get it too (`src/automations/sandbox.ts`, `setEventsRefs`). The host callback re-enters the execution context it captured, then calls `AutomationEventService.emit` (`src/automations/automation-event-service.ts`).
- **Producer identity is host-derived.** `emit` reads `automationId` from the in-process execution context (`currentExecutionContext()`), never from the caller. The topic is `aeolus/events/<automationId>/<name>`, and `meta.source` is `{ kind: "automation", id: <automationId> }`. Logic cannot choose either.
- **Name rules** (`isValidEventName`): 1 to 128 characters, segments separated by `/`, each segment `[A-Za-z0-9_.-]+`. `.` and `..` segments, empty segments and wildcards are refused.
- **Envelope** `aeolus.automation-event.v1`: `{ schema, name, payload, meta }`. `meta` comes from `newEventMetadata` (`src/core/event-metadata.ts`): `eventId`, `timestamp`, `source`, `ruleId`, `executionId`, `causationId` (the triggering event's id), `traceId` and `depth`.
- **Bounds:** the serialised envelope is at most 64 KiB. Causal depth is the trigger's `depth + 1` and is refused above 16. A payload that cannot be serialised is refused.
- **Transport:** `MqttService.publish`, QoS 0, not retained, with a 30 s message expiry.
- **Result:** `{ published, eventId?, topic?, error? }`. `published: true` means only that the local MQTT client accepted the publish. With the broker down, `publish` throws and `emit` returns `published: false`.
- **Other refusals:** outside an execution context; after the automation was deleted (F2-T1's per-call check in the sandbox).
- **Not available** in Project API handlers. Their sandbox exposes no `events`, `mqtt` or devices (`src/project-api/api-sandbox.ts`, ADR-0027).

### Ingest and delivery

- **The only delivery path is the broker round trip.** The backend subscribes to `aeolus/events/#` (`automationEventTopicFilter`, `src/index.ts`). `MqttService.handleMessage` routes that namespace to `handleAutomationEvent`, which calls `parseAutomationEventEnvelope` and emits `AUTOMATION_EVENT` on the internal bus. It never creates device state or Device Registry entries.
- **`parseAutomationEventEnvelope` checks shape only:**
  - the schema tag;
  - a valid name;
  - `meta.eventId` is a string;
  - `meta.timestamp` is a number.

  It does not compare the topic's producer segment with `meta.source`, and nothing checks that the claimed producer exists or sent it.
- **Triggering:** `AutomationEngine.evaluateAutomationEvent` runs every registered rule whose topic pattern matches. Shared State rules are excluded. There is **no scope admission**, unlike device state (`admitDeviceEvent`). A scoped automation in any tab receives any event its pattern matches, including one from an admin-authored producer.
- **What the consumer receives:** the payload as `context.state` (a primitive is wrapped as `{ value }`), and the received envelope's `meta`, unmodified, as `context.meta`.
- **Execution:** each event goes through the `ExecutionGate` as a discrete occurrence, with no coalescing; its gate identity is the event id. The defaults are 10 executions active at once and 3 queued per rule. A full queue drops the event with a warning in the log.
- **Visibility:** `AUTOMATION_EVENT` is forwarded to WebSocket clients as `automation-event`, admin only. The raw message also appears in the MQTT inspector (`MQTT_RAW_MESSAGE`).
- **External consumers** read the same topics from the broker. The MQTT simulator is one (`src/simulator/scenario-manager.ts`): it parses the envelope and dispatches only stimuli a scenario declares.

### Where the received metadata goes

The received `meta` becomes the consumer execution's `triggerMeta` (`runInExecutionContext` in the engine). From there:

- `causationId` of the consumer's own commands and events is the received `eventId`;
- the causal depth of the consumer's own events is the received `depth + 1`;
- **command evidence** stores `trigger_kind` and `trigger_id` from the received `meta.source` (`CommandService`, `command_records`). The consumer's durable command record therefore names whatever producer the envelope claimed.

The automations reference already says provenance is "diagnostic only… never an authorization credential". That is true for authorization today. But the claim is persisted in evidence, and it is what the causal-depth guard trusts.

### Who can put a message on `aeolus/events/`

| Path | Who | Notes |
|---|---|---|
| `events.emit` | Any automation's Logic, scoped included | Host-attributed: the only path that cannot forge. |
| `mqtt.publish` from Logic | Unrestricted (admin-authored) automations | `CommandService` refuses `publish` only for scoped automations; `handlePublish` takes any topic. |
| `POST /api/mqtt/publish` | Admins | The publish policy reserves only `aeolus/acks/` (`src/mqtt/publish-policy.ts`, `src/index.ts`). Admins may set `retain`, so a forged event can be redelivered at every backend reconnect. Non-admins are confined to `aeolus/pub/`. |
| Custom UI `publish()` | The signed-in user, through the same REST route | An admin's open dashboard runs any automation's custom UI, so that UI can publish here. |
| Any broker client | Open mode: anyone on the network. Shared Password: every holder of the shared credential. Per-Device: every device credential. | No security mode writes an ACL (`src/mqtt/mosquitto-config-writer.ts`), so an authenticated client may publish anywhere, including `aeolus/acks/`. |

So in every mode some principal other than the producer can write a valid-looking event for any producer id. Broker ACLs could not fix this for Open mode, and they don't exist in the other modes. This is why the design below does not try to authenticate broker messages.

### What else F3 meets

- **Shipped event users.** Demo projects emit names with `/` segments, such as `escape/game/look-request`, `mine/atmosphere/vent-demand` and `wildlife/detection/classified`. Three demo consumers subscribe with wildcard topic triggers: `aeolus/events/+/escape/game/#`, `…/mine/atmosphere/#` and `…/wildlife/detection/#`. These are legacy-compatible uses and must keep working unchanged.
- **One trigger per automation.** An automation has one `triggerType` (`mqtt`, `cron`, `none` or `shared-state`). ADR-0016 records this as a real constraint on consumers.
- **F2 (deployments).** A project file is deployable content, so a contract file in the source tree becomes part of every deployment's fingerprint, and the active generation is known at emit time (`ActiveExecutionContext.deploymentGeneration`). The activation service is the one place where a new generation becomes active, including restore.
- **F1 (packages).** The package codec carries every project file, and `.json` is an allowed source extension (`src/automations/automation-project.ts`). A contract file would travel with a package without any change to the codec. The package's `requirements` block (roles and connectors) is a separate, strict schema.
- **A schema subset already exists.** The Project API manifest (`src/project-api/manifest.ts`) validates response schemas with a deliberately small JSON Schema subset. It allows `type`, `properties`, `required`, `additionalProperties`, `items`, item and length bounds, `minimum`/`maximum` and `enum`. It has no `pattern`, `$ref`, `format` or composition keywords, at most 8 KiB and depth 8, and a host validator built with `z.fromJSONSchema`. It is pure: declaring a schema grants nothing.

## D0 proof

`src/__integration__/f3-d0-baseline.integration.test.ts` (4 tests, real isolated-vm, no product change) runs the real event service, MQTT ingest boundary, engine, command service and command history:

1. **Emission is host-attributed.** The producer's event goes to `aeolus/events/producer-a/tank.low` with `meta.source.id` `producer-a`. Logic's attempt to emit `../consumer-b/tank.low` is refused, and a `sourceRuleId` claim in the payload stays plain data.
2. **Delivery goes only through the broker.** The emitted event reaches no other automation until the broker's copy is handed back to Aeolus' ingest. With the broker down, nothing is published and nothing is delivered locally.
3. **Proof of spoof.** An envelope built by any broker client, claiming `producer-a`, triggers the consumer exactly as the real event does: the same context and the same durable command-evidence trigger fields. An envelope whose claimed source contradicts the topic's producer segment is accepted as is. A forged `depth: 0` resets the causal-depth guard for the consumer's own events.
4. **Who can publish.** The REST policy lets an admin publish, and retain, on `aeolus/events/` but not `aeolus/acks/`. An unrestricted automation's `mqtt.publish` reaches the namespace; a scoped one is refused. Neither broker configuration (open, or authenticated for Shared Password and Per-Device) contains an ACL.

Existing tests the design relies on:

- `automation-event-service.test.ts`: names, the context requirement, depth, and the host-derived topic;
- `automation-event-ingest.test.ts`: no device creation, malformed envelopes dropped, and delivery to a scoped rule with no device gate;
- `project-api-boundary.integration.test.ts` and the API sandbox tests: no `events` in API handlers;
- `sandbox-deleted-automation.integration.test.ts`: a deleted automation cannot emit (F2-T1).

## What F3 must add

| Need | Today | F3 adds |
|---|---|---|
| A trusted producer identity | Only the emit call knows it; every receiver sees an unauthenticated JSON claim | Host-side dispatch from `events.emit` to approved subscriptions, carrying the identity from the execution context. Nothing received from the broker ever reaches a declared subscription. |
| A contract | Any name, any JSON payload | `contracts/events.json` declaring published events with a version and a bounded schema, validated on the host at emit time |
| Subscriptions | A topic pattern, wildcard included, picks up any producer | A declared consumer slot (alias), bound by an approved subscription to one exact installed producer, event and version, pinned to the producer's contract digest |
| Authorization | None for events: no scope gate, no approval | Approval by an admin; checked again at delivery (consumer enabled and running, producer still exists, contract digest unchanged) |
| Lifecycle with F2 | None | Re-evaluated whenever the producer or consumer activates a new deployment, including restore: same digest continues, a changed one pauses the subscription as `stale` |
| Trusted delivery metadata | `context.meta` is whatever arrived | A separate `context.event` block written only by the host, with the attested producer and generation |
| Limits | Depth 16 (forgeable), envelope 64 KiB, gate queue 3 | Host-attested depth, fan-out and rate limits, payload size from the contract, metrics for every drop |
| Truthful results | `published` | `published` unchanged, plus local dispatch results, which hold even while the broker is down |

## Proposed design (for review)

### 1. The trusted path: host dispatch, broker copy unchanged

`events.emit` keeps its current behaviour: the broker copy is still published with the same envelope for legacy topic triggers, the simulator and external listeners. For a **declared** event, `emit` additionally validates the payload against the producer's active contract. It then hands the event to a host dispatcher in the same process, which delivers it to approved subscriptions.

- **No echo, and no duplicate handling needed.** Declared subscriptions receive only from the host dispatcher, never from the broker. Legacy topic triggers receive only from the broker, as today. One emission therefore reaches a declared subscriber once, and a legacy subscriber once.
- **A forged envelope reaches only legacy listeners**, exactly as today, and never a declared subscription. This is what the roadmap's acceptance test "arbitrary MQTT client claims to be A → no trusted delivery" needs. It is proved without any broker configuration.
- **The broker alternative (ACLs on `aeolus/events/#`) is rejected for v1.** Open mode has no identity to bind. Shared Password gives every device the same identity. Per-Device has no ACLs today, and adding them is a broker-wide change with its own migration and testing across all three modes. It would still authenticate a broker credential, not an automation.

### 2. Declarations: `contracts/events.json`

An optional, strict JSON file in the project source tree. It is parsed as data, never executed, the same way as `api/routes.json`:

```json
{
  "formatVersion": 1,
  "strict": true,
  "publishes": [
    {
      "name": "tank.low",
      "version": 1,
      "description": "Header tank crossed the low threshold",
      "schema": {
        "type": "object",
        "required": ["levelPercent"],
        "additionalProperties": false,
        "properties": { "levelPercent": { "type": "number", "minimum": 0, "maximum": 100 } }
      }
    }
  ],
  "subscribes": [
    { "alias": "sourceTank", "event": "tank.low", "version": 1 }
  ]
}
```

- **Names** are lowercase, dot-separated segments `[a-z][a-z0-9-]*`, at most 8 segments and 64 characters (`tank.low`, `pump.fault-cleared`). Every declared name is also a valid legacy name, so the broker copy keeps the same topic form. A `/` is not allowed, so a declared name cannot collide with the legacy demo names. *(Decision 2.)*
- **Versions** are integers from 1. A contract change that is not identical needs a new version, or a re-approval of subscriptions to the old one (§5).
- **Schemas** use the Project API response subset, moved to a shared pure module that both features import. Declaring a schema grants no capability. The limits are at most 8 KiB and depth 8 per schema, and 32 KiB for the file.
- **Caps:** at most 32 published events and 32 subscription aliases. Aliases match `[a-z][a-zA-Z0-9]{0,31}`, and an alias is unique within the file.
- **`strict`** (default `true` when the file declares any `publishes`): every `events.emit` from the project must name a declared event. An undeclared name is refused with no broker or subscriber effect. With `"strict": false`, undeclared names keep the legacy behaviour, which lets an existing project adopt contracts gradually. *(Decision 3.)*
- **Validation:**
  - the file is checked on every save, as `api/routes.json` is, and errors appear in the editor;
  - a payload is checked on the host for every emit;
  - a payload that fails validation is refused with no broker copy, no dispatch and a `published: false` result naming the contract.
- **The contract digest** is the SHA-256 of one canonical `publishes` entry. It changes only when that entry changes.

### 3. Emission and results

`events.emit(name, payload)` keeps its signature. Its result gains fields, and the existing ones keep their meaning:

```text
{ published, eventId, topic, error,                // as today: the broker copy
  declared: true, contract: { name, version },     // a declared event
  dispatched, dropped }                            // host delivery: subscriptions scheduled, and refused or full
```

`dispatched` counts subscriptions scheduled for delivery, not processed. While the broker is down, a declared event still dispatches locally (`published: false, dispatched: n`). This is a new, separately named outcome, not a change to `published`. *(Decision 5.)*

### 4. Producer identity

The authorization subject is the **installed automation id**, together with the active deployment generation and the contract digest of the emitted event. The host reads all three when `emit` runs: the id and generation from the execution context, and the digest from the registered rule's active deployment. `package.id` is a display label only. Two installations of the same package are different producers.

### 5. Subscriptions

A new table, `project_event_subscriptions` (migration 029), holds one row per consumer slot:

| Column | Meaning |
|---|---|
| `subscriber_automation_id` | The consumer (cascade on delete) |
| `alias` | The consumer's declared slot; unique per subscriber |
| `producer_automation_id` | The exact producer, never a name or package id |
| `event_name`, `event_version`, `contract_digest` | What was approved |
| `status` | `pending`, `approved`, `stale`, `unavailable` |
| `status_reason` | Why it is not `approved` |
| `approved_by`, `approved_at`, `created_at`, `updated_at` | Who decided, and when |

- **Created `pending`**, when an admin chooses a producer for a declared alias. Nothing is delivered until it is `approved`.
- **`stale`** when the producer activates a deployment whose digest for that event differs from the approved one, or the consumer's declaration of the alias changes. A stale subscription delivers nothing and needs approval again. A new schema never silently inherits an old approval.
- **`unavailable`** when the producer is deleted or no longer declares the event. The row stays, with its reason, so the consumer shows why it is not receiving anything; if the alias is rebound, the row is reused. *(Decision 7.)*
- **Re-evaluated by the activation service** whenever either side activates a deployment, including F2 restore. If the digest matches, an approved subscription continues across a restore. A restore never re-approves a stale or unavailable one.
- **Never exported.** An F1 package carries only the declaration file; a subscription is local configuration, like a device binding.
- **Who approves:** admins only in v1, whatever the tabs of the two automations. An approval is a cross-automation data flow that no existing tab permission models. *(Decision 4.)*

### 6. Delivering to the consumer

An automation has one trigger type. The proposal adds one: `events`. An automation with this trigger runs when any of its approved subscriptions delivers. It receives:

```text
context.event = {
  alias, name, version, payload,                       // payload validated against the approved contract
  eventId, receivedAt,                                 // receivedAt: the host clock at dispatch
  producer: { automationId, deploymentGeneration },    // attested by the host
  causationId, traceId, depth                          // from the producer's execution context
}
```

`context.state` is the payload, as today, and `context.meta` is the same host-built metadata, so existing Logic patterns still read. Nothing in `context.event` comes from a broker message. The alternative is a subscription as a second wake source next to any trigger type. It is more flexible, but it changes the one-trigger model the engine, editor, packages and F2 deployment content all assume. *(Decision 6.)*

### 7. Authorization and checks at delivery

At dispatch, for each approved subscription to the emitted producer, name and version, the host checks that:

- the subscriber exists, is enabled and is running its active deployment (D2 runtime `running`);
- its active deployment still declares the alias;
- the approved digest equals the one emitted;
- the producer still exists (F2-T1 already refuses a deleted producer's emit).

The delivery then goes through the subscriber's own `ExecutionGate` queue as a discrete occurrence, with the D2 `isCurrent` check at dequeue. Everything the consumer does afterwards goes through its own `AutomationScopeResolver` and `CommandService`. An event grants no device, Shared State, Data Store or credential access, and none of the producer's state.

### 8. Limits

- **Causal depth 16**, now from the host-attested chain on the declared path.
- **Fan-out:** at most 32 approved subscriptions per producer event.
- **Rate:** each producer is limited per declared event (proposed 20 per second, burst 40), counted on the host. Excess emits are refused with a result that says so.
- **Gate:** the existing queue limit of 3 per subscriber stands. A drop is counted per subscription.
- **Payload size:** the 64 KiB envelope limit remains.
- **Metrics:** emitted, refused (by reason), dispatched, dropped and delivered, labelled by producer and subscription id. No payload or alias text goes into metrics labels.

*(Decision 8: the numbers.)*

### 9. Compatibility

- **Legacy events:** unchanged. A project without `contracts/events.json` behaves exactly as today. Its broker copy, topic triggers and the simulator are untouched, and the provenance caveat in the reference stays.
- **Declared events** are also mirrored to the broker for legacy listeners. A legacy topic trigger on `aeolus/events/A/tank.low` still fires from the broker copy and still gets diagnostic-only metadata.
- **F1:** the declaration file travels as a project file. Inspecting a package could list its declared events (E3); importing one creates no subscription. The strict package schema does not change.
- **F2:** the declaration file is part of the deployment fingerprint, so a contract change is a new deployment. Restore and activation re-evaluate subscriptions (§5).
- **Project APIs:** unchanged. GET handlers still cannot emit, and an API grant does not grant an event subscription.
- **F5:** out of scope. Cross-site events would build on these declarations later, through their own protocol.

## Invariants

1. A declared subscription receives only events dispatched by the host from the producer's own execution. Nothing received from the broker reaches it.
2. The producer identity in `context.event` is the installed automation id and generation read on the host, never from a payload, topic or envelope.
3. A payload delivered to a declared subscriber satisfies the approved contract, checked on the host before dispatch.
4. Approval is per exact producer, event, version and digest. Nothing widens it implicitly: not a new deployment, a restore, an import, a package or a matching name.
5. An event grants the consumer no authority. Its actions stay within its own scope, and its evidence records its own commands.
6. Delivery is best effort and never replayed: not after a restart, a broker reconnect, a restore or a re-approval.
7. Legacy events keep their current meaning, and their metadata stays diagnostic.
8. Every limit has a counted, visible outcome; nothing loops or drops silently.

## Decisions needed

1. **Trusted path:** host dispatch from `events.emit` for declared events, the broker copy kept for legacy listeners, and declared subscriptions never fed from the broker (§1).
2. **Names and schema:** lowercase dot-separated declared names without `/`, and the Project API schema subset moved to a shared module (§2).
3. **Strict mode:** a project that declares events may emit only declared names by default, with an explicit `"strict": false` for gradual adoption (§2).
4. **Approval authority:** admins only in v1 (§5).
5. **Broker outage:** declared events dispatch locally while the broker is down, reported as `dispatched` alongside `published: false` (§3).
6. **Consumer trigger:** a new `events` trigger type, rather than subscriptions as a second wake source (§6).
7. **Producer deletion:** keep the subscription row as `unavailable` rather than cascading it away (§5).
8. **Limits:** fan-out 32, rate 20 per second (burst 40) per producer event, and the existing depth, gate and envelope bounds (§8).
9. **Tracked issues below:** whether any of them is fixed alongside F3 or separately.

## Tracked issues outside F3

Found during D0. They are present behaviour, not caused by F3, and F3's trusted path does not depend on fixing them.

| Id | Issue | Proposed handling |
|---|---|---|
| F3-T1 | No broker security mode writes an ACL. In Shared Password and Per-Device modes every authenticated client may publish anywhere, including `aeolus/acks/#`, the acknowledgement control plane the REST policy protects. | Separate broker security review. The ack forgery risk is not about events. |
| F3-T2 | Admins may publish, and retain, on `aeolus/events/` through `POST /api/mqtt/publish` and custom UI `publish()`. A retained forged event is redelivered at every backend reconnect. | Add `aeolus/events/` to the reserved prefixes, or at least refuse `retain` there. Small and separable. |
| F3-T3 | An unrestricted automation's `mqtt.publish` takes any topic, including `aeolus/events/` and `aeolus/acks/`. | Apply the reserved prefixes to `handlePublish` for automation sources. |
| F3-T4 | A received envelope's claimed `source` is persisted as the consumer's command-evidence trigger (`trigger_kind`, `trigger_id`), and its `depth` resets the causal guard. | Record broker-received provenance as unverified in evidence, or stop persisting it. On the declared path F3 makes it attested. |
| F3-T5 | Automation events bypass scope admission: a scoped automation in any tab receives every event its topic pattern matches, from any producer. | Declared subscriptions add an approval. Changing the legacy path is a compatibility decision. |

## Stage boundaries

- **D0 (this document, for review):** inventory, the baseline proof, the proposed design and ADR-0029. No product change and no migration.
- **E1 (needs approval):** the declaration parser, the shared schema subset, strict mode and host validation at emit, with legacy mode unchanged. No subscriptions.
- **E2 (needs approval):** migration 029, subscriptions, approval, host dispatch, the `events` trigger, activation-service re-evaluation, limits and metrics. Tested under broker outage, restart and forgery.
- **E3 (needs approval):** the contracts panel, the bindings view, typed completions, package inspection, docs, an E2E test with two applications, and a Pi run with a real broker.

## Integration test proposal

| Scenario | Proof | Stage |
|---|---|---|
| An arbitrary MQTT client publishes an envelope claiming A | No delivery to a declared subscriber of A; the legacy topic trigger behaves as today | E2 |
| A strict project emits an undeclared event | Refused; no broker copy, no dispatch | E1 |
| A payload violates the schema, is too large, or is not JSON | Bounded refusal; no broker copy, no subscriber execution | E1 |
| Two installations of one package publish the same event | The subscription receives only from the approved installation | E2 |
| The producer's contract changes, or it is restored to a version with another digest | The subscription goes `stale` and delivers nothing until approved again; a restore to the same digest continues | E2 |
| The producer is deleted, or stops declaring the event | `unavailable` with a reason; nothing delivered | E2 |
| The subscriber sends a device command when it handles an event | Its own scope, `CommandService` and evidence apply; the evidence names the attested producer | E2 |
| The broker is down, or the host is killed with SIGKILL | Local dispatch reported truthfully; nothing replayed after restart; approved subscriptions restored | E2 |
| An event cycle between two projects | Stopped by host-attested depth; fan-out and rate limits counted | E2 |
| A package carrying declarations is imported | Source only; no subscription until an admin approves one locally | E2/E3 |
| An API GET handler tries to emit | Still a ReferenceError in the API sandbox | E1 |
| Two applications on a Pi with a real broker | The producer emits; the consumer shows the event; disabling, unapproving or spoofing stops trusted delivery; a restart replays nothing | E3 |

# Declared application events (F3)

To pass a tank reading from one project to another, follow [Connect two automations with a declared event](../how-to/connect-automation-events.md). This record covers the design and validation.

**Status:** design approved for staged implementation; **E1 is implemented and accepted** at `62596f9` ([E1 as built](#e1-as-built)). **E2 is implemented** (§6 to §9, the [test plan](#e2-test-plan), the [checkpoints](#e2-checkpoints-and-acceptance-gates) and the [open decisions](#open-decisions-for-the-e2-review)). **E2-C1 is accepted** at `d85874c` ([E2-C1 as built](#e2-c1-as-built)). **E2-C2 is accepted** at `3ffa9f1` ([E2-C2 as built](#e2-c2-as-built)). **E2-C3 is accepted** at `91e50fe` ([E2-C3 as built](#e2-c3-as-built)). **E2-C4 (Pi validation) is accepted and closed** (21 December 2026, owner decision under a revised evidence scope; [the decision](#decision-c4-accepted-and-closed-21-december-2026)). The original 200-per-second × 32 target failed on the x86-64 baseline and is not a release requirement. The formal Pi run was not made, and the harness's formal result stays NOT ASSESSED. **E3 is implemented and awaiting [two-app validation on a Pi with a real broker](../TESTING.md#declared-events-on-a-raspberry-pi).** The D0 inventory was taken at `03762cb`, when the latest migration was 028; E1 adds no migration. The decision record is [ADR-0029](../adr/0029-declared-application-events.md).

Decisions 1 to 9 were provisionally approved on 19 December 2026. The E1 review approved decisions 10 to 12, approved decision 13 provisionally, and added two amendments:

- **A:** an execution of an older generation must not emit a declared event under a newer contract, and eligibility after a disable, drain, delete or registration failure is defined ([§4a](#4a-who-may-emit-a-declared-event));
- **B:** the contract digest covers only the security-relevant name, version and schema ([§3](#3-declarations-contractseventsjson)).

> **F3-T1 is not closed by this design.** No broker security mode writes an ACL, so in Shared Password and Per-Device modes any authenticated client can publish on `aeolus/acks/#`, the command acknowledgement namespace. The trusted event path does not use the broker, so it is safe without ACLs, but the acknowledgement risk remains. It is tracked as a separate security issue ([Tracked issues](#tracked-issues-outside-f3)).

## The promise

Automation Project A declares that it publishes `tank.low` with a bounded payload schema. Project B declares that it consumes `tank.low`, and an admin approves B's subscription to one specific installed producer, A. When A emits, the host checks the payload against A's active declared contract. It delivers the event to B only through that approved subscription, with the producer identity attested by the host. A broker client that forges the JSON envelope cannot impersonate A. B still acts only with its own device and data permissions.

Events are occurrences, not current truth. "Latest tank level" stays in Shared State, collections in the Data Store, internal memory in automation state, and physical outcomes in Command Evidence. Delivery is local and best effort: no durable queue, no replay, no exactly-once and no global ordering.

## How it worked at D0 (code-path inventory)

The behaviour and file paths below describe the system before F3. [E1](#e1-as-built) changed the size bounds and added declared events. [E2-C3](#e2-c3-as-built) added local delivery for approved subscriptions. Today [messaging setup](../../src/bootstrap/messaging.ts) sets the broker filters and the [automation runtime](../../src/bootstrap/automation-runtime.ts) connects the event service.

### Emission

- **`events.emit(name, payload)`** is a sandbox global for automation Logic. It is exposed only when an `AutomationEventService` is wired (`src/index.ts`), and scoped automations get it too (`src/automations/sandbox.ts`, `setEventsRefs`). The host callback re-enters the execution context it captured, then calls `AutomationEventService.emit` (`src/automations/automation-event-service.ts`).
- **Producer identity is host-derived.** `emit` reads `automationId` from the in-process execution context (`currentExecutionContext()`), never from the caller. The topic is `aeolus/events/<automationId>/<name>`, and `meta.source` is `{ kind: "automation", id: <automationId> }`. Logic cannot choose either.
- **Name rules** (`isValidEventName`): 1 to 128 characters, segments separated by `/`, each segment `[A-Za-z0-9_.-]+`. `.` and `..` segments, empty segments and wildcards are refused.
- **Envelope** `aeolus.automation-event.v1`: `{ schema, name, payload, meta }`. `meta` comes from `newEventMetadata` (`src/core/event-metadata.ts`): `eventId`, `timestamp`, `source`, `ruleId`, `executionId`, `causationId` (the triggering event's id), `traceId` and `depth`.
- **Bounds:** the serialised envelope is limited to `MAX_ENVELOPE_BYTES` (64 KiB), but the check compares `serialized.length`, which counts UTF-16 code units, not bytes. A payload of three-byte characters goes out at nearly three times the limit in UTF-8 (F3-T6, closed in E1). Causal depth is the trigger's `depth + 1` and is refused above 16. A payload that cannot be serialised is refused.
- **Transport:** `MqttService.publish`, QoS 0, not retained, with a 30 s message expiry.
- **Result:** `{ published, eventId?, topic?, error? }`. `published: true` means only that the local MQTT client accepted the publish. With the broker down, `publish` throws and `emit` returns `published: false`.
- **Other refusals:** outside an execution context; after the automation was deleted (F2-T1's per-call check in the sandbox).
- **Not available** in Project API handlers. Their sandbox exposes no `events`, `mqtt` or devices (`src/project-api/api-sandbox.ts`, ADR-0027).

### Ingest and delivery

- **The only delivery path is the broker round trip.** The backend subscribes to `aeolus/events/#` (`automationEventTopicFilter`, `src/index.ts`). `MqttService.handleMessage` routes that namespace to `handleAutomationEvent`, which calls `parseAutomationEventEnvelope` and emits `AUTOMATION_EVENT` on the internal bus. It never creates device state or Device Registry entries.
- **No size bound on ingest.** `handleMessage` turns any payload into a string and `JSON.parse`s it. Only the broker's own packet limit applies, and the configuration Aeolus writes sets none (F3-T7, closed in E1 for the backend; the broker limit remains with F3-T1).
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

`src/__integration__/f3-d0-baseline.integration.test.ts` (5 tests, real isolated-vm, no product change) runs the real event service, MQTT ingest boundary, engine, command service and command history:

1. **Emission is host-attributed.** The producer's event goes to `aeolus/events/producer-a/tank.low` with `meta.source.id` `producer-a`. Logic's attempt to emit `../consumer-b/tank.low` is refused, and a `sourceRuleId` claim in the payload stays plain data.
2. **Delivery goes only through the broker.** The emitted event reaches no other automation until the broker's copy is handed back to Aeolus' ingest. With the broker down, nothing is published and nothing is delivered locally.
3. **Proof of spoof.** An envelope built by any broker client, claiming `producer-a`, triggers the consumer exactly as the real event does: the same context and the same durable command-evidence trigger fields. An envelope whose claimed source contradicts the topic's producer segment is accepted as is. A forged `depth: 0` resets the causal-depth guard for the consumer's own events.
4. **Sizes.** ASCII over 64 KiB is refused, but 60,000 three-byte characters pass the code-unit check and go out as more than 180,000 bytes. A 512 KiB envelope arriving from the broker is parsed and delivered. (Since E1 this test proves the opposite: both are refused or dropped.)
5. **Who can publish.** The REST policy lets an admin publish, and retain, on `aeolus/events/` but not `aeolus/acks/`. An unrestricted automation's `mqtt.publish` reaches the namespace; a scoped one is refused. Neither broker configuration (open, or authenticated for Shared Password and Per-Device) contains an ACL.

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
| Lifecycle with F2 | None | Re-evaluated whenever the producer or consumer activates a new deployment, including restore. A change can only take an approval away; nothing but a new admin approval grants one |
| Trusted provenance | `context.meta` and command evidence carry whatever arrived | Host-generated provenance (producer, generation, contract, causation, depth) in `context.event` and in evidence, marked verified; legacy MQTT metadata marked unverified |
| Limits | Depth 16 (forgeable), envelope 64 KiB in code units, gate queue 3, nothing on ingest | Host-tracked depth, per-producer and installation rate limits, bounded fan-out and dispatch, byte-accurate size limits, a counter for every refusal and drop |
| Truthful results | `published` | `published` unchanged, plus local dispatch results, which hold even while the broker is down |

## Design

### 1. The trusted path: host dispatch, broker copy unchanged

`events.emit` keeps its current behaviour: the broker copy is still published with the same envelope for legacy topic triggers, the simulator and external listeners. For a **declared** event, `emit` additionally validates the payload against the producer's active contract. It then hands the event to a host dispatcher in the same process, which delivers it to approved subscriptions.

The two paths are separate, with their own authorization and their own dispatch:

| | Trusted (declared subscriptions) | Legacy (topic triggers) |
|---|---|---|
| Source | The host dispatcher, called synchronously from the producer's `events.emit` | `AUTOMATION_EVENT` from `MqttService` ingest, i.e. whatever the broker delivered |
| Consumers | Rules with trigger type `events` only | Rules with a topic pattern (`mqtt`), as today |
| Authorization | An approved subscription row, checked at dispatch (§8) | None, as today |
| Provenance | Host-generated (§2), verified | The received envelope, unverified |
| Gate identity | `events:<subscriptionId>:<eventId>` | The received event id, as today |

- **An `events` rule never wakes on the legacy path.** `evaluate` (device state) and `evaluateAutomationEvent` (broker events) skip it. It has no topic pattern, so nothing can match it. It is also excluded from Shared State evaluation.
- **A topic rule never receives a host dispatch.** The dispatcher looks only at subscription rows, and a subscription can only belong to an `events` rule. A rule has one trigger type, so it can't be on both paths.
- **No echo and no deduplication.** Aeolus receives its own broker copy of a declared event, and that copy reaches only topic rules. A declared subscriber therefore runs once per dispatch, and a legacy subscriber once per broker delivery. A test pins both counts (see the [E2 test plan](#e2-test-plan)).
- **A forged envelope reaches only legacy listeners**, exactly as today, and never a declared subscription. That holds in every broker mode, with no broker configuration.
- **The broker alternative (ACLs on `aeolus/events/#`) is rejected for v1.** Open mode has no identity to bind. Shared Password gives every device the same identity. Per-Device has no ACLs today (F3-T1). Even with ACLs, a broker credential would be authenticated, not an automation.

### 2. Trusted provenance

The host generates provenance for every trusted delivery from the producer's own execution. Nothing in it is read from a broker message, a payload or a topic.

- **Producer:** `automationId`, `deploymentGeneration` and activation instance from the producer's `ActiveExecutionContext`, and the contract digest from the contracts in that same context (§4a).
- **Event:** a new `eventId` generated by the host, the declared `name` and `version`, and `emittedAt` from the host clock.
- **Causation:** the trusted chain is tracked separately from legacy metadata. A trusted delivery starts its consumer's execution with a host-held record of the chain (`trustedEvent`, §7.3). When a declared event is emitted:
  - from an execution started by a trusted delivery, its depth is that chain's `depth + 1`, with the same `traceId`, and `causationId` is the parent's event id;
  - from any other execution, a new chain starts: depth 1, `traceId` = its own event id, and `causationId` is absent. That covers cron, MQTT device state, Shared State, a UI fire, and a legacy broker event.

  A legacy broker event's `meta.depth` is never used for the trusted chain, so a forged depth cannot reset it. A cycle that passes through the legacy path does start a new trusted chain at that hop. The per-producer rate limit is what bounds such a cycle (§9).
- **Delivered as** `context.event` (§7), and as the consumer execution's trigger metadata, flagged trusted.

**Immediate provenance and upstream causes (decision 10).** The host can attest only what it saw:

- **Verified, immediate:** producer automation X, on deployment generation G, emitted event E under contract digest D, at host time T. This holds whatever caused X to run.
- **Upstream cause, verified only if host-attested:** why X ran. A cron tick, a Shared State change, a UI fire, REST, or a trusted delivery is host-attested. A device state message or a legacy broker event is an MQTT claim, and stays unverified however many trusted hops follow it.

So the trusted event carries `cause: { provenance: "host" | "mqtt", kind }` for the producer's own trigger, where `kind` is the path the host saw (`trusted-event`, `cron`, `shared-state`, `fire`, `service-trigger`, `device-state` or `broker-event`), never an id taken from a message. An event emitted because of an MQTT message is a trusted event with an unverified cause, and the UI, evidence and reference say both things. Nothing describes the chain as trusted end to end unless every hop was host-attested. A trusted event also never copies identifiers from an MQTT cause into its verified fields.

**Command evidence** distinguishes the two: migration 029 records `host` or `mqtt` provenance for every command's trigger, and for a trusted event the producer's generation, the subscription and the provenance of the producer's own cause, so evidence can show "verified producer, unverified upstream cause". The columns are in §6.1 and how each path is classified in §7.3.

For `mqtt` provenance, `trigger_kind` and `trigger_id` keep recording what the message claimed. The evidence UI and the API reference label them "claimed by an MQTT message, not verified". The reference must never describe broker metadata as authenticated. A verified trigger shows the attested producer and generation. This also resolves F3-T4 for evidence; the legacy causal-depth reset stays as tracked.

### 3. Declarations: `contracts/events.json`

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

- **Names** are lowercase, dot-separated segments `[a-z][a-z0-9-]*`, at most 8 segments and 64 characters (`tank.low`, `pump.fault-cleared`). Every declared name is also a valid legacy name, so the broker copy keeps the same topic form. A `/` is not allowed, so a declared name cannot collide with the legacy demo names.
- **Versions** are integers from 1.
- **Schemas** use the Project API response subset, moved to a shared pure module that both features import. Declaring a schema grants no capability. The limits are at most 8 KiB and depth 8 per schema, and 32 KiB for the file.
- **Caps:** at most 32 published events and 32 subscription aliases. Aliases match `[a-z][a-zA-Z0-9]{0,31}`, and an alias is unique within the file.
- **No site data.** The schema is strict: a subscription entry has only `alias`, `event`, `version` and an optional `description`. A producer automation id, package id, slug or device is refused as an unknown key, so a declaration cannot name or pre-select a producer (§10).
- **`strict`** (default `true` when the file declares any `publishes`): every `events.emit` from the project must name a declared event. An undeclared name is refused with no broker or subscriber effect. With `"strict": false`, undeclared names keep the legacy behaviour, which lets an existing project adopt contracts gradually.
- **Validation:**
  - the file is checked on every save, as `api/routes.json` is, and errors appear in the editor;
  - a payload is checked on the host for every emit;
  - a payload that fails validation is refused with no broker copy, no dispatch and a `published: false` result naming the contract.
- **The contract digest (amendment B)** is the SHA-256 of the canonical JSON of `{ name, version, schema }` for one published event. Canonical means object keys sorted and every `description` removed, at any depth of the schema (`withoutDocumentation`). The entry's own `description` is not part of it either. Rewording documentation or reordering keys therefore keeps the digest, and an approval stays valid. Any change to the name, the version or what the schema accepts changes it. The file itself is still deployable content, so a description change is a new deployment (F2) with the same digest.
- **One version per name.** `events.emit(name, …)` names no version, so a file declares each name once.

### 4. Emission, results and sizes

`events.emit(name, payload)` keeps its signature. Its result gains fields, and the existing ones keep their meaning:

```text
{ published, eventId, topic, error,                // as today: the broker copy
  declared: true, contract: { name, version },     // a declared event
  dispatched, dropped }                            // host delivery: subscriptions scheduled, and refused or full
```

`dispatched` counts subscriptions scheduled for delivery, not processed. While the broker is down, a declared event still dispatches locally (`published: false, dispatched: n`). This is a new, separately named outcome, not a change to `published`.

In E1 the result already has `reason` (a stable refusal code), `declared` and `contract`; `dispatched` and `dropped` arrive with dispatch in E2, with the refusal reasons `rate-limited` (§9) and the drop reasons in §8.

**Sizes are measured in UTF-8 bytes** (decision 12, F3-T6). For declared events, the payload's JSON is at most 16 KiB and the envelope at most 64 KiB, both measured with `Buffer.byteLength(…, "utf8")`. The legacy envelope check also counts bytes from E1. That refuses a non-ASCII legacy event between 64 KiB in bytes and 64 Ki code units, which was accepted before, so the changelog says so. On ingest, a message on the event namespace larger than 64 KiB is dropped before the incoming `Buffer` is decoded or parsed, counted, and logged at most once a minute (F3-T7).

### 4a. Who may emit a declared event

Amendment A. A declared emit is allowed only from an execution of the automation's **current activation**: its active, running generation, registered by the same activation instance the execution started under. The activation service answers this at emit time (`eventEmissionEligibility`), from the generation and activation instance recorded in the execution context when the execution started.

The **activation instance** is an ephemeral number the activation service gives every registration, including each registration of the same generation: a save, a re-enable, a resume after a drain, the end of a restore (completed or refused) and startup. It is stamped on the rule object, and the engine copies it into each execution's context. It lives in memory only and is never written to execution or command evidence, which keep recording the generation alone.

| Situation of the automation | Result |
|---|---|
| Running, and the execution's generation and activation instance are the current ones | allowed |
| Running a newer generation (a save or restore activated one while this execution was running) | `superseded` |
| Running the same generation under a later activation (disabled and enabled again, drained and resumed, or a restore that timed out or was refused, while this execution was running) | `superseded` |
| Disabled | `disabled` |
| Draining, drained, or held by a restore lease | `paused` |
| Deleted, not yet reconciled, or not running for any other reason (registration failure, projection mismatch, missing deployment, schedule not started) | `not-running` |

- **Nothing is cancelled.** A superseded, disabled or paused execution runs to the end, its commands are sent and recorded, and its execution history keeps its generation, as in F2. Only its declared emits are refused, including any after the automation is running again.
- **No mixing of generations.** Each execution uses the contracts of the deployment it started on, carried in its execution context. An older execution is refused rather than allowed to emit under either its own contract or the newer one, so subscribers never see two digests of one event interleaved.
- **Contracts come from the verified deployment.** At registration the activation service reads them from exactly the deployment content it has just verified against the fingerprint, so a rule and its contracts always belong to one generation. Contracts that fail to parse at registration (possible only for content that reached storage without a save, since saves validate them) leave the automation `not-running` with `registration-failed`.
- **Legacy events are not affected.** An undeclared name in a non-strict project, or any name in a project without contracts, keeps the D0 behaviour; F2-T1 still refuses every emit after a delete.
- **Order of checks:** context, legacy name rules, strict mode, depth, eligibility, then the payload (JSON round trip, the 16 KiB byte limit, the schema), then the envelope limit and the broker. What is sent is the validated value from the round trip, not the original object.

### 5. Producer identity

The authorization subject is the **installed automation id**, together with the active deployment generation and the contract digest of the emitted event, all read on the host (§2). `package.id` is a display label only. Two installations of the same package are different producers. Deleting a producer and creating another, even from the same package, gives a new id that no existing subscription names.

### 6. Subscriptions and approvals (E2 design, for review)

#### 6.1 Migration 029

Migration 029 adds two tables and four evidence columns. It changes no existing row, and running it again changes nothing.

**`project_event_subscriptions`**: one row per declared consumer slot that an admin has bound.

| Column | Type and constraint | Meaning |
|---|---|---|
| `id` | `TEXT PRIMARY KEY` | Stable subscription id (UUID), used in gate identity, decisions and the journal |
| `subscriber_automation_id` | `TEXT NOT NULL REFERENCES automation_rules(id) ON DELETE CASCADE` | The consumer |
| `alias` | `TEXT NOT NULL CHECK (length(alias) BETWEEN 1 AND 32)` | The consumer's declared slot |
| `event_name` | `TEXT NOT NULL CHECK (length(event_name) BETWEEN 1 AND 64)` | What the alias declares |
| `event_version` | `INTEGER NOT NULL CHECK (event_version >= 1)` | |
| `producer_automation_id` | `TEXT REFERENCES automation_rules(id) ON DELETE SET NULL` | The bound producer. Dispatch matches only this column |
| `producer_ref` | `TEXT NOT NULL` | The producer id as bound, for display and audit only. Never matched, so an id that reappears (a golden reset, a restored row) is not the bound producer |
| `status` | `TEXT NOT NULL CHECK (status IN ('pending','approved','stale','unavailable','withdrawn'))` | §6.2 |
| `status_reason` | `TEXT CHECK (status_reason IS NULL OR status_reason IN (…))` | Why it is not `approved` (§6.2) |
| `approval_id` | `TEXT` | The approval in force: set only while `approved` |
| `approved_digest` | `TEXT CHECK (approved_digest IS NULL OR length(approved_digest) = 64)` | The producer's contract digest that approval binds |
| `approved_at`, `approved_by` | `INTEGER`, `TEXT` | When and by whom |
| `revision` | `INTEGER NOT NULL DEFAULT 1` | For `If-Match`, as automations use |
| `created_at`, `updated_at` | `INTEGER NOT NULL` | |

- `UNIQUE (subscriber_automation_id, alias)`.
- `CHECK ((status = 'approved') = (approval_id IS NOT NULL AND approved_digest IS NOT NULL AND approved_at IS NOT NULL AND producer_automation_id IS NOT NULL))`: an approval exists exactly while the row is `approved`, and never without a live producer.
- `CHECK (subscriber_automation_id IS NOT producer_automation_id)`: no self-subscription (open decision E2-5).
- Partial index for dispatch: `(producer_automation_id, event_name, event_version) WHERE status = 'approved'`.
- Indexes for re-evaluation: `(subscriber_automation_id)` and `(producer_automation_id)`.
- Fan-out triggers on `INSERT` and on `UPDATE OF status, producer_automation_id, event_name, event_version`: a 33rd approved row for one `(producer_automation_id, event_name, event_version)` is refused, whichever column changed.
- **Approval identity triggers**, so direct SQL cannot widen authority:
  - entering `approved` (by `INSERT` or `UPDATE`) needs an `approve` decision with this approval id for exactly this row, producer, event, version, digest, time and actor; an id that was ever ended, or is in force on another row, is refused, and the bound producer must still exist;
  - an approved row's subscriber, alias, event, version, producer, approval id, digest, time and approver cannot change in place, so it cannot be rebound or re-approved, and a producer delete cannot null its producer;
  - an approval ends only if a reduction decision naming it and its journal sequence was written first, and without changing the binding in the same statement;
  - an approved row cannot be deleted, so deleting either automation fails until its approvals are ended through the journal.

**`project_event_subscription_decisions`**: append-only, the audit view of every decision and every reduction.

| Column | Meaning |
|---|---|
| `seq` | `INTEGER PRIMARY KEY AUTOINCREMENT`: order |
| `id` | `TEXT NOT NULL UNIQUE` (UUID). The `approval_id` for an `approve` decision |
| `subscription_id`, `subscriber_automation_id`, `alias`, `producer_ref`, `event_name`, `event_version` | Copied, not referenced, so the record outlives the rows it describes |
| `kind` | `bind`, `rebind`, `approve`, `withdraw`, `stale`, `unavailable`, `subscriber-deleted`, `recovery` |
| `digest` | The digest approved, or the one in force when the approval ended |
| `ended_approval_id` | For a reduction: the approval it ended |
| `reason` | The `status_reason` it set |
| `actor` | The admin's user id, or `system:activation`, `system:startup`, `system:access-journal` |
| `journal_seq` | The durable record of a reduction: the intent's sequence on the live path and in replay, or, for a recovery that replaced the journal, the new journal's start epoch, which its genesis records. A `CHECK` requires it on every decision that ends an approval; `NULL` only for additions and for changes to unapproved rows |
| `at` | Host time |

- No foreign keys: a decision outlives its subscription and both automations.
- Triggers refuse every `UPDATE` and `DELETE`. Retention is unbounded in v1. Volume is admin actions plus reductions of approved rows, so it stays small; a retention policy can come later.
- Index `(subscription_id, seq)`.
- **Not the authority record.** It is restored with the database, so it cannot prove a withdrawal on its own. The journal is the authority (§6a).

**`command_records`** gains four nullable columns. `NULL` means "not recorded" for every row made before the migration:

- `trigger_provenance` `CHECK IN ('host','mqtt')` (§7.3);
- `trigger_deployment_generation`: the producer's generation, for a trusted event;
- `trigger_cause_provenance` `CHECK IN ('host','mqtt')`: for a trusted event, how the *producer's* own trigger arrived (decision 10);
- `trigger_subscription_id`: the subscription that delivered a trusted event.

`execution_history` is unchanged; executions are linked to their commands by `execution_id` already.

#### 6.2 State machine

| Status | Meaning | `status_reason` values |
|---|---|---|
| `pending` | Bound to a producer, not approved | `NULL`, `rebound` |
| `approved` | An approval is in force for `approved_digest` | `NULL` |
| `stale` | An approval ended because a contract changed | `producer-contract-changed`, `consumer-declaration-changed` |
| `unavailable` | An approval ended, or none is possible, because a side no longer exists or declares the event | `producer-deleted`, `producer-not-declaring`, `alias-removed` |
| `withdrawn` | An admin, or recovery, ended it | `admin`, `access-recovery`, `subscriber-deleted` (replay only, §6a) |

Transitions. **Reductions** end an approval and are journaled (§6a). Additions and non-approved changes are not.

| From | To | By | Journaled |
|---|---|---|---|
| (none) | `pending` | An admin binds a declared alias to a producer | no |
| `pending`, `stale`, `unavailable`, `withdrawn` | `pending` (`rebound`) | An admin rebinds, to the same or another producer | no |
| `approved` | `pending` (`rebound`) | An admin rebinds | **yes** |
| `pending`, `stale`, `unavailable` | `approved` | **Only** an admin approval, naming the digest they reviewed (`expectedDigest`), which must be the producer's active digest now | no |
| `approved` | `stale` | The producer activates a deployment whose digest or version for the event differs; or the consumer's active deployment changes the alias's event or version | **yes** |
| `approved` | `unavailable` | The producer is deleted, or its active deployment no longer publishes the event; or the consumer's no longer declares the alias | **yes** |
| `pending`, `stale` | `unavailable` | The same causes, with no approval in force | no |
| `approved` | `withdrawn` | An admin withdraws | **yes** |
| `pending`, `stale`, `unavailable` | `withdrawn` | An admin withdraws | no |
| any | (row removed) | The subscriber is deleted (`ON DELETE CASCADE`) | **yes** when an approval was in force |

Rules:

- **Only the approval action enters `approved`.** The activation service, an F2 restore, startup, an import, replay and recovery can only move rows *out of* `approved`.
- **Non-reviving.** A row that is `stale` for digest D1 stays `stale` when the producer is restored to D1. `withdrawn` stays `withdrawn` until an admin rebinds. A consumer restored to a version that declares the alias again does not revive it either.
- **An approval binds the digest active at the moment.** The request carries `expectedDigest`, the digest the admin reviewed. If the producer's active digest differs, the approval is refused with `409 contract-changed` and nothing changes, as Project API publishing refuses an unreviewed change.
- **What an approval requires:** the producer exists and its active deployment publishes the event at the subscription's version; the consumer's active deployment declares the alias for that event and version; fewer than 32 approved rows exist for that producer event; machine access is not suspended (§6a). The consumer need not be running or use the `events` trigger yet: those are delivery admission, not authority (§8).
- **A consumer that is disabled, or whose trigger is not `events`, keeps its approval.** Like any disabled automation, it is admitted again when it runs. This is not a revival: nothing ended the approval.
- **F2 restore** is a new deployment. Re-evaluation compares the restored contracts with each approval exactly as for a save: a restore to the approved digest leaves it `approved`, a restore to any other digest makes it `stale`. Re-approval after a restore is an ordinary approval of the digest active then.

#### 6.3 Re-evaluation

The activation service already owns every deployment activation. E2 adds `planEventReductions(automationId, next)`. Given the contracts and trigger the automation is about to run, it lists every approval that would end, as an exact set of `{ subscriptionId, approvalId, to, reason }`. Each save path calls it **before** its transaction, then runs the transaction through the journal (§6a), applying the same reductions inside the transaction. The plan is computed and committed synchronously with nothing in between, as Project API publishing does.

| Path | What is compared |
|---|---|
| Save (`POST /api/automations`, `PUT …/project`, `PUT …/:id`) | The compiled `contracts/events.json` against the approvals where this automation is producer or subscriber |
| F2 restore | The restored content, after the drain, before the lease commits |
| Package install | Nothing: a new automation has no subscriptions |
| Package metadata | Nothing unless the file tree changed, which metadata cannot do |
| Delete | Every approval where it is producer (`unavailable`, `producer-deleted`) or subscriber (`subscriber-deleted`) |
| Startup | Every approved row against the active deployments, before any automation is registered (§6a) |

Startup re-evaluation covers what a save cannot: a deployment committed before a crash whose reductions were not, a direct database edit, or a database restored from a copy. Anything it ends is journaled like any other reduction.

#### 6.4 Approval API

Admin only, refused in the public demo, every mutation with `If-Match` on the subscription's `revision`:

| Method | Path | Effect |
|---|---|---|
| `GET` | `/api/automations/:id/event-subscriptions` | The consumer's declared aliases, each with its row (if any), status, reason, producer, approved digest, last delivery and last drop |
| `GET` | `/api/event-producers?event=&version=` | Automations whose active deployment publishes that event and version, with their digest and schema, for choosing a producer |
| `PUT` | `/api/automations/:id/event-subscriptions/:alias/binding` | `{ producerAutomationId }`: bind or rebind (→ `pending`) |
| `POST` | `/api/automations/:id/event-subscriptions/:alias/approve` | `{ expectedDigest }`: approve (→ `approved`) |
| `POST` | `/api/automations/:id/event-subscriptions/:alias/withdraw` | Withdraw (→ `withdrawn`) |

Each change writes its decision row in the same transaction and sends a configuration invalidation to admin WebSocket clients. The bindings view is E3; in E2 these routes are the interface.

### 6a. Surviving database rollback: the H3a journal (E2 design, for review)

Decision 11 asked that withdrawals and other reductions of event authority survive a database rollback, using the H3a access journal. E2 extends the journal; it adds no second mechanism.

**What is journaled.** Every transition out of `approved` in §6.2, whether an admin or the activation service caused it: a withdrawal, a rebind, `stale`, `unavailable`, and the deletion of a subscriber with an approval in force. Journaling the automatic reductions too is necessary: without it, restoring a copy of the database taken before a producer's contract change would bring back an approval the live system had ended (open decision E2-2). Additions (bind, approve) are never journaled; losing one in a rollback only removes authority.

**New operation.** One new op in `JOURNAL_OPS`, `event.subscriptions.reduce`, with targets:

```text
{ reductions: [{ subscriptionId, approvalId, to: "stale" | "unavailable" | "withdrawn" | "pending", reason }],
  at, by, cause: "admin" | "save" | "restore" | "delete" | "startup" }
```

- `checkTargets` validates it like every other op: ids are bounded strings, at most 2,048 reductions (a producer can hold 32 approvals for each of 32 events, and a subscriber 32), `to` and `reason` from the fixed sets, and `at` a positive time. Records hold ids and times only, never payloads or schemas.
- **Replay** (`applyReduction`) is keyed by the approval, not the row: `UPDATE project_event_subscriptions SET status = ?, status_reason = ?, approval_id = NULL, approved_digest = NULL … WHERE id = ? AND approval_id = ?`, with a `decisions` row (`actor = system:access-journal`, `journal_seq`). It is idempotent. It never touches a row whose approval is already gone or different, and never moves `withdrawn` back to anything. This is exact because every approval that ever ended has its own record: the only way into `approved` is a new approval with a new id.
- **Composite operations.** Deleting an automation that both serves a Project API and has event approvals is one intent. `api.delete` gains an optional `events` target with the same shape, as H3b's `user.delete` carries `approvals`. A historical `api.delete` record without it replays as before.
- **Recovery.** `access.recovery` also withdraws every approval with `approved_at <= at` (reason `access-recovery`). Replaying an old recovery record on new code can only withdraw more, never less. `liveMachineAuthority` and `AccessStatus.invalidates` gain `eventApprovals`, so the recovery page and CLI show what recovery will end, and `initialisation-required` counts approved subscriptions as live authority.

**Live path.** Each reduction runs `MachineAccessService.reduce(plan, apply)`: intent and fsync, then one SQLite transaction (the save or the admin change, the reductions, `epoch = seq`), then commit mark. This is H3a's protocol unchanged, with its mutex, its refusal inside an open transaction, and its fault points (`after-intent`, `in-transaction`, `after-db-commit`, `after-mark`).

**When the journal cannot record a reduction** (decision E2-3, revised). The H3a write-ahead rule holds without exception: **no reduction of event authority commits unless its intent is durable first.**

- If the intent cannot be written and fsynced, `reduce()` refuses: the whole transaction that needed it is refused and nothing changes. That covers a save, restore or delete that would end an approval, and an admin's withdrawal or rebind. The route answers `503`, with a message naming the journal, as disabling an automation that serves a published Project API does today.
- The same failure suspends machine access (`journal-unwritable`), and with it trusted delivery, so the approval that could not be ended delivers nothing while it stays in the database.
- A transaction that ends no approval is not affected: a save that changes no approved contract, a binding, a non-approved transition.
- While machine access is suspended for any reason other than `restore-detected`, the journal is not writable (`MachineAccessService.writable`), so every reduction is refused the same way. The `withAuthorityReduction` fallback that H3b uses for logouts is **not** used for events.
- **Why this is required.** At restart, H3a clears a `journal-unwritable` suspension by itself once the journal is writable again, with no recovery step. A reduction committed without a journal record would then exist only in the database, and restoring an older copy would bring the approval back with nothing to replay. Refusing keeps the invariant: every ended approval has a durable record.
- **After the journal is writable and the backend restarts**, delivery resumes under exactly the approvals the database holds, which are the ones nothing ended. A refused withdrawal has to be made again. A refused save has to be saved again; the dispatcher's digest check (§8) means a producer can never deliver under a contract other than the approved one meanwhile.
- **Startup re-evaluation** (§6.3) with an unusable journal applies nothing: delivery is suspended anyway, and the next start with a writable journal re-evaluates and journals. The dispatcher's digest backstop schedules nothing while suspended.

**Trusted delivery follows the machine-access state** (open decision E2-1). One authority state, one journal, one recovery:

| Machine access at startup or while running | Trusted event delivery | Approvals | Withdrawals and automatic reductions |
|---|---|---|---|
| Normal | Runs | Allowed | Journaled |
| Suspended, `restore-detected` (the journal is trusted; the database was older and the journal's reductions were replayed) | **Suspended** until recovery | Refused | Journaled |
| Suspended for any other reason: `journal-missing`, `journal-untrusted`, `journal-replaced`, `journal-older`, `journal-mismatch`, `journal-unwritable`, `initialisation-required`, `recovery-in-progress`, `keyring-recovered` | **Suspended**: until recovery, or for `journal-unwritable` until a restart finds the journal writable | Refused | **Refused**, with the transaction that needed them |
| After recovery | Runs | Allowed: every earlier approval was withdrawn, so each must be approved again | Journaled |

- A suspended dispatch delivers nothing and counts each refusal as `suspended`. Legacy events and the broker copy are unaffected.
- Clearing a suspension never restores an approval that was ended: recovery withdraws them all first, and the automatic clearing of `journal-unwritable` only resumes approvals that nothing ended, because no reduction could commit while it lasted.
- Dispatch reads the service's cached `suspended()` flag, which the service updates as soon as it fails while running.

**Startup order** (in `src/index.ts`):

1. H2 keyring, as today.
2. `startMachineAccess`: verify the journal, replay what the database missed (event reductions included), and decide suspension, as today.
3. **Subscription re-evaluation** (§6.3): end every approval inconsistent with the active deployments, through the journal.
4. `activation.startup()`: register automations. Nothing has run yet, so no emit can precede steps 2 and 3.
5. Enable the dispatcher, in the same synchronous startup step as 4. Until it is enabled, a declared emit is still validated and sent to the broker, but dispatches nothing (`dropped`, reason `not-ready`). `MachineAccessService.suspended()` is also `true` until `start()` settles, so dispatch fails closed before step 2 whatever the order.

**Crash points for one reduction** (the H3a matrix, applied to events):

| Interruption | Next start |
|---|---|
| Before the intent is durable | Nothing happened; the save or withdrawal was not made |
| After the intent, before or during the transaction | The intent is replayed: the reductions are applied, even though a save in the same transaction rolled back. A subscription may become `stale` while the producer still runs the approved digest. That errs toward less authority; the admin approves again |
| After the commit, before the mark | Marked committed; normal |
| Crash during replay | The replay transaction rolls back; replayed again |

**Key rotation and keyring loss** need nothing new. Event records go into the same key-aware segments: a rotation starts a new segment, `prune` keeps every key a retained segment uses, and replay verifies across keys. A lost keyring (H2 `recover`) suspends machine access (`keyring-recovered`), so trusted delivery is suspended until `access-recovery` withdraws every approval.

**Limits, as H3a's:** a rollback of the whole machine, or of the database and secrets volume together, cannot be detected on the host; `aeolus-secrets access-recovery --force` performs the same withdrawal deliberately.

### 7. The `events` trigger, execution context and evidence (E2 design, for review)

#### 7.1 Trigger type

- `AUTOMATION_TRIGGER_TYPES` (`src/core/types.ts`) gains `events`. The API schemas and the package codec both validate against that one list, and deployment content records the trigger type, so the new trigger is validated, packaged and fingerprinted like the others.
- An `events` rule has no topic and no cron expression. `wakesOnTopics` returns false for it, so device state and broker events never match it, and the Shared State path already accepts only `shared-state` rules. The only way it wakes from an event is a host dispatch (§8).
- A manual fire (`POST …/fire`) is still allowed, for testing. It runs with no `context.event`, and its commands record `trigger_provenance = 'host'` with the UI topic, as any fire does.
- **Packages:** the trigger enum is shared, so a package may carry `events` within `formatVersion` 1. An installation from before E2 refuses such a package with a `trigger.type` problem (open decision E2-8).
- **Frontend in E2:** the type unions, the trigger selector and the package and deployment descriptions accept and display `events`. Binding is through the API until the E3 bindings view.

#### 7.2 What the consumer receives

```text
context.event = {
  alias, name, version,
  payload,                                       // the validated JSON value, the same for every subscriber
  eventId, emittedAt, receivedAt,                // host clock
  producer: { automationId, deploymentGeneration },
  causationId, traceId, depth,                   // the trusted chain
  cause: { provenance: "host" | "mqtt", kind },  // how the producer's own trigger arrived (§2)
  trusted: true
}
context.state = payload (a non-object wrapped as { value })
context.topic = "events/<alias>"
context.meta  = host-generated: eventId, timestamp, source { kind: "automation", id: producer }, causationId, traceId, depth
```

- Every field is generated by the host from the producer's execution. Nothing comes from a broker message.
- `context.meta` is set from the same host values, so existing Logic that reads `context.meta.source` keeps working. On this path it is trusted; on the legacy paths it is still the received claim.
- `context.event` is built only by the dispatcher. `SandboxContext` gains the field, copied into the isolate like the rest, and no other path sets it. A test pins that a fire, a device event and a broker event never carry it.

#### 7.3 Execution context and provenance

`ActiveExecutionContext` gains:

- `triggerProvenance: "host" | "mqtt"`, set by the engine for every execution from the path that started it:

  | Path | Provenance |
  |---|---|
  | Trusted delivery, cron, Shared State change, manual fire | `host` |
  | Device state carrying MQTT metadata (`meta.source.kind = "mqtt-device"`) | `mqtt` |
  | Device state from a connector, or the admin REST service trigger (no MQTT metadata) | `host`: the host attests the connector instance or the admin route as the source, though not the external device's data |
  | Legacy broker Automation Event | `mqtt` |

- `trustedEvent`, only for a trusted delivery: `{ subscriptionId, eventId, traceId, depth, producer: { automationId, deploymentGeneration }, causeProvenance }`.

`CommandService` writes `trigger_provenance` from the context, and for a trusted delivery `trigger_deployment_generation`, `trigger_cause_provenance` and `trigger_subscription_id`. `trigger_kind` and `trigger_id` keep their meaning: for a trusted event they are `automation` and the producer's id, host-attested; for `mqtt` they are what the message claimed. The evidence UI and reference label MQTT-claimed triggers unverified, and a trusted event with an `mqtt` cause as "verified producer, unverified upstream cause".

#### 7.4 The trusted chain

- A declared emit from an execution with a `trustedEvent` has depth `trustedEvent.depth + 1`, the same `traceId`, and `causationId` the parent's event id. Any other declared emit starts a chain at depth 1, with its own event id as `traceId`.
- **For declared events, the legacy `triggerMeta.depth` is ignored** (open decision E2-10). Today the E1 code applies the legacy depth check to declared emits too, so a forged `depth` could reset it or, set high, refuse them. E2 checks declared emits against the trusted depth only, and refuses above 16. Legacy emits keep the legacy check.
- The broker copy of a declared event carries the trusted depth and trace in its envelope.

### 8. Trusted dispatch and consumer admission (E2 design, for review)

`events.emit` for a declared event runs these steps in order, synchronously:

1. The E1 checks: context, name, strict mode, then the trusted depth (§7.4), eligibility by generation and activation instance (§4a), the payload (JSON round trip, 16 KiB, schema), and the 64 KiB envelope.
2. **Rate limit**: one token from both buckets, atomically (§9). An empty bucket refuses the emit (`rate-limited`), with no dispatch and no broker copy.
3. **Dispatch** (below), which only enqueues.
4. **Broker copy**, as today. A broker failure sets `published: false` and does not undo the dispatch.
5. Result: `{ published, eventId, topic, declared, contract, dispatched, dropped }`.

**The dispatcher** (`src/automations/trusted-event-dispatcher.ts`) is called only from `AutomationEventService.emit`. Nothing subscribes it to the event bus or to MQTT, which is the broker isolation: no code path from `MqttService` reaches it. For each emit:

- If machine access is suspended, or startup has not enabled it, nothing is dispatched; every approved row is counted as dropped (`suspended`, `not-ready`).
- **Producer identity** is the emitting context's `automationId`. It is already eligible: its generation and activation instance are current (§4a). The contract is the one in its context, whose digest therefore equals the active digest.
- It reads the approved rows for `(producer, name, version)` through the partial index, with a prepared statement: at most 32 rows (open decision E2-11 records the alternative, an in-memory index). A row whose `approved_digest` differs from the emitted contract's is dropped (`stale`), and a journaled re-evaluation of that producer is scheduled for the next turn of the event loop (never inside the emit). The save path should already have made it `stale`, so this is a backstop.
- **Consumer admission**, per row, against the consumer's registered rule and runtime status:
  - the activation service reports it `running` (not stopped, paused, held by a restore or not running);
  - its registered rule has trigger type `events`;
  - the contracts on that rule (its running generation) declare the alias for this event and version;
  - its gate queue accepts the delivery.

  A failed check is a counted drop with its reason (`not-running`, `not-events-trigger`, `not-declared`, `queue-full`), never an error to the producer.
- **Enqueue:** `gate.submit` with gate identity `events:<subscriptionId>:<eventId>` and no coalescing key, because events are occurrences. Its `isCurrent` is checked when the delivery leaves the queue: the consumer's rule object is still the registered one (a save, disable, drain or restore since dispatch drops it, as F2-D2 does), the row still has the **same `approval_id`** (a withdrawal or rebind since dispatch drops it, even if re-approved), and machine access is still not suspended. A delivery dropped at dequeue is counted `superseded`.
- A delivery that starts runs to the end, like any execution: a withdrawal does not cancel it.
- What the consumer then does goes through its own `AutomationScopeResolver` and `CommandService`. An event grants it nothing.

### 9. Limits, overload and metrics (E2 design, for review)

**Rate limits** (decisions 8 and 13): in memory, reset at restart.

| Bucket | Key | Capacity | Refill |
|---|---|---|---|
| Producer event | `(producerAutomationId, eventName)` | 40 | 20 per second |
| Installation | all declared emits | 400 | 200 per second (provisional) |

- **Atomic:** `take()` refills both buckets from one monotonic clock reading, checks that both hold a token, then takes one from each, or from neither. It is synchronous, so no other emit interleaves.
- **Counted once per emit**, whatever the number of subscribers, and only after every validation (step 1 of §8).
- Applies whether or not anything subscribes.
- Legacy events have no bucket (decision 8).
- Memory is bounded (revised in C4, [E2-C4 as built](#e2-c4-as-built)): a producer bucket at capacity is the same as one never used, so it is never stored. At most `capacity + refill × 2 s` = 800 buckets can be below capacity at once with the defaults, and the map is swept of full buckets once it holds more than 1,600, and at least once per two-second refill window. A sweep never changes a decision.

**Bounded dispatch:**

- At most 32 approved rows per producer event (the approval check and the fan-out trigger, §6.1), so one emit does at most 32 admissions and 32 `gate.submit` calls and awaits nothing.
- The existing gate bounds the rest: 10 executions active across the installation, 3 queued per rule. Pending trusted deliveries never exceed 3 per `events` rule.
- A drop is never retried or replayed.

**Cycles:** the host-tracked depth limit of 16 stops a trusted cycle; each hop takes its producer's tokens, so a cycle of *k* producers runs at most 20 events per second per producer, and the installation bucket caps the total. A hop through the legacy path restarts the trusted depth, and the buckets still bound it.

**Observability:**

- Prometheus counters with only an `outcome` label (open decision E2-7; the D0 draft proposed producer, event and subscription labels, whose number of series grows with every automation and subscription):
  - `aeolus_declared_events_total{outcome}`: `accepted`, `undeclared`, `invalid_payload`, `payload_too_large`, `depth`, `rate_limited`, `superseded`, `disabled`, `paused`, `not_running`, `not_serializable`, `too_large`;
  - `aeolus_event_dispatch_total{outcome}`: `enqueued`, `delivered`, `suspended`, `not_ready`, `stale`, `not_running`, `not_events_trigger`, `not_declared`, `queue_full`, `superseded`;
  - `aeolus_event_ingest_oversize_dropped_total` (E1's counter, exported).
- Per subscription, in memory: counts of deliveries and of drops by reason, the last delivery time, and the last drop with its reason and time. They are returned by the subscription API and reset at restart.
- Logs: at most one warning per minute per bucket (with the number refused since the last), and one a minute for dropped deliveries. A trusted delivery refused by a full queue is not logged again by the gate. Labels and logs carry ids and reasons only, never payload or alias text.

**Pi load test (decision 13):** on a Raspberry Pi 5, 10 producers emit declared events at a combined 200 per second for 10 minutes, and 32 consumers are each subscribed to all 10, so every emit fans out to 32 subscriptions. Consumer Logic returns at once. Recorded: event-loop delay (p50, p99, max), emit latency, gate drops by reason, RSS and heap, and CPU. Proposed acceptance: p99 event-loop delay under 50 ms, no heap growth after warm-up, and drops only as `queue-full`, within what the gate bounds predict. Otherwise the installation limit is lowered to the highest rate that passes, and decision 13 is updated. **Superseded in C4:** this target failed at every rate (the cost is per execution, which the bucket does not count) and is kept as a benchmark only; the revised acceptance and the measured limits are in [E2-C4 as built](#e2-c4-as-built).

### 10. Compatibility

- **Legacy events:** unchanged, apart from the byte-accurate size check (§4). A project without `contracts/events.json` behaves as today. Its broker copy, topic triggers and the simulator are untouched, and its metadata stays unverified and diagnostic.
- **Declared events are also mirrored to the broker** for legacy listeners. A legacy topic trigger on `aeolus/events/A/tank.low` still fires from the broker copy, with unverified metadata.
- **F1: approvals are local to the installation.**
  - A package carries `contracts/events.json` as a project file, and so carries declarations only.
  - Export never includes subscription rows, decisions or producer ids.
  - Import and install never create a subscription row.
  - The declaration schema cannot name a producer (§3).
  - Package inspection can list the declared events and aliases, each shown as unbound.
  - A producer can only be chosen locally, by an admin, after installation.
  - The strict package schema gains nothing for subscriptions. Its trigger enum gains `events` (§7.1, open decision E2-8).
- **F2:** the declaration file is part of the deployment fingerprint, so a contract change is a new deployment. Restore and activation re-evaluate subscriptions, and can only take an approval away (§6). Subscriptions and decisions are not deployment content, so a restore never brings back an approval.
- **Project APIs:** unchanged. GET handlers still cannot emit, and an API grant does not grant an event subscription.
- **F5:** out of scope. Cross-site events would build on these declarations later, through their own protocol.

## E1 as built

E1 implements declarations, host validation, eligibility, byte limits and bounded ingest. It adds no migration, table, approval, dispatch, subscription binding or `events` trigger, and a declared event still reaches other automations only as the broker copy, with unverified metadata.

| Part | Where |
|---|---|
| Shared schema subset, moved from the Project API manifest; both features import it | `src/automations/json-schema-subset.ts` |
| `contracts/events.json` parser, limits and contract digest | `src/automations/event-contracts.ts` |
| Save-time validation: an invalid file is a compile error on `contracts/events.json` (400), and nothing is saved | `compileAutomationProject` in `src/automations/automation-project.ts` |
| Contracts read from the verified active deployment at registration, carried by the rule into each execution context | `src/project-deployments/activation-service.ts`, `src/automations/automation-engine.ts`, `src/automations/execution-context.ts` |
| Eligibility (§4a) | `eventEmissionEligibility` in the activation service, wired in the [automation runtime](../../src/bootstrap/automation-runtime.ts) |
| Strict mode, payload validation, byte limits and refusal reasons at emit | `src/automations/automation-event-service.ts` |
| Ingest bound before decoding, with `droppedOversizeEvents` | `MqttService.handleMessage` in `src/mqtt/mqtt-service.ts` |
| Editor types for the extended `events.emit` result | `src/automations/sandbox-types.d.ts` |

Tests:

- `event-contracts.test.ts` (9): the format, strict default, names, versions, aliases, duplicates and caps, the schema subset and its limits, that no declaration can name a producer, and the digest ignoring documentation and key order.
- `automation-event-service.test.ts` (9 in the F3-E1 block): validation after the JSON round trip, sending exactly the validated value, the 16 KiB byte limit with multibyte payloads, strict and non-strict projects, projects without contracts, every eligibility refusal, and the byte-accurate legacy envelope.
- `automation-event-ingest.test.ts` (4 added): an oversized event is dropped without its `Buffer` being decoded and is counted, warnings are rate-limited, an envelope of exactly 64 KiB of multibyte UTF-8 is accepted, and device topics are not bounded.
- `activation-service.test.ts` (11 added): each generation registered with exactly its own contracts, a contract-only change as a new generation, invalid contracts failing closed, a new activation instance for every registration of the same generation, both generation and instance required, and eligibility after a save, a disable and re-enable, a drain and resume, a restore lease, a restore whose drain timed out, a delete, a failed verification and a failed registration.
- `f3-e1-contracts.integration.test.ts` (13, real routes and isolate): 400 for invalid contracts with nothing changed; contracts in the fingerprint; host validation of multibyte payloads; strict, non-strict and legacy projects; an in-flight execution of generation 1 refused as `superseded` after generation 2 is saved, then generation 2 emitting under its own contract; refusals after a disable, during a restore drain and after a delete; and a restore bringing back the earlier contract; an execution held across a disable and re-enable, or across a restore whose drain timed out, refused as `superseded` though the same generation runs again, with its command still sent and its execution recorded; and a fresh execution after each of those allowed to emit.
- `f3-d0-baseline.integration.test.ts`: the size test now proves the closed F3-T6 and F3-T7. The spoofing tests are unchanged and still pass, because E1 does not change the legacy path.

Each guard was checked by removing it and seeing at least one test fail: strict mode, eligibility, the superseded check, the restore-lease check, the declared byte limit, schema validation, sending the validated value, the envelope byte limit, contracts failing closed at registration, and the ingest bound, and, for the activation instance, the instance check, a new instance per registration, recording the current instance, the engine copying it into the context, the route stamping it on the rule, and the event service passing it on.

## E2-C1 as built

C1 adds storage and the journal foundations only. Nothing binds or approves through a route, re-evaluates on save or restore, dispatches, or uses the `events` trigger; those are E2-C2 and E2-C3.

| Part | Where |
|---|---|
| Migration 029: both tables, the evidence columns, every `CHECK`, index and trigger in §6.1 | `src/db/migrations/029-event-subscriptions.ts` |
| Reductions: target checks, replay keyed by approval id, recovery withdrawal, authority accounting, the deletion plan | `src/event-subscriptions/event-authority.ts` |
| The journal operation, `api.delete` with optional `events`, `access.recovery` withdrawing approvals | `src/access/journal.ts`, `src/access/reductions.ts` |
| The intent's sequence passed to every reduction (`reduce(plan, apply(seq))`), in replay and both recovery modes; `eventApprovals` in `liveMachineAuthority`, `AccessStatus` and `RecoveryReport`; `withAuthorityReduction` never falls back for an event plan or `access.recovery` | `src/access/service.ts` |
| The store: bind, approve (refused while suspended), withdraw, and rebind (the journaled end of the old approval, then a decision for the new binding, in one transaction) | `src/event-subscriptions/subscription-store.ts` |
| Deleting an automation: one intent for its API and its event approvals | The [route](../../src/api/routes/automation.routes.ts) checks access and passes the required revision. The [lifecycle service](../../src/api/automations/lifecycle.ts) collects the affected approvals and calls the [publication store](../../src/project-api/publication-store.ts). |

**Delete is wired in C1.** §6.3 placed the delete path in C2. Because the database now refuses to delete an approved row, the DELETE route has to end approvals through the journal for a delete to work at all, and the composite `api.delete` needs the same plan, so both are in C1. Save and restore re-evaluation stay in C2.

Tests:

- `029-event-subscriptions.test.ts` (29): upgrade from 028 equals a fresh install and changes no row; every `CHECK`; direct SQL against every trigger: forged, reused or mismatched approvals, every in-place change of an approved row, ending without a journaled decision, ending and rebinding at once, deleting an approved row or either automation, fan-out by `INSERT` and by each updated column; decisions append-only.
- `event-authority.test.ts` (20, one a fast-check property over 150 random histories): target checks; replay exact, idempotent and never touching a newer approval; the sequence required; pre-029 databases; recovery and accounting; the deletion plan and composite `api.delete`, with and without `events`; the store's rules, including both decisions of a rebind; `withAuthorityReduction` refusing to fall back for event plans and for `access.recovery`. The property restores every earlier copy, replays what it missed, and checks that no ended approval is in force and nothing is approved that the copy did not approve.
- `event-journal.test.ts` (26, real journal on disk): one intent per change, including through the real DELETE route with Project APIs wired; an approved rebind journaling the end of the old approval and recording the new binding, both rolled back together on failure, and replay ending only the old approval without recreating the new binding with its sequence in the decision; restored copies with and without later reductions; journal write failures during a withdrawal and during a composite delete, restart after the journal recovers, and restoring an older database after the failure; crashes at each fault point for a withdrawal and a composite delete; recovery in both modes and restoring copies from before it; initialisation required with approvals; H2 key rotation; an old pre-029 journal and database on the extended code. Every start checks that nothing became approved that was not approved before.
- `f3-e2-event-journal-crash.integration.test.ts` (9): a withdrawal and a producer delete killed with SIGKILL at each fault point in a child process, and a restored database across processes.
- `f3-e2-delete-route.integration.test.ts` (3): DELETE through the real routes ends approvals as producer and as subscriber, and a stale revision ends nothing.

Each database and code guard was checked by removing it and seeing at least one test fail (37 removals).

## E2-C2 as built

C2 adds the approval API, re-evaluation in every path that activates a deployment, and startup reconciliation. Nothing dispatches, and the `events` trigger, provenance, buckets and UI are C3 and E3.

| Part | Where |
|---|---|
| The admin API (§6.4): listing, discovery, bind, approve, withdraw; `If-Match`, or `If-None-Match: *` for a first binding; public demo refused; invalidations only after a commit | `src/api/routes/event-subscription.routes.ts` |
| `activeEventContracts`, `planEventReductions`, `withDeploymentReevaluation`, `reconcileEventSubscriptions` | `src/event-subscriptions/re-evaluation.ts` |
| Project save, rule update with a project, and F2 restore: the plan is computed before the transaction and journaled with it as one intent | [Script edits](../../src/api/routes/script-edit.ts) and the [restore route](../../src/api/routes/deployment.routes.ts) |
| Startup: journal verified and replayed, then reconciliation, then registration | `src/index.ts` |
| Store: revision preconditions; approval refused from `withdrawn` | `src/event-subscriptions/subscription-store.ts` |
| Migration 030: `withdrawn` → `approved` refused to direct SQL | `src/db/migrations/030-event-subscriptions-rebind-after-withdrawal.ts` |

What re-evaluation compares, against the contracts the automation is about to run:

- **as producer**, each approved subscription: the event missing → `unavailable` (`producer-not-declaring`); a different digest → `stale` (`producer-contract-changed`). The digest covers name, version and schema, so a version change is a digest change and a description change is not;
- **as consumer**, each approved subscription: the alias missing → `unavailable` (`alias-removed`); a different event or version → `stale` (`consumer-declaration-changed`);
- `pending` and `stale` rows whose counterpart disappears become `unavailable` in the same transaction, unjournaled, since no approval ends.

Package install and metadata saves do not re-evaluate: an install creates a new automation, and a metadata save cannot change the files. Deletion stays on the C1 path.

**Deviation: migration 030.** §6.2 says a withdrawn subscription leaves `withdrawn` only by a rebind. Migration 030 enforces part of that at the database boundary: it directly prevents `withdrawn` → `approved`, so direct SQL cannot approve a withdrawn row. It does not enforce the rebind's audit trail: a direct SQL change of a withdrawn row to `pending` writes no `rebind` decision. The full rebind (the new binding and its decision row, after the journaled end of any approval) is enforced by the application store, which is the only path the routes use. A subsequent approval still needs a new `approve` decision for exactly that row (migration 029), so even direct SQL cannot reach `approved` without one.

Tests:

- `f3-e2-c2-approvals.integration.test.ts` (33, real routes, real journal on disk): every allowed and refused transition, with one invalidation per success and none for a refusal; a stale `expectedDigest`; producer and consumer saves (description only, schema, version, no longer publishing, alias removed, version or event changed, unapproved rows, rename without a project, rule update with a project); restores to matching and nonmatching contracts, and the approved digest restored after the approval went stale; `503` for a journal failure during a producer save, a restore and a withdrawal, with projection, revision, generation and approval unchanged; both rollback scenarios; startup reconciliation, deferred while the journal is unwritable, a crash after a save's intent, and recovery after a detected restore; package export and install; concurrent approvals, first bindings, a withdrawal racing an approval, and a producer save racing an approval.
- `030-event-subscriptions-rebind-after-withdrawal.test.ts` (2) and `startup-order.test.ts` (2, the composition root's order and mount).

Each C2 guard was checked by removing it and seeing at least one test fail (22 removals). Two planned guards were removed as redundant when no test could tell them apart from others: a separate producer-version comparison (the digest covers the version) and a route-level withdrawn check (the store and migration 030 refuse it).

## E2-C3 as built

C3 adds the `events` trigger, the trusted dispatcher, `context.event`, verified trigger provenance in command evidence, the trusted causal depth, the rate limits and the event metrics. C4 (the Pi load test and suite list) and E3 (the UI) are not started.

| Part | Where |
|---|---|
| `events` in the one trigger list; no topic or cron; packages and deployments carry it; minimal editor option | `src/core/types.ts`, `src/api/routes/automation-trigger.ts`, `src/project-package/package-codec.ts`, `frontend/src/components/TriggerSelector.tsx`, `automation-authoring.ts`, `lib/package-api.ts`, `lib/deployment-api.ts` |
| `events` rules never wake on device state, broker events or Shared State; every execution records its trigger origin; the one trusted entry point `submitTrustedDelivery` | `src/automations/automation-engine.ts` |
| The dispatcher: admission at dispatch, the dequeue recheck, per-subscription diagnostics, outcome counters, the stale-digest backstop | `src/automations/trusted-event-dispatcher.ts` |
| `emit`: the trusted depth for declared events, the rate limits after every check, dispatch before the broker copy, `dispatched` and `dropped` in the result | `src/automations/automation-event-service.ts` |
| Atomic buckets, 20/s burst 40 per producer event and 200/s burst 400 for the installation | `src/automations/event-rate-limiter.ts` |
| `triggerOrigin` and `trustedEvent` in the execution context; the four evidence columns written | `src/automations/execution-context.ts`, `command-service.ts`, `command-history-store.ts` |
| Counters `aeolus_declared_events_total`, `aeolus_event_dispatch_total`, `aeolus_event_ingest_oversize_dropped_total` | `src/metrics/metrics-service.ts`, `src/core/event-bus.ts`, `src/mqtt/mqtt-service.ts` |
| Composition: dispatcher handed only to the event service, enabled after registration; diagnostics in the subscription API | The [automation runtime](../../src/bootstrap/automation-runtime.ts) supplies the dispatcher. [Startup](../../src/index.ts) enables it and passes diagnostics to the [subscription routes](../../src/api/routes/event-subscription.routes.ts). |

Decisions made while building it:

- **Trigger origin of device state.** MQTT device state, and anything not positively a host path, is `mqtt`. A connector instance's poll and the admin service-trigger route are `host`: the host attests where the state came from, not that the outside world is as reported. Commands issued outside any execution (REST device actions) record no provenance, as they record no trigger.
- **A restore lease refuses delivery from its start** (`not_running`), before its drain pauses the consumer, the same as a drain or disable.
- **Memory of the producer buckets** is bounded by sweeping buckets that have refilled to capacity once more than 1,024 exist, which is indistinguishable from forgetting a deleted automation's buckets, instead of a delete hook. (C4 replaced this soft threshold with a strict bound: [E2-C4 as built](#e2-c4-as-built).)
- **`dispatched` and `dropped`** are present on every declared emit result that passes the checks, 0 when nothing subscribes.
- **`delivered`** in the diagnostics counts deliveries that started; a delivery dropped at dequeue counts as `superseded`, whichever recheck failed.
- **The gate's existing semantics** decide queueing: one rule's occurrences run concurrently up to the ten active slots, and wait in its queue of three only once those are full.
- **The crash test is an in-process restart**, not a SIGKILL child: queued deliveries exist only in memory, so a restart that abandons the old composition is what a crash leaves.

Tests:

- `f3-e2-c3-dispatch.integration.test.ts` (21, real isolates, real routes, real journal): one host delivery beside one broker copy that reaches only a legacy listener; local dispatch with the broker down; forged envelopes through MQTT ingest, the REST publish route (retained) and an automation's `mqtt.publish`, none reaching the `events` consumer and all recorded as `mqtt` evidence; device state never waking it; a consumer disabled, drained, held by a restore, on another trigger, failing registration, or no longer declaring the alias; a producer disabled or superseded before emitting; a stale digest dropped and ended by the scheduled re-evaluation; a queued delivery run, or dropped at dequeue after a withdrawal, a re-approval, a withdraw-rebind-re-approve, a consumer save or a suspension, and not replayed after a restart; verified immediate provenance with an unverified MQTT cause, and the four evidence columns; a trusted cycle stopped at depth 16; forged legacy depths 0 and 99 giving trusted depth 1; the producer bucket (40 accepted, 5 refused, refill) and queue overflow with every counter agreeing; suspension dispatching nothing.
- Unit: `trusted-event-dispatcher.test.ts` (17, every drop reason, the dequeue recheck, and source-level checks that only the event service and composition roots reach the dispatcher and only the dispatcher calls the engine's entry point), `event-rate-limiter.test.ts` (4, one a fast-check property of atomicity and bounds), `automation-event-service.test.ts` (8 added), `automation-engine.events-trigger.test.ts` (11, including a replaced rule that skipped unregister), `automation-engine.cron-origin.test.ts` (1), `command-history-store.provenance.test.ts` (2), `metrics-service.events.test.ts` (1), the events trigger in the codec and routes (4), `startup-order.test.ts` (dispatch enabled last, and the dispatcher handed only to the event service), and the frontend (3 added, 2 updated).

Each C3 guard was checked by removing it and seeing at least one test fail (46 removals). Two first survived and got tests: the engine's own rule-identity check at dequeue (the gate's purge usually drops such a delivery first) and MQTT metadata taking precedence over any other field of a device event.

## E2-C4 as built

C4 validates trusted event dispatch on the hardware Aeolus targets. It adds:

- the practical load validation and its scenarios;
- a probe of what one execution costs;
- the original benchmark, kept for future optimisation;
- the E2 files in the H6 suite list;
- three corrections the tests called for.

C4 was built on a development machine that cannot reach a Pi and has no Docker, so the measurements in this section are an x86-64 baseline unless they say otherwise.

### Decision: C4 accepted and closed (21 December 2026)

The owner accepted C4 and closed it on 21 December 2026, under a reduced, revised evidence scope, and moved the work on to E3. No run of the formal plan was made: every part, on a Pi, with a real broker. The harness's formal result therefore stays **NOT ASSESSED**.

The decision rests on:

- the x86-64 baseline below, reviewed independently, and the C4 harness passing review and CI;
- the owner's run on a Raspberry Pi 5 (arm64, Node 24.20.0). It was a custom run of screening and the soak:
  - 1 declared emit per second across the 10 producers, screened for 20 s after a 5 s warm-up. The p99 event-loop delay was 11.9 ms with 1 consumer, 13.4 ms with 2, 15.8 ms with 4 and 33.7 ms with 8;
  - a 600 s soak of 4 consumers after a 15 s warm-up: p99 14.8 ms, maximum 50.5 ms, 2,404 deliveries measured. Heap after collection stayed between 34.6 and 35.0 MiB, a fitted growth of 0.29 MiB;
  - over the whole run, 616 emits × 4 = 2,464 delivery starts = 2,464 execution-history rows, with no failures and no drops.

What the Pi run did not establish:

- a highest passing rate on the Pi for any number of consumers, since only 1 emit per second was run;
- overload degradation and recovery;
- the broker-outage scenario with a real broker, withdrawal and replacement with deliveries queued, crash and restart, and bucket churn;
- which commit it ran: the report records no Git SHA.

So on a Raspberry Pi 5 the documented result is only this: at 1 declared emit per second in aggregate, the 20 s screens of 1, 2, 4 and 8 consumers all passed, with a p99 event-loop delay under 50 ms. A 20 s screen collects too few heap samples to measure growth (the criteria leave heap growth unassessed with fewer than three samples), so only the 600 s soak of 4 consumers established heap stability. 1 emit per second is the rate tested, not a maximum; higher Pi rates are unmeasured. The limits table below is the x86 baseline.

Next work: a formal run of `pi-validation.mjs` when a release needs Pi limits, and any optimisation listed under Findings, each with its own design.

### The acceptance criterion was changed

The E2 design (§9, and the E2-C4 row of the checkpoint table) made this the C4 acceptance gate: 10 producers at a combined 200 declared events per second, 32 consumers each subscribed to all of them, a p99 event-loop delay under 50 ms, no heap growth, and only `queue_full` drops. If that failed, the installation limit would be lowered to the highest passing rate and decision 13 updated.

**That target failed, and no rate meets it.** On the x86-64 baseline, 32 consumers failed even at one emit per second: p99 was 177 to 203 ms in every run. The cause is not routing. The dispatcher reads and checks 32 approved subscriptions in 0.2 ms when none can start at once. The cost is that every delivery is a sandboxed execution, about 6 ms of the main thread each, and one emit's executions run back to back. Lowering the installation bucket cannot fix that, because the bucket counts emits, not executions.

**The revised acceptance (2026-12-21).** 32 consumers at 200 events per second is far beyond Aeolus's intended use as an edge automation platform. It is no longer an F3 release requirement. C4 instead requires:

- **realistic workloads pass the §9 criteria, unchanged** (p99 under 50 ms, no heap growth, the offered rate emitted, only `queue_full` drops, the accounting exact, no failed execution):
  - 1, 2 and 4 consumers per event at the lowest rate screened at least;
  - 4 consumers at their measured limit for a 600 s soak;
- **8 consumers are measured and reported**, not required;
- **32 consumers at 200 per second degrade safely**:
  - the load is bounded by the gate and drops are counted;
  - nothing unapproved or forged runs;
  - the service recovers normally once the load stops;
- **the actual limits are measured and documented**, on the Pi for the release;
- **every scenario passes** (broker outage, withdrawal and replacement with deliveries queued, SIGKILL and restart, bucket churn);
- **every E2 suite passes on ARM64** with none skipped.

Every security, approval, queue and rate-limit guarantee is unchanged. The limits of decisions 8 and 13 (32 approved subscriptions per producer event; 20 per second per producer event; 200 per second, burst 400, per installation) stay as they are. They bound how much work can be admitted; they are not a throughput promise, and are documented as such ([Capacity](../reference/automations.md#capacity)). The original target is kept as `--benchmark`, and as `--stress` for full-duration regression runs, for future optimisation. No optimisation is part of C4: no worker-based history persistence, no isolate reuse and no scheduler rewrite.

| Part | Where |
|---|---|
| Practical validation (default), `--benchmark`, `--stress`, the scenarios | `scripts/h6/event-load.mjs` |
| One run in its own process: the real app, isolates, routes, journal and counters; the probe; the overload injection and recovery | `src/__test-helpers__/event-load-worker.ts` |
| The §9 criteria, early stop, search, overload checks and both verdicts, as pure functions with unit tests | `scripts/h6/event-load-criteria.mjs`, `event-load-criteria.test.mjs` |
| H6: the E2 suites (none may be skipped), and the validation natively with a broker of the run's own | `scripts/h6/pi-validation.mjs`, [the Pi guide](../how-to/validate-on-raspberry-pi.md) |
| Bucket memory: full buckets never stored, a strict bound, a sweep per refill window | `src/automations/event-rate-limiter.ts` |
| Log volume: rate-limit warnings once a minute per bucket; the gate does not log a trusted delivery's drop | `src/automations/automation-event-service.ts`, `execution-gate.ts`, `automation-engine.ts` |
| `aeolus_event_broker_copy_failures_total{kind}`, and the broker-failure error once a minute | `src/automations/automation-event-service.ts`, `src/bootstrap/automation-runtime.ts`, `src/core/event-bus.ts`, `src/metrics/metrics-service.ts`, `src/index.ts` |
| The test app counts outcomes on its bus as the production runtime does, and can take a real publisher and logger | `src/__test-helpers__/app-factory.ts` |

### Method

Each run is a fresh Node process composing the real app:

- `createTestApp` with real isolates and the dashboard routes;
- the H3a journal on disk, and SQLite in WAL mode with `synchronous=FULL`, as machine access requires;
- the dispatcher, buckets and gate;
- Prometheus counters fed from the event bus as in production;
- the production logger at `info`, writing to a pipe whose lines are counted.

Nothing in the harness changes the app's durability settings.

1. **Probe.** It measures what one execution costs the main thread, part by part, one at a time, 200 times each. Main-thread time is the event-loop utilisation, which excludes isolate threads. The parts are:
   - the `execution_history` write on the app's connection. For comparison, the same write is also measured with `synchronous=NORMAL` on a scratch database, as a diagnostic only;
   - an isolate's lifecycle alone;
   - a full no-op execution.
2. **Screening.** There are 10 producers. For each fan-out F of 1, 2, 4 and 8, F consumers each subscribe to all 10, bound and approved through the routes, and consumer Logic returns at once. Each configuration has a 30 s warm-up and up to 60 s measured.
   - The lowest rate is screened first. Above it, a binary search over 1, 2, 5, 10, 20, 50, 100 and 200 per second finds the highest passing rate, capped at the smaller fan-out's best. The search assumes that a higher rate or a larger fan-out never does better.
   - Rates not screened are listed with the reason.
   - **Early stop:** a configuration ends once 3 consecutive 10 s windows each have p99 ≥ 50 ms. It is recorded as a failure of the unchanged criterion, with the windows as evidence.
3. **Soak.** 4 consumers at their limit, 60 s warm-up and 600 s measured, with the same early stop. If it fails, it runs once more one rate lower. This is the only run long enough to judge heap growth: one sample a minute after a full collection, and three are needed.
4. **Overload.** 32 consumers at 200 per second for 60 s, after a 10 s warm-up. Meanwhile:
   - forged envelopes claiming the producers arrive through the real MQTT ingest boundary, aiming for 50 per second;
   - one more `events` consumer is bound to producer 0 but never approved;
   - the health route is timed every 5 s.

   When the load stops, the gate must drain. Then come 20 s idle (event-loop delay and the health route each second), a full collection, and one emit that must start a delivery to each of the 32 approved subscriptions and nothing else. Checks:
   - all 10 slots were busy and deliveries were refused as `queue_full`, and only that;
   - the accounting balanced and the gate bounds held;
   - the unapproved consumer never ran, and no forged envelope started a delivery or a duplicate;
   - the gate drained within 60 s;
   - idle p99 was under 50 ms, and the idle health route's median under 100 ms;
   - heap after collection was back within 4 MiB or 5 % of its level before the overload;
   - the final emit reached all 32.

   The degradation itself is measured and reported, not judged.
5. **Scenarios** run at 32 consumers and 200 per second, each a fresh process with a 10 s warm-up and 60 s measured:
   - **broker-outage:** the broker is stopped for the middle third and started again. Under H6 this is a real Mosquitto container the run owns, with an observer client recording every copy delivered. Without a broker, it is the test app's publisher, which throws as `MqttService.publish` does when not connected. Checks:
     - deliveries continue during the outage;
     - emits report `reason: "broker"`, and `aeolus_event_broker_copy_failures_total` counts each one;
     - the error is logged at most once a minute;
     - no copy refused during the outage reaches the broker later;
     - no delivery starts twice, and every delivery that starts was emitted by this process;
     - the backend reconnects;
     - with a real broker, the observer has positive evidence: it saw copies accepted before the outage, and again copies accepted from 5 s after reconnection. Reconnection alone proves nothing about delivery. With the recording publisher this check is marked not applicable, and the run is not the formal scenario;
     - the accounting balances.
   - **withdraw-and-replace:** eight subscriptions are withdrawn through the route at once, each the one with the most deliveries queued at that moment. Then four consumers are replaced by project saves. The queued counts are taken at each commit and at registration. Consumer Logic here sends one device command that a simulated actuator holds for 100 ms, so deliveries stay queued while routes are served. Checks:
     - deliveries were queued at each commit;
     - nothing started for a withdrawn subscription after its commit, and every delivery queued at a commit was superseded;
     - nothing started on a replaced generation after the new one was registered;
     - the new generation receives deliveries, and its approvals survive the save.
   - **kill-and-restart:** with deliveries queued, the worker sends itself SIGKILL. A second process starts on the same database and journal and runs under load. Checks:
     - every approval stands;
     - nothing queued before the kill starts, and nothing starts twice;
     - delivery resumes.
   - **bucket-churn:** 48 producers each publish 32 events, at twice the installation limit. Every ten seconds, four producers are deleted and four created through the routes. Then the limiter alone runs over 350,000 keys for five seconds. Checks:
     - more than 1,024 keys took tokens;
     - the map stayed within its bound, and after a quiet refill window it held only the latest producer's buckets;
     - there was no rate-limit bypass;
     - the synthetic map retained under 1 MiB;
     - the counters match.

**Formal and custom runs.** Only a run of exactly the formal plan (`FORMAL_PRACTICAL_PLAN` in `event-load-criteria.mjs`) can be C4 acceptance. That means:

- the defaults above, with every part and no `--only`;
- on Raspberry Pi hardware (named by `/proc/device-tree/model`);
- with a real broker for the outage scenario, as H6 runs it.

Any other run, such as a smoke, shortened windows, other fan-outs or rates, x86, or the recording publisher, is a custom run:

- its JSON has `acceptance.formal: false` and `acceptance.c4: "NOT ASSESSED"`, with every difference listed;
- its Markdown and console output begin "Custom run: not C4 acceptance";
- its own checks are reported beside that, so quick runs stay useful.

The soak counts only if it is of the largest required fan-out, ran its whole window without stopping early, and measured a passing heap trend (three samples at least). The 8-consumer case must have been measured, and all four scenarios must have run and passed. H6's check passes only on `acceptance.c4 === "PASSED"` from a run that exited normally.

**Completion.** No failed row is not proof that work completed. For every run on a fresh database, three counts must be equal once the gate has drained:

- consumer rows in `execution_history`;
- the delivery starts observed;
- the dispatcher's `delivered`.

All three are counted over the whole process, so they share one interval. A missing record fails the check. On the restart scenario's second process, whose database also holds the first process's executions, the check is marked not applicable. Windowed figures (completed per second, durations) stay for performance. The driver's skipped ticks and refused producer runs are counted from the end of the warm-up, like the other windowed figures; whole-run totals are kept beside them.

**Files.** `--out` must be a new or empty directory, and nothing starts otherwise. Every option is checked first. The databases go in one scratch directory the run creates inside it (`.event-load-sites-*`, on the same disk, since SQLite's fsync cost is measured), and cleanup removes only that.

The **benchmark** (`--benchmark`) screens 1, 4, 8 and 32 consumers, soaks the largest that passed, and passes only if 32 pass both: the original target. **Stress** (`--stress`) runs every given fan-out × rate at full duration with no early stop and no search.

### Corrections

**Bucket memory.** The C3 policy swept buckets at capacity only once more than 1,024 existed. That threshold is soft: under churn, partial buckets were retained after their keys went quiet (1,075 in a test, above the 800 that can be below capacity at once). Now:

- a bucket at capacity is never stored;
- at most ⌈400 + 200 × 40/20⌉ = 800 buckets can be below capacity at once, and the map is swept above max(1,024, 2 × 800) = 1,600, so it never holds more than 1,601;
- the map is also swept at least once per two-second refill window;
- a sweep removes only full buckets, so it never changes a decision. A property test checks this against a reference limiter that keeps every bucket.

**Log volume.** The first x86 run logged about 930 warnings a second: one per dropped delivery from the gate, and one per rate-limit refusal. §9 allows one a minute.

- A trusted delivery refused by a full queue is counted by the dispatcher, which warns once a minute. The gate no longer logs it (`reportsOwnDrops`).
- A rate-limit warning is logged at most once a minute per bucket, with the count since the last.
- Legacy gate drops are logged as before.

**Broker-copy failures.** A failed broker copy of any automation event used to log an error for every emit and was counted nowhere.

- It is now counted in `aeolus_event_broker_copy_failures_total{kind}`, where `kind` is only `declared` or `legacy`.
- The error is logged at most once a minute, with the count since the last.
- The result returned to Logic is unchanged.

### x86-64 baseline (not a Raspberry Pi)

AMD Ryzen 7 9700X (16 logical CPUs, 15.2 GiB), WSL2 kernel 6.6.87.2 on Ubuntu 26.04, an ext4 virtual disk, Node 24.20.0. The practical plan took 39 minutes and **its checks passed on this machine**. It is a custom run, not C4 acceptance: it is not Raspberry Pi hardware, and its outage scenario used the recording publisher. The harness now labels such a run that way (see formal and custom runs, above).

**Probe** (main-thread milliseconds per operation):

| Part | Main thread | Wall p50 / p99 |
|---|---|---|
| `execution_history` write, `synchronous=FULL` (production) | 3.62 | 3.38 / 7.08 |
| the same write, `synchronous=NORMAL` on a scratch database (diagnostic only) | 0.08 | 0.01 / 4.18 |
| isolate lifecycle (constructor alone 0.48 ms, synchronous) | 0.78 | 1.08 / 3.24 |
| full no-op execution | 6.40 | 8.57 / 12.46 |
| of which not the history write (sandbox wiring, engine, gate, recorder) | 2.78 | |

**Measured limits:** the highest rate meeting the §9 criteria, in declared emits per second, **combined across the 10 producers**. Each producer emits one tenth of it (5 per second at 50), well under its own producer-event bucket. One producer event can never exceed 20 per second sustained (burst 40), whatever the number of consumers. No emit was rate-limited in any screening, soak or overload run; only the bucket-churn scenario reaches the limiter.

| Consumers per event | Limit | Deliveries/s at the limit | Loop p50 / p99 / max ms at the limit | First failing rate (window p99s, ms) |
|---|---|---|---|---|
| 1 | 50 | 50 | 10 / 14 / 29 | 100 (65, 52, 99) |
| 2 | 20 | 40 | 10 / 17 / 24 | 50 (101, 55, 67) |
| 4 | 20 (soak-confirmed, 600 s) | 80 | 13 / 25 / 97 | 50 not screened: 2 consumers failed it |
| 8 (measured only) | 1 | 8 | 10 / 33 / 70 | 2 (51, 55, 56) |

At the limits:

- emit to delivery start was 1 to 4 ms at p99;
- CPU was 34 to 59 % of one core at 40 to 80 deliveries per second;
- the accounting was exact and no execution failed.

The 4-consumer soak at 20 per second passed:

- 59 windows with p99 between 22 and 31 ms, and 24.8 ms overall;
- heap after collection steady at 34 to 38 MiB over ten samples;
- RSS from 253 to 308 MiB.

**Overload** (32 consumers at 200 per second, 60 s): it degraded safely.

- It was bounded:
  - 34 of 200 emits per second were accepted, because producers are executions too and wait for the loop;
  - 144 deliveries per second started and 951 per second were refused as `queue_full`;
  - the gate held 10 active and 3 queued per rule.
- It was slow while it lasted:
  - event-loop delay p50 / p99 / max 681 / 748 / 783 ms;
  - the health route took 689 to 794 ms.
- Nothing unauthorized ran: 410 forged envelopes and a bound-but-unapproved consumer gave 0 deliveries and 0 executions.
- It recovered:
  - the gate drained 924 ms after the load stopped;
  - idle p99 was 10.4 ms and the idle health route took 2 ms;
  - heap after collection was 38.8 MiB before and 39.9 MiB after;
  - the next emit started all 32 deliveries in 219 ms.

The first overload run reported a 21.7 s maximum delay. That was a harness fault, not a stall: a forced collection during recovery re-enabled the stopped monitor, whose first sample then spanned the whole recovery. The harness now leaves a stopped monitor off and takes the figures when the measurement ends. The run above is after the fix. The screening and soak figures were not affected, because no collection follows their measurement.

**Scenarios:** all four passed.

- **broker-outage** (the recording publisher; there is no Docker here): 2,720 deliveries started during a 20 s outage. 645 emits reported the broker failure, 645 were counted, and one error line was logged.
- **withdraw-and-replace:**
  - 21 deliveries were queued at the withdrawals' commits, and every one was superseded;
  - 12 were queued at the replacements, and none started on the old generation.
- **kill-and-restart:** SIGKILL came with 26 deliveries queued and 10 running. After the restart, all 320 approvals stood and nothing from before the kill started.
- **bucket-churn:** 1,768 keys took tokens; the map peaked at 416 and held 32 after the quiet window.

**The original target** (benchmark) failed on this machine. Measured:

- with this harness: 32 consumers at 1 per second, p99 179 and 199 ms in two runs;
- earlier in this checkpoint, with 180 s per rate: every rate from 200 down to 1 per second, p99 above 180 ms throughout, and only 37 of 200 emits per second accepted at 200.

Fan-out × the probe's 6.4 ms predicts the stretch one emit blocks the loop: 26 ms for 4 consumers, 51 ms for 8 and 205 ms for 32. That matches where each fan-out fails.

### Findings

1. **Routing is cheap; executions are the cost (E2-11 confirmed on x86).** The dispatcher's SQLite read takes 4 to 17 µs with a cached statement and 11 to 30 µs as written. Reading and checking 32 subscriptions takes 0.2 ms when none can start at once. A measured dispatch is longer only because it starts the executions the gate admits. An execution takes 6.4 ms of the main thread. Of that, 3.6 ms is the `execution_history` commit under `synchronous=FULL`, 0.8 ms is the isolate, and 2.8 ms is the sandbox's wiring and the engine.
2. **One emit's deliveries block the event loop until they finish**, so the number of consumers per event, more than the rate, sets the delay.
3. **Beyond the limits, Aeolus degrades safely.** Work is bounded and counted, authority is never bypassed, and it recovers within a second of the load stopping.
4. **Possible optimisations, not part of C4:** each needs its own design, and none may weaken the H3a journal's durability:
   - recording execution history off the commit path;
   - reusing isolates;
   - yielding between one emit's deliveries;
   - a bound on deliveries per emit.

   `--benchmark` and `--stress` measure them.

### Running the formal Pi validation

C4 closed without this run. It is how Pi limits are measured when they are needed.


Run `node scripts/h6/pi-validation.mjs` on the Pi. It runs:

- the E2 suites, with the check "F3-E2 integration suites ran in real isolates with nothing skipped";
- the practical validation, with a real broker for the outage scenario.

The validation can also run alone: `node scripts/h6/event-load.mjs`.

The report gives:

- the verdict;
- the probe;
- the measured limits for 1, 2, 4 and 8 consumers;
- the soak;
- the overload's degradation and recovery;
- the scenarios.

When a formal run passes, its limits become the documented Raspberry Pi limits. Decision 13's installation bucket stays at 200 per second as an admission bound. F3-T1 is not affected.

## E2 test plan

Every test below is written with the checkpoint that builds its code (next section). Real-isolate tests skip only where `isolated-vm` is unavailable, as today, and the H6 Pi suite lists the E2 files.

**Migration 029** (`029-event-subscriptions.test.ts`):

- fresh install and upgrade from 028 give the same schema; running it again changes nothing; existing rows are untouched;
- each `CHECK`, the approval-consistency check, no self-subscription, `UNIQUE (subscriber, alias)`;
- deleting a subscriber cascades its rows; deleting a producer sets `producer_automation_id` to `NULL` and keeps `producer_ref`;
- the decisions table refuses `UPDATE` and `DELETE`;
- the fan-out trigger refuses a 33rd approved row, and only for the same producer event.

**State machine and API** (unit and route tests):

- every transition in §6.2, and every refused one (nothing but approval enters `approved`; `withdrawn` leaves only by rebind);
- approval binds the current digest; a stale `expectedDigest` is `409 contract-changed` with nothing changed;
- approval refused while suspended, for a missing or non-declaring producer, for an undeclared alias, and at 32;
- admin only, refused in the public demo, `If-Match` enforced;
- every change writes exactly one decision row.

**Re-evaluation with F2** (integration, real routes):

- producer save changing the digest → `stale`; restore to the approved digest afterwards → still `stale`; re-approval binds the digest active then;
- producer restore to a different digest → `stale`; to the same digest → still `approved`;
- consumer save removing the alias → `unavailable`; changing its version → `stale`; restoring a version that declares it again → unchanged;
- a description-only change keeps `approved` (amendment B);
- producer delete → `unavailable`, `producer-deleted`; subscriber delete → rows gone, journaled;
- package export, import and install: no subscription row is created, exported or read; the declaration schema still refuses a producer field;
- two installations of one package: only the bound one delivers.

**Journal, rollback, crashes and keys** (integration with real copied databases through the SQLite backup API, and child processes like `h3a-crash-child.ts`):

- the rollback scenario: copy the database while approved; withdraw (journaled); restore the copy; restart → `restore-detected`, the row replayed to `withdrawn`, delivery suspended; recovery withdraws every approval and lifts the suspension; delivery resumes only after a new approval;
- the same with an automatic reduction: copy while approved; producer saves a new digest (`stale`, journaled); restore the copy, whose producer runs the old digest again; restart → `stale`, nothing delivered;
- a copy taken with no later reduction → normal start, the approval stands (it was live);
- a crash at each fault point (`after-intent`, `in-transaction`, `after-db-commit`, `after-mark`) for a withdrawal and for a save with a reduction, matching the §6a matrix, including the save rolled back but its reduction applied;
- a crash during replay and during startup re-evaluation;
- journal faults (missing, untrusted, replaced, older, unwritable) → delivery suspended, approvals refused, and every reduction refused with its transaction;
- **journal write failure during a producer contract change** (an injected failure of the intent append): the save is refused with `503`, the projection, deployment pointer and generation are unchanged, the approval is still `approved` in the database, no decision row is written, machine access is `journal-unwritable`, and a declared emit dispatches nothing (`suspended`);
- **journal write failure during a withdrawal**: refused with `503`, the row is still `approved` with the same `approval_id`, no decision row, delivery suspended;
- **restart after the journal is writable again**: the suspension clears as H3a does; the approval is still `approved`, nothing was reduced, and delivery resumes under it; repeating the withdrawal or the save now journals and commits it;
- **restoring an older database after that failure**: with a copy taken before the failure, the restart is normal or a detected restore exactly as the journal says, and every approval ended by a journaled reduction before the failure is ended again by replay; no approval is in force that the live system had ended;
- **recovery, in both modes**: after `access-recovery` (journaled, and with `--discard-untrusted-journal`), every approval is `withdrawn`; restoring a database copy from before the recovery and restarting replays the recovery (or its genesis), so no withdrawn or revoked approval reappears; delivery resumes only after a new approval;
- an H2 key rotation between two event reductions, then a rollback: replay verifies across segments; `prune` keeps both keys;
- keyring recovery → `keyring-recovered`, delivery suspended until `access-recovery`;
- `access.recovery` replayed onto an older database withdraws its approvals;
- every `event.subscriptions.reduce` and extended `api.delete` replay is idempotent and never re-adds anything (a property test over random histories).

**Dispatch, forged input and broker** (real isolate, real `MqttService` ingest):

- one declared emit with a declared subscriber and a legacy topic listener: the `events` rule runs exactly once, from dispatch; the topic rule runs exactly once, from the broker copy;
- a forged envelope claiming the producer, with a valid declared name and payload, on `aeolus/events/<producer>/<name>`, from any broker client, the admin REST publish route (retained, and redelivered at reconnect), and an unrestricted automation's `mqtt.publish`: no `events` rule runs; the legacy rule runs with `trigger_provenance = 'mqtt'`;
- a forged `depth: 0` into a legacy consumer that emits a declared event: trusted depth 1; a forged high depth does not refuse it;
- no path but dispatch sets `context.event` (fire, device state, broker event);
- evidence: a consumer's command records `host`, the producer, its generation, the subscription and the cause provenance; a producer triggered by MQTT device state gives `trigger_cause_provenance = 'mqtt'`;
- broker down: `published: false`, `dispatched: n`, the consumer runs; reconnect replays nothing;
- SIGKILL with deliveries queued and running: after restart nothing is replayed, the approval stands, the next emit delivers.

**Admission and concurrency:**

- consumer disabled, paused, held by a restore, not running, not using the `events` trigger, or no longer declaring the alias in its running generation: counted drop with that reason;
- producer of an older generation or activation instance (E1 tests, now with subscribers): nothing dispatched;
- withdrawal, rebind, or withdraw-and-re-approve while a delivery is queued: dropped at dequeue (`superseded`);
- withdrawal while a delivery runs: it finishes; the next is refused;
- consumer saved, disabled or restored while a delivery is queued: dropped at dequeue;
- approval racing a producer save: `409 contract-changed`;
- suspension raised while deliveries are queued: dropped at dequeue.

**Limits:**

- a property test (fast-check) of the two buckets over random emit sequences and clocks: tokens never go negative; a refusal by either bucket leaves both unchanged; refill never exceeds capacity;
- a producer above 20 per second: `rate-limited`, no dispatch and no broker copy, counted;
- the installation bucket refuses while a producer bucket has tokens, and takes none from it;
- a full consumer queue: `queue-full` per subscription, counted, not retried;
- a cycle between two declared projects: stopped at depth 16, bounded by the buckets, counted;
- metrics: every outcome counter moves exactly once for its case; per-subscription stats match.

## E2 checkpoints and acceptance gates

Each checkpoint is committed and pushed after all gates pass (lint, type-check, backend coverage at 90% lines and branches, integration, the H5 harness, e2e-safety, radar, frontend at 90% branches, and CI), then stops for review. Each guard in a checkpoint has a test that fails when the guard is removed, checked by removing it.

| Checkpoint | Builds | Acceptance gate |
|---|---|---|
| **E2-C0** (this revision) | The design, ADR-0029, no product code | Architecture review of this document and the open decisions |
| **E2-C1** Storage and journal | Migration 029; the subscription and decision stores; `event.subscriptions.reduce`, its `checkTargets` and replay; `api.delete` with `events`; `access.recovery` and `liveMachineAuthority` extended | Migration tests; replay idempotence (property test); every startup-table row and crash point with event reductions; key rotation; recovery withdrawing approvals. No route, trigger or dispatch exists yet |
| **E2-C2** Approvals and re-evaluation | The approval API; `planEventReductions` in every save path, restore and delete; startup re-evaluation; the suspension rules for approvals and reductions | Every state-machine transition through the routes; F2 save, restore and delete cases; both rollback scenarios end to end; the five journal-failure and recovery tests (§6a, revised E2-3); package export and import with no rows. Still no dispatch |
| **E2-C3** Trigger, dispatch and evidence | The `events` trigger (backend and minimal frontend); execution context; the dispatcher and admission; evidence columns written; atomic buckets; trusted depth; metrics | Every dispatch, forged-input, broker, admission, concurrency and limit test above; exactly-once counts per path; every E1 and D0 test still passes (the D0 forged-depth test uses legacy events, which keep the legacy check) |
| **E2-C4** Pi validation | The Pi load test, the E2 files in the H6 suite list, the reference and changelog | Originally: the Pi run passes the §9 load criteria, or decision 13 is revised. Revised on 2026-12-21: the Pi run passes the practical validation (1, 2 and 4 consumers meet the §9 criteria, a 600 s soak, safe degradation at 32 consumers × 200/s, the scenarios), with the limits documented; and every E2 suite passes on ARM64 with none skipped ([E2-C4 as built](#e2-c4-as-built))  Closed on 21 Dec 2026 by owner decision under the revised evidence scope; the formal result stays NOT ASSESSED ([decision](#decision-c4-accepted-and-closed-21-december-2026)) |

E3 (the contracts panel, the bindings view, typed completions, package inspection and a two-application E2E test) was authorised on 21 December 2026, after E2-C4 closed.

**F3-T1 is in no checkpoint.** E2 does not reduce the risk that any authenticated broker client publishes on `aeolus/acks/#`; it needs its own security design and fix.

## Open decisions for the E2 review

Preliminary review: E2-1, E2-2, E2-4 to E2-10 and E2-12 approved; E2-11 provisional pending the Pi load test; E2-3 revised below. C1 to C4 are built and accepted. E2-11 stands as built: the x86 measurement supports it (the read is 4 to 30 µs; [E2-C4 as built](#e2-c4-as-built)), and C4's acceptance did not depend on a Pi figure for it.

1. **E2-1. Trusted delivery follows the machine-access suspension.** One state, one journal, one recovery, which also withdraws every event approval. *Recommended.* The alternative, a separate event-authority flag, would need its own startup decision and recovery for the same journal.
2. **E2-2. Automatic reductions are journaled**, not only admin withdrawals. Without it, restoring a database copy taken before a producer's contract change revives the approval. *Recommended.*
3. **E2-3 (revised after the preliminary review). A reduction whose journal intent cannot be made durable is refused, with the transaction that needed it,** and trusted delivery is suspended (§6a). The first draft applied it unjournaled; that was wrong, because H3a clears a `journal-unwritable` suspension at restart without recovery, after which an older database copy would bring the approval back. The cost is that, while the journal is unavailable, a save, restore or delete that would end an approval, and a withdrawal, are refused.
4. **E2-4. Approvals are refused while machine access is suspended.** *Recommended:* an approval could not deliver, and recovery would withdraw it.
5. **E2-5. No self-subscription** in v1 (schema check). *Recommended;* it can be allowed later, since depth and buckets already bound it.
6. **E2-6. Approvals made by an admin who is later demoted or deleted stay in force**, as installation configuration, unlike Project API publications, which are withdrawn with their publisher. *Recommended,* because an approval is not a credential the admin holds. The alternative adds the approvals to `user.demote` and `user.delete` targets, as their Project API approvals are.
7. **E2-7. Prometheus metrics carry only an `outcome` label;** per-subscription detail is in the subscription API. This refines the D0 draft, which proposed id labels.
8. **E2-8. `events` joins the package trigger enum within `formatVersion` 1.** An installation from before E2 refuses such a package with a clear `trigger.type` problem. The alternative, `formatVersion` 2, would make every package unreadable to older installations.
9. **E2-9. Disabling a consumer, or changing its trigger, keeps its approvals;** delivery admission refuses it meanwhile. *Recommended:* it is the same as disabling any automation.
10. **E2-10. Declared emits ignore the legacy `triggerMeta.depth`** and use the trusted depth only, so a forged depth can neither reset nor block them.
11. **E2-11. Dispatch reads approved rows from SQLite** through the partial index on each emit, keeping the database the only copy of authority. The Pi load test confirms the cost; an in-memory index rebuilt on every change is the fallback.
12. **E2-12. A consumer's `context.topic` is `events/<alias>`**, and its commands' `trigger_topic` the same.

## Invariants

1. A declared subscription receives only events dispatched by the host from the producer's own execution. Nothing received from the broker reaches it, and no `events` rule runs from the legacy path.
2. Trusted provenance (producer, generation, contract, causation and depth) is generated by the host and never read from a payload, topic or envelope. Evidence marks it verified, and marks MQTT-claimed provenance unverified.
3. A payload delivered to a declared subscriber satisfies the approved contract, checked on the host before dispatch.
4. Only an explicit admin approval enters `approved`, and it binds the digest active at that moment. Nothing else widens or revives an approval: not a new deployment, a restore, an old digest active again, an import, a package or a matching name.
5. Approvals and producer choices are local and never leave the installation in a package.
6. An event grants the consumer no authority. Its actions stay within its own scope, and its evidence records its own commands.
7. Delivery is best effort and never replayed: not after a restart, a broker reconnect, a restore, a re-approval or a drop.
8. Every limit is enforced on the host in bytes or counts, and every refusal or drop is counted and visible. Nothing loops without bound.
9. Legacy events keep their current meaning, and their metadata is never described as authenticated.
10. A database rollback never leaves in force an approval the live system had ended. Every reduction has a journal record before it commits, or is made while trusted delivery is suspended pending a recovery that withdraws every approval.

## Decisions

Provisionally approved on 19 December 2026:

1. **Trusted path:** host dispatch from `events.emit` for declared events, the broker copy kept for legacy listeners, and declared subscriptions never fed from the broker (§1).
2. **Names and schema:** lowercase dot-separated declared names without `/`, and the Project API schema subset moved to a shared module (§3).
3. **Strict mode:** a project that declares events may emit only declared names by default, with an explicit `"strict": false` for gradual adoption (§3).
4. **Approval authority:** admins only in v1 (§6).
5. **Broker outage:** declared events dispatch locally while the broker is down, reported as `dispatched` alongside `published: false` (§4).
6. **Consumer trigger:** a new `events` trigger type (§7).
7. **Producer deletion:** keep the subscription row as `unavailable` rather than cascading it away (§6).
8. **Limits:** fan-out 32, 20 events per second (burst 40) per producer event, and the existing depth, gate and envelope bounds (§9).
9. **Tracked issues** F3-T1 to T7 stay tracked separately; the trusted path does not depend on them.

Approved with E1:

10. **Evidence provenance:** host or MQTT provenance and the producer's deployment generation in evidence, with immediate verified provenance kept apart from upstream causes that are not verified (§2).
11. **Database rollback:** event withdrawals and other reductions of event authority survive a database rollback through the H3a journal, with fail-closed recovery; the decisions table is not the authority record (§6a). Built in E2.
12. **Byte limits:** a 16 KiB payload and 64 KiB envelope for declared events, in UTF-8 bytes; the legacy check corrected to bytes with a changelog note; ingest bounded to 64 KiB before the `Buffer` is decoded or parsed (§4). Built in E1.
13. **Installation bucket (provisional):** 200 declared events per second, burst 400, subject to a bounded-dispatch load test on a Pi; tokens from the producer and installation buckets are taken atomically (§9). **Revised in C4:** the load test it depended on (200 per second to 32 consumers each, p99 under 50 ms) failed on x86-64 at every rate, even one per second, because the cost is per delivery, not per emit; it is no longer a release requirement. The bucket stays at 200 per second, burst 400, as an admission bound, not a throughput promise; the measured limits per number of consumers are documented instead ([E2-C4 as built](#e2-c4-as-built)). Accepted with C4 on 21 December 2026.

Amendments:

- **A. Eligibility:** only the active, running generation emits declared events; older, disabled, paused, deleted and not-running executions are refused, and generations are never mixed (§4a). Built in E1, keyed by activation instance at `62596f9`.
- **B. Contract digest:** over name, version and schema, without documentation (§3). Built in E1.

E2 design: the preliminary review approved E2-1, E2-2, E2-4 to E2-10 and E2-12; E2-11 is provisional pending the Pi load test; E2-3 was revised to refuse a reduction whose journal intent cannot be made durable, for final review ([open decisions](#open-decisions-for-the-e2-review)).

## Tracked issues outside F3

Found during D0. They are present behaviour, not caused by F3, and F3's trusted path does not depend on fixing them. Legacy broker provenance stays unverified however they are resolved.

| Id | Issue | Proposed handling |
|---|---|---|
| **F3-T1 (open, security)** | No broker security mode writes an ACL. In Shared Password and Per-Device modes every authenticated client may publish anywhere, including `aeolus/acks/#`, the acknowledgement control plane the REST policy protects. A client that learns a pending command's correlation id can publish an acknowledgement for it, which the tracker would record as the device's confirmation or failure. | **Needs its own security review and fix.** The trusted event path is secure without the broker, so F3 does not reduce this risk, and it must not be treated as closed when F3 ships. The broker `message_size_limit` belongs here too. |
| F3-T2 | Admins may publish, and retain, on `aeolus/events/` through `POST /api/mqtt/publish` and custom UI `publish()`. A retained forged event is redelivered at every backend reconnect. | Add `aeolus/events/` to the reserved prefixes, or at least refuse `retain` there. Small and separable. |
| F3-T3 | An unrestricted automation's `mqtt.publish` takes any topic, including `aeolus/events/` and `aeolus/acks/`. | Apply the reserved prefixes to `handlePublish` for automation sources. |
| F3-T4 | A received envelope's claimed `source` is persisted as the consumer's command-evidence trigger, and its `depth` resets the legacy causal guard. | Evidence: labelled unverified by `trigger_provenance` (§2, decision 10). Legacy depth: remains; the trusted chain does not use it. |
| F3-T5 | Automation events bypass scope admission: a scoped automation in any tab receives every event its topic pattern matches, from any producer. | Declared subscriptions require approval. Changing the legacy path is a compatibility decision. |
| F3-T6 (closed in E1) | The 64 KiB envelope limit compared `serialized.length` (UTF-16 code units), so a non-ASCII envelope could be nearly three times that in UTF-8 bytes. | Every envelope is measured in bytes, and a declared payload is limited to 16 KiB; changelog note for the legacy change (§4). |
| F3-T7 (closed in E1 for the backend) | MQTT ingest parsed any size of message on `aeolus/events/#`; the broker configuration sets no packet limit. | Ingest drops a message over 64 KiB before decoding it, counted. The broker `message_size_limit` stays with F3-T1. |

## Stage boundaries

- **D0 (done):** inventory, the baseline proof, the design and ADR-0029. No product change and no migration.
- **E1 (done):** the declaration parser, the shared schema subset, save-time validation, contracts in the deployment fingerprint, strict mode, host validation at emit, generation eligibility (amendment A), the contract digest (amendment B), byte-accurate size limits and bounded ingest (F3-T6, F3-T7), with legacy behaviour otherwise unchanged. No migration, subscriptions, approvals, dispatch or `events` trigger.
- **E2 (done):** migration 029, approvals and re-evaluation, the H3a journal extension (§6, §6a), the `events` trigger, trusted dispatch, provenance in evidence, atomic rate limits and metrics (§7 to §9), in the checkpoints E2-C1 to E2-C4, with the [test plan](#e2-test-plan). The design was accepted at `39e86d6`, C1 to C3 were accepted, and C4 was closed by owner decision on 21 December 2026 ([decision](#decision-c4-accepted-and-closed-21-december-2026)). F3-T1 is not part of E2.
- **E3 (implemented, Pi validation pending):** the contracts panel, the bindings view, typed completions, package inspection, docs, and an E2E test with two applications on a Pi with a real broker: the producer emits, the consumer shows the event, and disabling, withdrawing or spoofing stops trusted delivery, with nothing replayed at restart.

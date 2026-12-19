# Declared application events (F3)

**Status:** design approved for staged implementation; **E1 is implemented** ([E1 as built](#e1-as-built)). E2 and E3 need separate approval. The D0 inventory was taken at `03762cb`, when the latest migration was 028; E1 adds no migration. The decision record is [ADR-0029](../adr/0029-declared-application-events.md).

Decisions 1 to 9 were provisionally approved on 19 December 2026. The E1 review approved decisions 10 to 12, approved decision 13 provisionally, and added two amendments:

- **A:** an execution of an older generation must not emit a declared event under a newer contract, and eligibility after a disable, drain, delete or registration failure is defined ([§4a](#4a-who-may-emit-a-declared-event));
- **B:** the contract digest covers only the security-relevant name, version and schema ([§3](#3-declarations-contractseventsjson)).

> **F3-T1 is not closed by this design.** No broker security mode writes an ACL, so in Shared Password and Per-Device modes any authenticated client can publish on `aeolus/acks/#`, the command acknowledgement namespace. The trusted event path does not use the broker, so it is safe without ACLs, but the acknowledgement risk remains. It is tracked as a separate security issue ([Tracked issues](#tracked-issues-outside-f3)).

## The promise

Automation Project A declares that it publishes `tank.low` with a bounded payload schema. Project B declares that it consumes `tank.low`, and an admin approves B's subscription to one specific installed producer, A. When A emits, the host checks the payload against A's active declared contract. It delivers the event to B only through that approved subscription, with the producer identity attested by the host. A broker client that forges the JSON envelope cannot impersonate A. B still acts only with its own device and data permissions.

Events are occurrences, not current truth. "Latest tank level" stays in Shared State, collections in the Data Store, internal memory in automation state, and physical outcomes in Command Evidence. Delivery is local and best effort: no durable queue, no replay, no exactly-once and no global ordering.

## How it worked at D0 (code-path inventory)

This is the behaviour before F3. E1 changed the size bounds noted below and added declared events ([E1 as built](#e1-as-built)); the rest still holds.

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
- **No echo and no deduplication.** Aeolus receives its own broker copy of a declared event, and that copy reaches only topic rules. A declared subscriber therefore runs once per dispatch, and a legacy subscriber once per broker delivery. A test pins both counts (see the integration test proposal).
- **A forged envelope reaches only legacy listeners**, exactly as today, and never a declared subscription. That holds in every broker mode, with no broker configuration.
- **The broker alternative (ACLs on `aeolus/events/#`) is rejected for v1.** Open mode has no identity to bind. Shared Password gives every device the same identity. Per-Device has no ACLs today (F3-T1). Even with ACLs, a broker credential would be authenticated, not an automation.

### 2. Trusted provenance

The host generates provenance for every trusted delivery from the producer's own execution. Nothing in it is read from a broker message, a payload or a topic.

- **Producer:** `automationId` and `deploymentGeneration` from the producer's `ActiveExecutionContext`, and the active `deploymentId` and contract digest from the registered rule's active deployment.
- **Event:** a new `eventId` generated by the host, the declared `name` and `version`, and `emittedAt` from the host clock.
- **Causation:** the trusted chain is tracked separately from legacy metadata. A trusted delivery starts its consumer's execution with a host-held `trustedChain: { traceId, depth, parentEventId }`. When a declared event is emitted:
  - from an execution started by a trusted delivery, its depth is that chain's `depth + 1`, with the same `traceId`, and `causationId` is the parent's event id;
  - from any other execution, a new chain starts: depth 1, `traceId` = its own event id, and `causationId` is absent. That covers cron, MQTT device state, Shared State, a UI fire, and a legacy broker event.

  A legacy broker event's `meta.depth` is never used for the trusted chain, so a forged depth cannot reset it. A cycle that passes through the legacy path does start a new trusted chain at that hop. The per-producer rate limit is what bounds such a cycle (§9).
- **Delivered as** `context.event` (§7), and as the consumer execution's trigger metadata, flagged trusted.

**Immediate provenance and upstream causes (decision 10).** The host can attest only what it saw:

- **Verified, immediate:** producer automation X, on deployment generation G, emitted event E under contract digest D, at host time T. This holds whatever caused X to run.
- **Upstream cause, verified only if host-attested:** why X ran. A cron tick, a Shared State change, a UI fire, REST, or a trusted delivery is host-attested. A device state message or a legacy broker event is an MQTT claim, and stays unverified however many trusted hops follow it.

So the trusted event carries `cause: { provenance: "host" | "mqtt", kind, id }` for the producer's own trigger. An event emitted because of an MQTT message is a trusted event with an unverified cause, and the UI, evidence and reference say both things. Nothing describes the chain as trusted end to end unless every hop was host-attested. A trusted event also never copies identifiers from an MQTT cause into its verified fields.

**Command evidence** distinguishes the two. Migration 029 adds nullable columns to `command_records`:

- `trigger_provenance`: `host` when the host itself attests the trigger (a trusted event, cron, Shared State, a UI fire, REST), `mqtt` when the trigger was an MQTT message (device state or a legacy automation event), and `NULL` for records made before the migration;
- `trigger_deployment_generation`: the producer's generation, for a trusted event;
- for a trusted event, the provenance of the producer's own cause (`host` or `mqtt`), so evidence can show "verified producer, unverified upstream cause".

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

In E1 the result already has `reason` (a stable refusal code), `declared` and `contract`; `dispatched` and `dropped` arrive with dispatch in E2.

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

### 6. Subscriptions

A new table, `project_event_subscriptions` (migration 029), holds one row per consumer slot:

| Column | Meaning |
|---|---|
| `id` | Stable subscription id, used in metrics and gate identity |
| `subscriber_automation_id` | The consumer (cascade on delete) |
| `alias` | The consumer's declared slot; unique per subscriber |
| `producer_automation_id` | The exact producer, never a name or package id |
| `event_name`, `event_version`, `contract_digest` | What was approved |
| `status` | `pending`, `approved`, `stale`, `unavailable`, `withdrawn` |
| `status_reason` | Why it is not `approved` |
| `approval_id` | The approval currently in force, or `NULL` |
| `created_at`, `updated_at` | |

An append-only table, `project_event_subscription_decisions`, holds every decision: `approve` or `withdraw`, with actor, time, subscription, producer, event, version and digest. It is the audit record and is never rewritten.

**States and transitions:**

| From | To | By |
|---|---|---|
| (none) | `pending` | An admin choosing a producer for a declared alias |
| `pending`, `stale`, `unavailable` | `approved` | **Only** an explicit admin approval, which records a new decision for the digest active *at that moment* |
| `approved` | `stale` | The producer activates a deployment whose digest for the event differs from the approved one, or the consumer's declaration of the alias changes |
| `approved`, `stale` | `unavailable` | The producer is deleted or no longer declares the event |
| any | `withdrawn` | An admin withdrawing the approval |
| `withdrawn` | `pending` | Only an admin rebinding the alias |

The rules that matter for restore and contract changes:

- **Only the approval action enters `approved`.** The activation service, an F2 restore, startup, an import and a contract change can move a subscription *out of* `approved`, but never into it.
- **An old digest becoming active again does not revive anything.** Suppose a subscription was approved for digest D1, went `stale` when the producer moved to D2, and the producer is then restored to D1. The subscription stays `stale` until an admin approves it again. The same holds for `withdrawn` and `unavailable`, and on the consumer side when a consumer is restored to a version that declares a withdrawn alias again.
- **Approval binds the current digest.** Approving a stale subscription approves whatever digest is active then, never the one it had before.
- **Re-evaluated by the activation service** whenever either side activates a deployment, including restore, and at startup. While an approval stays valid it continues across restarts and across a restore to the same digest. Nothing that happened while it was not `approved` is delivered afterwards.
**Withdrawals survive a database rollback (decision 11).** A database restore brings back the subscription rows of the backup's time. It must not bring back an approval an admin withdrew after the backup. This is designed around the existing H3a access journal (`AEOLUS_SECRETS_DIR/access-journal/`, [hardening design](project-apis-security-hardening.md#h3-design-revision-2-crash-consistent-revocation-journal)), not a new mechanism. It is built in E2; E1 implements none of it.

- **What is journaled:** every admin action that reduces event authority: withdrawing an approval, rebinding an alias away from a producer, and deleting a subscription. Automatic reductions (`stale`, `unavailable`) are not, because they are recomputed from the active deployments at startup and can only narrow.
- **Protocol:** the H3a rule unchanged. A MAC-protected intent record goes to the journal before the database change commits, then a commit record. If the intent cannot be made durable, the withdrawal is refused **and trusted event delivery is suspended** until the journal is writable, so a withdrawal never silently fails to stick.
- **Additions are not journaled.** An approval or a binding only adds authority; a rollback that loses it removes authority, and replay never re-adds anything.
- **Startup:** the existing epoch comparison runs before any trusted dispatch. Replaying journaled withdrawals onto an older database re-applies them, so the database never grants more than the live system last did. A journal that is missing, unreadable, older than the database or fails its MAC suspends trusted event delivery (fail closed), alongside machine access. Legacy events are unaffected.
- **Recovery** is the existing journaled `access-recovery`, extended to withdraw every event approval before lifting the suspension.
- **The decisions table is not the authority.** `project_event_subscription_decisions` in SQLite is the audit view. It is restored with the database and cannot by itself prove that a withdrawal happened.

The same limits as H3a apply: a rollback of the whole machine, or of the database and secrets volume together, cannot be detected on the host.

**Who approves:** admins only in v1, whatever the tabs of the two automations. An approval is a cross-automation data flow that no existing tab permission models.

### 7. Delivering to the consumer

An automation has one trigger type. F3 adds one: `events`. An automation with this trigger runs when any of its approved subscriptions delivers. It receives:

```text
context.event = {
  alias, name, version, payload,                            // payload validated against the approved contract
  eventId, emittedAt, receivedAt,                           // host clock
  producer: { automationId, deploymentGeneration },         // host-attested (§2)
  causationId, traceId, depth,                              // the trusted chain (§2)
  trusted: true
}
```

`context.state` is the payload, as today, so existing Logic patterns still read. Nothing in `context.event` comes from a broker message. `context.meta` keeps its current meaning for the legacy paths and is not set from untrusted data on the trusted one.

### 8. Authorization and checks at delivery

At dispatch, for each approved subscription to the emitted producer, name and version, the host checks that:

- the subscriber exists, is enabled and is running its active deployment (D2 runtime `running`);
- its active deployment still declares the alias;
- the approved digest equals the one emitted;
- the producer still exists (F2-T1 already refuses a deleted producer's emit).

A failed check is a counted drop with its reason, not an error to the producer. The delivery then goes through the subscriber's own `ExecutionGate` queue as a discrete occurrence, with the D2 `isCurrent` check at dequeue. Everything the consumer does afterwards goes through its own `AutomationScopeResolver` and `CommandService`. An event grants no device, Shared State, Data Store or credential access, and none of the producer's state.

### 9. Limits and overload

The goal is that no emitter, cycle or burst can exhaust a Pi, and that every refusal is counted and visible.

**Rate limits** are token buckets in memory, reset at restart (documented):

| Bucket | Key | Capacity | Refill |
|---|---|---|---|
| Producer event | `(producerAutomationId, eventName)` | 40 | 20 per second |
| Installation | all declared emits | 400 | 200 per second (provisional, decision 13) |

- **Accounting.** Each declared `emit` that passes the name and contract checks takes one token from both buckets, before the broker copy and before dispatch. It is taken once, however many subscribers there are.
- **Atomic.** The two tokens are taken together or not at all: both buckets are refilled and checked, then both are decremented only if both have a token. A refusal by the installation bucket does not use the producer's token, and the reverse. Node runs this synchronously, so no other emit can interleave.
- **Provisional installation limit.** 200 per second, burst 400, is confirmed or changed by a bounded-dispatch load test on a Raspberry Pi 5 in E2: sustained emits at the limit with 32 subscribers each, measuring event-loop delay, gate queue drops and memory.
- **Not counted:** refusals before that point (an undeclared name in strict mode, an invalid payload, a size or depth refusal). They have their own counters.
- **An empty bucket refuses the emit:** `published: false, dispatched: 0, error: "rate-limited"`, with no broker copy and no dispatch. The producer sees it; nothing is queued for later.
- **Legacy events** (undeclared names with `"strict": false`, or projects without contracts) keep today's behaviour. They have no bucket in v1, and a legacy rate limit would be a compatibility decision.

**Bounded dispatch:**

- At most **32 approved subscriptions** per producer event. The 33rd approval is refused, so dispatch is never wider.
- Dispatch is **synchronous enqueue only**. For each subscription it runs the §8 checks and submits one request to the subscriber's gate. It awaits nothing, so the producer's `emit` costs at most 32 checks and submits, and returns.
- **Queueing:** the existing gate limits stand. There are 10 executions active across the installation, and each `events` rule queues at most 3 deliveries, with no coalescing because events are occurrences. A delivery to a full queue is dropped and counted for that subscription as `queue-full`.
- **Upper bound:** pending trusted deliveries can never exceed 3 per `events` rule.
- **A drop is never retried** and never replayed later.

**Cycles:**

- The trusted chain's depth is host-tracked and refused above 16 (`error: "depth"`, counted with the trace id).
- Each hop of a cycle is an emit by some producer, so it consumes that producer's bucket. A cycle of *k* producers runs at most 20 events per second per producer, and the installation bucket caps the total.
- A cycle that passes through a legacy hop restarts the trusted depth (§2). The buckets still bound it.
- Every refused or dropped hop is counted. The logs record the producer, the event, the subscription and the trace id, at most one warning per bucket per minute.

**Observability:**

- Counters for emitted, refused (by reason: `undeclared`, `invalid-payload`, `too-large`, `depth`, `rate-limited`), dispatched, dropped (by reason: `not-running`, `stale`, `queue-full`) and delivered.
- Labels are the producer, event and subscription ids only; no payload or alias text.
- Each subscription shows its last delivery and its last drop, with the reason and time, in the bindings view.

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
  - The strict package schema does not change.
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
| Eligibility (§4a) | `eventEmissionEligibility` in the activation service, wired in `src/index.ts` |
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
11. **Database rollback:** event withdrawals and other admin reductions of event authority survive a database rollback through the H3a journal, with fail-closed recovery; the decisions table is not the authority record (§6). Designed now, built in E2.
12. **Byte limits:** a 16 KiB payload and 64 KiB envelope for declared events, in UTF-8 bytes; the legacy check corrected to bytes with a changelog note; ingest bounded to 64 KiB before the `Buffer` is decoded or parsed (§4). Built in E1.
13. **Installation bucket (provisional):** 200 declared events per second, burst 400, subject to a bounded-dispatch load test on a Pi; tokens from the producer and installation buckets are taken atomically (§9).

Amendments:

- **A. Eligibility:** only the active, running generation emits declared events; older, disabled, paused, deleted and not-running executions are refused, and generations are never mixed (§4a). Built in E1.
- **B. Contract digest:** over name, version and schema, without documentation (§3). Built in E1.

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
- **E2 (needs approval):** migration 029 (subscriptions, decisions, evidence provenance), approval and withdrawal, the H3a journal extension for withdrawals (§6), host dispatch, the `events` trigger, trusted provenance, activation-service re-evaluation, atomic rate limits, metrics, and the Pi load test for decision 13. Tested under broker outage, restart, restore, database rollback and forgery.
- **E3 (needs approval):** the contracts panel, the bindings view, typed completions, package inspection, docs, an E2E test with two applications, and a Pi run with a real broker.

## Integration test proposal

| Scenario | Proof | Stage |
|---|---|---|
| An arbitrary MQTT client publishes an envelope claiming A | No delivery to a declared subscriber of A; the legacy topic trigger behaves as today | E2 |
| One declared emit with a declared subscriber and a legacy topic listener | The `events` rule runs exactly once from host dispatch, and ignores the broker copy; the topic rule runs exactly once from the broker copy | E2 |
| A trusted delivery's consumer issues a command | Evidence records `trigger_provenance: host`, the producer and its generation; a command after a broker event records `mqtt` and is shown as unverified | E2 |
| A forged envelope with `depth: 0` feeds a legacy consumer that emits a declared event | The trusted chain starts at depth 1 from the host, not from the forged depth | E2 |
| A strict project emits an undeclared event | Refused; no broker copy, no dispatch | E1 (built) |
| A payload violates the schema, exceeds the byte limits in multi-byte characters, or is not JSON | Bounded refusal; no broker copy, no subscriber execution | E1 (built) |
| A large message arrives on `aeolus/events/` | Refused before parsing, counted | E1 (built) |
| Two installations of one package publish the same event | The subscription receives only from the approved installation | E2 |
| The producer's contract changes, then it is restored to the approved digest | `stale`, then still `stale` after the restore; delivers only after a new approval, which binds the current digest | E2 |
| An approval is withdrawn, then the producer or consumer is restored or redeployed | Stays `withdrawn`; nothing delivered | E2 |
| The producer is deleted, or stops declaring the event | `unavailable` with a reason; nothing delivered | E2 |
| A package with declarations is exported, imported and installed | It carries the declaration file only; no subscription row exists until an admin binds and approves locally; the declaration schema refuses a producer field | E2/E3 |
| A producer emits above its rate | Refused as `rate-limited` with no broker copy and no dispatch; counted | E2 |
| A consumer's queue is full | `queue-full` drop per subscription, counted; no retry | E2 |
| A cycle between two declared projects | Stopped by host depth, bounded by the buckets, counted | E2 |
| The broker is down, or the host is killed with SIGKILL | Local dispatch reported truthfully; nothing replayed after restart; approved subscriptions continue; no paused or pending work resumes | E2 |
| An execution of an older generation, or one finishing after a disable, drain, restore or delete, emits a declared event | Refused with its reason; nothing published | E1 (built) |
| An API GET handler tries to emit | Still a ReferenceError in the API sandbox | E1 (existing tests) |
| Two applications on a Pi with a real broker | The producer emits; the consumer shows the event; disabling, withdrawing or spoofing stops trusted delivery; a restart replays nothing | E3 |

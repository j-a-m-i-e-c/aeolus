# Automation runtime

Aeolus script automations are authored as bounded multi-file Automation Projects with backend Logic and an optional custom UI. See [Automation Projects](../architecture/AUTOMATION_PROJECTS.md) for the source, compilation and compatibility model.

## Rule types

### Form rules (runtime only)

Form rules store a trigger, optional condition and action configuration instead of user code. They predate the Logic editor and are no longer authored from the dashboard, but the runtime is fully retained: existing rows load, register, run, toggle and delete as before, and they dispatch through the same action layer as script rules.

### Script rules

Script rules contain an Automation Project. `logic/index.ts` is the default backend entrypoint and `ui/index.tsx` is the optional UI entrypoint. Relative imports resolve only within the project (with React and `@aeolus/ui` provided by the UI sandbox). The project is bundled with esbuild in memory when saved, then the compiled Logic is executed in an isolated V8 context when triggered.

The editor presents one consistent project surface: **Logic**, optional **UI**, and **Files** are primary navigation, with the file tree available when an automation needs additional local modules. The **Events** view checks the project’s [event declarations](#declared-events-contractseventsjson). On saved projects outside the public demo, admins also see **Endpoints**, where a project's read-only HTTP endpoints are published and their client access managed ([Project APIs](project-apis.md#publishing-and-access-in-the-editor)).

For non-trivial projects, **Logic and UI should be readable orchestration entry points rather than implementation buckets**. They are also not meant to be empty forwarding shims. `logic/index.ts` should expose the important trigger routing and control flow; `ui/index.tsx` should expose state selection, operator intents and high-level composition. Policy internals, device/command plumbing, data projection, demo scaffolding, SVGs and substantial visual components belong in named local modules. The goal is that a reader can understand the project before opening Files, then use Files to inspect how it is implemented.

New Logic uses a normal module entrypoint:

```ts
export default async function run(context: EventContext) {
  log.info(`Triggered by ${context.topic}`);
}
```

The compiler registers the exported function with Aeolus' completion wrapper internally. Existing Project source that explicitly calls `automation({...})` remains accepted for pre-release compatibility, but it is not a second authoring model.

## Triggers

Choose one automatic trigger or select **None** for manual operation.

- an MQTT topic pattern, including `+` and `#` wildcards;
- a Shared State path pattern (`shared-state`);
- a five-field cron schedule;
- `events`: a declared event delivered by Aeolus to one of the automation's approved
  subscriptions (see [Trusted delivery](#trusted-delivery-the-events-trigger)). No MQTT
  message, device state or Shared State change wakes it.

An enabled automation can also receive a manual fire or a named event from its own UI. A UI event is independent of the **Events** trigger. Only an approved delivery supplies `context.event`.

Cron rules are managed by `CronTimerManager`. The engine creates a normal event context when the schedule fires, so scheduled and MQTT rules use the same execution pipeline.

Removing or replacing a schedule invalidates any pending tick belonging to the old schedule. Actions that already started continue to run.

When the MQTT client is closing, new publish attempts fail with `MQTT client not connected`. Aeolus does not automatically resend a rejected publish after reconnecting. During a graceful close MQTT.js can still receive broker acknowledgements for earlier publishes. A broker acknowledgement alone cannot confirm that a device acted.

### Shared State triggers

A `shared-state` rule is woken when a durable shared value actually changes. The pattern
is a `<bucket>/<key>` path, matched with the same `+` and `#` wildcards as a topic:

```text
bunker-summary/power    one value
bunker-summary/+        every key in that bucket
bunker-summary/#        every key in that bucket
+/power                 the `power` key of every bucket
```

This is pattern syntax only. Shared State never reaches MQTT, and the two namespaces do
not mix: an MQTT publish on `bunker-summary/power` cannot wake a `shared-state` rule, and
a Shared State change cannot wake an `mqtt` rule whose pattern would match.

Three behaviours follow from Shared State being current truth rather than an occurrence:

- **An unchanged write triggers nothing.** `shared.set()` with the value already stored is
  a complete no-op.
- **Pending work is coalesced keep-latest, per bucket and key.** If a consumer is busy
  while values 2, 3 and 4 arrive, it runs for 1 and then for 4 — the durable key already
  holds 4, so 2 and 3 have nothing left to say. Different keys never displace each other.
- **The context does not impersonate a device.** `context.deviceId` is empty,
  `context.topic` is the path, and `context.meta.sharedState` names the bucket and key.

```ts
export default async function run(context: EventContext) {
  const changed = context.meta?.sharedState;
  if (changed?.deleted) return;          // `null` is a legitimate value, so check this
  if (typeof shared === "undefined") throw new Error("Shared State unavailable");
  const power = shared.get("bunker-summary", "power");
  if (power !== undefined) state.set("latestPower", power);
}
```

An overview composing several keys should read each one's current value rather than
relying on the payload that woke it. That is what makes it correct after a restart, after
a coalesced burst, and after a wake-up it never saw.

See [ADR-0016](../adr/0016-shared-state-and-automation-events.md) for why summaries are
Shared State rather than Automation Events.

## Event context

Logic receives a `context` object containing the trigger topic, state payload and timing information. UI-fired events use:

```text
ui/{ruleId}/{eventName}
```

with the UI payload available as `context.state`.

## Isolated Logic execution

`src/automations/sandbox.ts` uses `isolated-vm`.

Each execution receives:

- a fresh isolate;
- a 32 MB memory limit;
- a five-second timeout;
- copied device and event data;
- a restricted set of host functions.

It does not receive Node.js globals, filesystem access, `process` or arbitrary module imports.

The exposed API includes:

- `devices`
- `mqtt`
- `state` — this automation's own durable state
- `shared` — durable current values shared between unrestricted, admin-authored automations
- `db` for historical Collections, when the Data Store is enabled
- `events` when the automation-event service is available
- `roles` — `roles.device(name)`, the local device bound to a role the automation's [package](../architecture/portable-automation-projects.md) declares
- `http`
- `log`
- `context`

Optional capabilities are omitted when their backing service is unavailable; their absence does not prevent otherwise-valid Logic from starting.

`roles.device(name)` returns the device id an admin bound to that role, or `undefined` when the role is not declared, not bound (an optional role may stay unbound), or its device has been removed or no longer reports the role's declared type and capabilities. It is checked on every call and never substitutes another device, so Logic should act only on a defined result. For a scoped automation it is also `undefined` for a device the owning tab does not expose. A binding chooses hardware; it is not a permission: commands still go through the automation's own authority, and an admin-authored automation can still address any device through `devices.*`, MQTT, HTTP and events.
The sandbox returns an explicit result for success, runtime failure, timeout, memory failure or runtime unavailability.

Logic can use `http.get` and `http.post` to call public HTTP(S) services. An admin can also [allow a project to contact local devices](#local-http-for-automation-projects). Generic webhook actions remain public-only and are unavailable to scoped automations.

Aeolus checks every DNS answer when connecting, verifies TLS certificates and returns 3xx responses without following redirects. Requests are limited to 256 KiB and responses to 1 MiB. Aeolus sets transport headers (`Host`, `Connection`, `Content-Length`, `Transfer-Encoding`, `Accept-Encoding`, `Proxy-*` and similar) and ignores any values the author supplies for them. Aeolus requests `Accept-Encoding: identity` and decodes compressed responses within the same size limit.

Requests time out after 10 seconds by default. Logic can pass `timeoutMs`, clamped to 1–25 seconds. Consider `Promise.all` for independent slow requests to stay within the 30-second run budget. Webhooks always use the default. A refused, failed or timed-out Logic request resolves with `status: 0` and the reason in `body`, such as `Outbound request timed out after 25000 ms`.

For module-style Automation Projects, the compiler routes the exported Logic function through the same internal completion machinery used by `automation()`. The host waits for the exported function and drains in-flight device-command promises before resolving, bounded by a 30-second completion budget separate from the 5-second CPU timeout.

If Logic or any tracked device command is still pending when that shared budget expires, Aeolus records the run as unsuccessful. History shows the timeout and only the command results received before the run closed, in issue order. A late result cannot change the recorded run. Aeolus does not retry the run or cancel commands already sent. **Check the device state before retrying** because a device may still act.

Inside a normal `run(context)` function, `devices.action()` returns an `ActionResult`; author code decides whether to throw/return after a failed result before executing later statements. For the compatibility `automation({ actions: [...] })` helper, separate action callbacks are awaited in order and fail-fast after a logical command failure unless `continueOnFailure: true` is set.

### Checking the source of a reading

`devices.get(id)` and `devices.list()` include the [field origins and times](data-and-storage.md#device-state-provenance) visible to this project. Use the field you depend on. A recent update to a fan does not tell you when the controller last reported the temperature.

```ts
const sensor = devices.get("workshop");
const temperature = sensor?.stateProvenance?.temperature;
if (temperature?.origin === "mqtt") {
  log.info("Live temperature report received at " + new Date(temperature.receivedAt).toISOString());
}
```

An absent field origin means unknown. The device snapshot is taken for the run. These fields do not change command confirmation rules or start new runs.

### Checking for silence

For a tank that sends one reading per minute, an admin might [set a five-minute timeout](dashboard.md#device-reporting-timeouts). Logic sees `lastReportAt` in Unix milliseconds and, when configured, `reportTimeoutSeconds` and `reportingStatus`. The status is a snapshot taken at the start of the run.

```ts
const tank = devices.get("tank");
if (tank?.reportingStatus === "overdue") {
  log.warn("Tank report overdue. Check the sensor before using the level.");
}
```

The other statuses are `no-report` and `reporting`. With the timeout off, `reportingStatus` is absent. Crossing the timeout and recovering never start a run by themselves. Use an existing schedule if Logic needs to check periodically. A custom React panel receives the last report time and timeout in its device data and can calculate the current age as time passes.

## Local HTTP for Automation Projects

An Automation Project is one saved script automation with its own Logic, UI and Files. An admin can grant its server-side Logic access to devices on the local network. The permission covers every approved network on this installation. Devices can change address within a range without needing a new approval.

1. Open **Security → Automation networking** and turn on **Allow local HTTP requests**.
2. Select a detected network or enter one private IPv4 range per line in **Approved networks**. For example, `192.168.1.0/24` covers devices from `192.168.1.1` to `192.168.1.254`. Aeolus accepts up to 32 ranges within `10.0.0.0/8`, `172.16.0.0/12` or `192.168.0.0/16`.
3. Tick the projects you trust under **Automation Projects** and choose **Save changes**.

If you tick **Water Management**, its Logic can use `await http.get("http://192.168.1.42/status")` or the existing `http.post` method. Leave other projects unchecked to keep their HTTP requests public-only. A range can include routers and other services as well as devices. Review the Logic you approve, including how it handles input from outside the project.

Local access starts off. Only saved, admin-controlled projects appear here. New projects, including fresh imports, start unchecked. An approval stays with the installed project across edits, deployment restores and restarts. Review the restored Logic against every approved range. Installing another copy creates a new ID that needs its own approval. Deleting the project removes its approval. Turn off the switch and save to pause access while keeping your selections. Changes apply to the next request, including during a run. They cannot recall a request already sent.

If a request returns `status: 0`, check `body` for the reason. An admin can also open **System → Application Logs** and filter by **Warn**. A permission error tells you whether to turn on local HTTP, select the named project or approve the device's network. Changing these settings cannot fix a certificate error or a timeout.

The Aeolus server's own interface addresses, loopback and link-local addresses remain blocked. A hostname must resolve entirely to public addresses or entirely to approved private IPv4 addresses. The public demo has no local HTTP access. This setting leaves incoming Project APIs, browser UI, connectors and webhooks unchanged.

## Logic and UI state

Each script automation has private persistent state.

`state` is private to one automation. To share a current value deliberately, use `shared`;
to keep a history of observations, write a Collection record with `db`. See
[Data and storage](data-and-storage.md).

For the UI-side mental model behind `read()`, `save()`, `fire()` and `saveAndFire()`, including when state should stay separate from an event, see [Custom UI SDK: state, events and operator intent](custom-ui-sdk.md).

### Handling a rejected collection write

When the Data Store is enabled, `db.write()` returns `true` for a saved record. The default is best effort. If the store rejects a write, Logic receives `false` and can continue. Existing scripts that ignore the return value can keep running. A script that tested the previous `undefined` return value should check the boolean instead.

```typescript
if (typeof db !== "undefined" && !db.write("tank-levels", { litres: 420 })) {
  log.warn("Skipped a tank reading");
}
```

When later steps depend on the record, request a required write before those steps.

```typescript
if (typeof db === "undefined") throw new Error("Enable the Data Store before starting a batch");
db.write("batch-starts", { batch: 42 }, { required: true });
state.set("activeBatch", 42);
```

If the second example cannot save the record, it throws and skips the state update. An uncaught error fails the run. The author can catch the error to handle it explicitly. Earlier writes and device actions stay in effect. Aeolus never replays them to repair a missed sample.

A refused `db.write` in either mode flags the run with `dataWriteFailed: true` in the completion event and manual fire response. The flag survives a caught error or a later successful write. Viewers connected to that automation see a dismissible warning. The sandbox logs one write warning per affected run. Storage diagnostics can also log individual refusals, including the collection name when the collection limit is reached. This live warning is separate from `historyRecorded: false`, which means the engine could not save its own execution history. No warning is replayed when a dashboard reconnects.

When a run starts with recording disabled the sandbox omits `db`. Checking `typeof db` works even then. Optional chaining on an absent global can throw. Skipping the call or throwing your own availability error never sets the write-refusal flag by itself.

### Logic to UI

```javascript
state.set("mode", "armed");
```

The value is written to SQLite and emitted over WebSocket. The paired UI can read it with:

```javascript
const mode = aeolus.read("mode");
```

### UI to Logic, passive

```javascript
aeolus.save("target", 25);
```

This requests a change without starting Logic. Once the server saves it, a later run can read the setting.

```javascript
const target = state.get("target");
```

### UI to Logic, immediate

```javascript
aeolus.fire("target-changed", { value: 25 });
```

This requests a run with the payload in `context.state`.

For a setting that should also trigger Logic, `saveAndFire(key, value)` sends
one request. The server checks the enabled automation and input, saves the
value, then requests a run on `ui/<ruleId>/state-set` with `{ key, value }`.
The setting can persist even if the run never starts or fails.

`read` returns the local snapshot synchronously. The component methods
`save`, `fire`, `saveAndFire` and `publish` return `void`. Awaiting them cannot
confirm persistence or execution. A local read can reflect an optimistic
edit immediately. Use a separate result written by Logic, execution history
or command evidence to display an outcome. See the [UI SDK](custom-ui-sdk.md).

## Custom UI sandbox

Custom UI source is transpiled to an ES module and served to a sandbox runtime.

The browser boundary is:

```text
Dashboard
   ↕ MessageChannel
Host SDK broker
   ↕ validated RPC
Opaque-origin iframe
   ↕
Custom React component
```

The iframe uses `sandbox="allow-scripts"` without `allow-same-origin`. It cannot directly access the dashboard DOM, authentication store or access token.

The host exposes a bounded SDK for:

- automation state;
- firing the paired Logic;
- device reads and control;
- MQTT publishing;
- selected history and platform data.

### Styling a custom UI

Tailwind classes are not available inside the sandbox: the host stylesheet is
compiled from `frontend/src` only, so a class authored in a project is purged and
renders as nothing. A custom UI styles itself with inline style objects.

`@aeolus/ui` is the second module a custom UI may import, alongside React. It
supplies the theme tokens, operator-control presentation and number formatting:

```tsx
import { control, percent, tokens } from "@aeolus/ui";

<button {...control({ disabled: pumpOn })} onClick={start}>Start pump</button>
<span style={{ color: tokens.color.textSecondary }}>{percent(level)}</span>
```

`control()` resolves a control to one of `available`, `current`, `disabled`,
`pending` or `danger` and returns the matching style plus the `disabled` and ARIA
attributes, so an action that is inappropriate for the current state looks
unavailable rather than only carrying the HTML attribute. `toggleProps()` covers a
mode switch, which stays pressable while on. The formatters accept the `unknown`
that `read()` returns and render a placeholder rather than a raw float or
`undefined` for a reading that has not arrived.

The module is pure functions, constants and style objects. It performs no I/O and
holds no reference to the SDK or the host page, so it widens what a custom UI can
express without widening what it can do. Any other bare import is still refused at
compile time.

### Command Evidence

Command Evidence is a platform-owned runtime surface.

Every Automation Pane has an **Evidence** button beside **Edit**. The inspector shows
the recent physical commands issued by that automation, groups commands that belong to
the same execution, and renders the fixed Aeolus proof scaffold:

```text
REQUESTED → DISPATCHED → ACKNOWLEDGED → OBSERVED
```

The inspector reads durable command history from the backend and merges it with the
live lifecycle feed. A stage appears only when Aeolus records it. Unsupported,
unconfigured and not-required stages stay visible and say why they were not reached.

This keeps authored UIs about their physical system. A water automation should spend
its space on tanks, pumps and operator controls rather than recreating the platform's
audit UI.

This excerpt from the [simulated transfer](../../demo/seed/projects/farm-water/logic/transfer.ts)
assumes the project has already checked the pump and flow meter, the source
and destination levels, the available power and the requested volume. Use the
complete project on a disposable simulator. The excerpt alone has no stop logic.

```ts
const result = await devices.action(
  pump.id,
  "command",
  { payload: { on: true, litres } },
  {
    tier: "observed",
    deviceId: flow.id,
    condition: { field: "litresPerMinute", op: "gt", value: 0 },
    timeoutMs: 5000,
    evidence: {
      intent: "Transfer " + litres + " L",
      observedLabel: "flow detected",
    },
  },
);
if (!result.success) {
  log.warn(result.error ?? "Pump start unconfirmed. Check actual flow before retrying.");
  return;
}
```

Here `OBSERVED` means the meter reported flow. It takes separate readings
to establish the volume delivered and to confirm that flow stopped. The labels
`intent` and `observedLabel` explain the operation without changing the
required evidence. The failure branch above shows how to stop the rest of
this function. The complete project also updates its transfer state.

The inspector is authorized like the automation itself. A user with read access to an
automation can inspect commands issued by that automation and cannot use the endpoint
to enumerate commands from another automation, REST actions or system commands.

### Programmatic evidence in Logic and custom UI

The lower-level evidence APIs remain available when an automation genuinely needs to
reason about or present command evidence itself:

```ts
const receipt = devices.commandEvidence(result.commandId);
const execution = devices.executionEvidence();
```

Both reads are scoped to the calling rule. `executionEvidence()` normally resolves the
running execution on the host, so it takes no argument.

`@aeolus/ui` still exports `commandProof()`, `CommandProofCard` and
`CommandExecutionCard` for bespoke custom UIs. They are optional components now, not
something each normal pane is expected to mount.

Use `CommandExecutionCard` instead of a single-command receipt when one execution
issues several physical commands. Commands within one execution may honestly prove
different tiers; the group therefore reports how many commands proved what was asked
rather than inventing one tier for the whole execution.

### If your UI still calls the ladder helpers

`commandLadder()`, `commandVerdict()`, `rungProps()` and `verdictProps()` were removed
([ADR-0014](../adr/0014-fixed-command-proof-scaffold.md)). They derived one rung per
recorded transition, so a stage a device can never reach looked exactly like a stage
that was required and never came.

They are not aliased to anything:

| Removed | Use instead |
| --- | --- |
| `commandLadder(evidence)` | `commandProof(evidence)`, or `<CommandProofCard/>` |
| `commandVerdict(evidence)` | `commandProof(evidence)` |
| `rungProps(rung)` | `proofStageProps(stage)`, or `<CommandProofCard/>` |
| `verdictProps(verdict)` | `proofHeadlineProps(proof)`, or `<CommandProofCard/>` |

### Live command activity

`aeolus.commands` remains available to custom UIs as an advanced read-only capability.
It contains this automation's recent commands as lifecycle events are durably recorded.

Use it when the authored UI needs domain-specific feedback such as a compact
"verifying pump start" indicator. Do not use it merely to recreate the standard
Evidence inspector.

Important properties:

- stages arrive from real durable lifecycle writes, never client timers;
- the live message intentionally carries less metadata than a full durable receipt;
- the bounded live feed starts empty and resets on disconnect, including
  during token renewal. An empty feed tells you nothing about a command's
  outcome. The Evidence inspector refreshes saved history on reconnect.
- historical backfill belongs to the platform Evidence inspector, not the sandbox
  frame.

## Actions

Built-in action handlers include:

- MQTT publish;
- device toggle;
- arbitrary device action;
- log;
- delay;
- webhook.

Connectors may contribute additional action handlers and condition factories while enabled.

## Command result model

Aeolus distinguishes several possible stages of a physical command:

```text
REQUESTED
  ├─ FAILED
  └─ DISPATCHED
       ├─ ACKNOWLEDGED
       ├─ OBSERVED
       ├─ TIMED_OUT
       └─ STATE_MISMATCH
```

A command only uses the tiers supported by its path:

- dispatch confirms that Aeolus handed the request to the transport;
- acknowledgement requires a device or connector capable of correlating a response;
- observation uses a specified device-state condition, which may be on another device such as a flow sensor.

### What each stage proves, and what it does not

The tiers are a capability ladder, not a promise that every command traverses it. A
command whose highest honest tier is `ACKNOWLEDGED` or `DISPATCHED` is correct, not
deficient. Aeolus never manufactures an acknowledgement or an observation, and never
labels a lower-tier result as a higher one.

| Stage | Proves | Does not prove |
|---|---|---|
| `REQUESTED` | The command passed pre-acceptance validation and entered the physical-command pipeline. | Nothing about the device. A click refused by scope or handler resolution never becomes a `REQUESTED` record and has no `commandId`. |
| `DISPATCHED` | Aeolus handed the command to the configured transport or integration. | That the device received it, or accepted it. |
| `ACKNOWLEDGED` | A command-correlated acknowledgement came back from a capable device or integration. | That the physical effect occurred. Not all hardware supports this at all. |
| `OBSERVED` | A configured telemetry condition representing the desired effect was satisfied within the confirmation window. | That the effect is complete or durable. Not every command has a meaningful observable effect, and not every installation has a suitable sensor. |

An observation may come from a separate sensor or from a genuinely measured channel on
the target device — a tachometer, a brightness reading, a measured position. Reading
back the device's own echoed command flag is not an observation; it proves the device
stored the request.

When a pump command names a separate flow meter, the pump's reply can acknowledge
or reject the command. Its attached state cannot satisfy or contradict the meter
condition. For a same-device check, a live reply can supply measured `state`.
MQTT packets marked as retained can populate the dashboard, but their state cannot
confirm an observation. A missing, null or blank reading never counts as zero.

The confirmation window starts when Aeolus registers the wait before dispatch.
Aeolus checks elapsed time when the tracker receives a reply or reading, even if
the timeout callback is delayed. This bounds receipt time. It cannot establish
when the sensor sampled the value or which command caused a change.

### Reading command timing

An `OBSERVED` record shows that a reading matched the condition. Command history
keeps the comparison and receipt timing when supplied. It does not store the
exact matching value. For example, a recorded `litresPerMinute > 0` means the meter reported
positive flow. The zero is the threshold. You cannot recover the measured flow
rate from that record or assume the latest meter reading was the one that matched.

Expand **View proof** in Command Evidence to compare the time Aeolus recorded
dispatch with the time it received a reply or reading. Times are in UTC.
A reading can satisfy a condition while the connector is still handling the
command. For example, a bridge may still be reading its current state before
writing a new value. A fast reply can also arrive after transmission but
before Aeolus processes the handler's result. The inspector flags both as early evidence.
The exact send time is unknown. Check the physical state before retrying.

For a recorded transition, `timestamp` remains the time Aeolus recorded the stage.
When available, `details.evidenceReceivedAt` is the host receipt time in epoch
milliseconds. `details.dispatchPhaseAtReceipt` is `pending` or `completed`
according to whether Aeolus had processed a successful dispatch result when
that evidence arrived. A handler may already have returned while the result
is still pending in Aeolus. This distinction survives equal timestamps.
`details.dispatchInferred` identifies a dispatch inferred from a fast reply.
Older records without receipt timing show it as unknown. Matching rules,
confirmation deadlines and existing history are unchanged.

Failure states say where proof stopped: `FAILED`, `TIMED_OUT` and `STATE_MISMATCH`.

Prefer naming the tier over a bare "verified" — *dispatch proven*, *acknowledgement
proven*, *effect observed* — or show the canonical lifecycle state. "Verified" alone
invites the reader to assume the strongest tier.

### Capability and trigger snapshots

Each command record freezes, at acceptance, the context needed to explain the stages
it did not reach: the capability ceiling, whether acknowledgement was available,
whether *this command* carried an observation contract, the observing device, the
condition, the transport, both device display names, and what triggered the execution.

These are snapshots rather than lookups on purpose. Deriving them later from the
device's current profile would let a profile edit rewrite what an old command could
have proven. Every column is nullable and nothing is backfilled: an absent value means
*not recorded*, never `false`. See
[ADR-0014](../adr/0014-fixed-command-proof-scaffold.md).

### Choosing a completion tier in Logic

Omit `tier` to use the strongest evidence available for each target. Supply
`tier` in `devices.action` or `devices.actionAll` to require a specific level.

| Requested tier | Requirement before dispatch |
|---|---|
| `dispatch` | A valid command. Success only establishes handoff. |
| `acknowledged` | The target must support a correlated acknowledgement. A separate observation cannot replace it. |
| `observed` | A valid `condition` is required. The observing device defaults to the target. |

A malformed condition fails even when the tier is omitted. A missing required
condition or unsupported acknowledgement fails before a command ID is issued.
Check `success` and `error` on the returned result. An accepted command can still
time out after dispatch.

For a bulk request, a missing required condition or malformed condition stops
the whole call. Check the top-level `error` even if the result list is empty.
Acknowledgement support is checked per target. Some commands may already have
been sent when another target refuses. Inspect individual results before
considering another action.

**Upgrading existing Logic.** Earlier versions could fall back to a different
tier. Review scripts that request a tier explicitly. Configure acknowledgement
in `mqtt_command_profile.acknowledgement` or the owning connector, or supply a
condition for observation. Check `GET /api/devices/:id/completion-tiers` for
device capabilities. Omit the tier only where best-effort evidence is acceptable.
Historical command records keep their original requested and effective tiers.

The command framework lives in:

```text
src/automations/command-service.ts
src/automations/command-lifecycle.ts
src/automations/pending-command-tracker.ts
src/automations/command-history-store.ts
src/mqtt/command-envelope.ts
```

### Command identity and durable history

Every verified physical command accepted by `CommandService` is assigned a
stable `commandId` before dispatch, and its `ActionResult` carries it. This is
distinct from `correlationId`, which identifies a confirmation exchange and is
present only for tracked commands.

`CommandHistoryStore` persists one durable record per command plus an immutable
row for each lifecycle transition, so the full `REQUESTED → DISPATCHED →
ACKNOWLEDGED → OBSERVED` (or failure) timeline is queryable after the fact —
independent of automation execution history, since REST and system commands are
also verified commands. Query it through the command API (see
[API reference](api.md)). Handler-resolution and authorization refusals happen
before acceptance and therefore receive no `commandId` and no record.

Completion of the configured wait is recorded by the durable `terminal_at` column (a historical schema name), not by treating every success tier as lifecycle-final. `DISPATCHED` can satisfy a dispatch-only request and `ACKNOWLEDGED` can satisfy an acknowledgement request, while later evidence may still advance the lifecycle when that command remains under observation. Only `OBSERVED`, `FAILED`, `TIMED_OUT` and `STATE_MISMATCH` are lifecycle-final states.

### Restart semantics (no physical replay)

`PendingCommandTracker` keeps live confirmation waits in memory. At startup
Aeolus closes every unfinished record (`terminal_at IS NULL`) with
`lifecycleState: "FAILED"` and `failureKind: "interrupted"`. It preserves
the earlier transitions and appends one restart entry. Repeating startup
adds no further entries to a closed record.

The command inspector shows **Interrupted** with the last recorded stage
when available. The final physical outcome is unknown. For example, a pump
may have acknowledged a start command and a flow meter may have reported
flow, but the final history write could have failed. The saved acknowledgement
still stands. Aeolus never replays a physical command during recovery.
Check the device or an independent measurement before deciding to retry.

## Automation events

An automation can emit a domain event that other automations react to, without
being granted arbitrary MQTT publish authority:

```javascript
events.emit("tank.low", { level: 18, tankId: "header-tank" });
```

An Automation Event answers **"what happened?"** — an alarm, a transition, a command
outcome, an operator action. Every occurrence matters, so Aeolus does not coalesce them:
two `perimeter-breached` events are two breaches.

It is the wrong mechanism for **"what is true now?"**. A current snapshot sent as an event
gets occurrence semantics it does not have, cannot be safely coalesced, and puts internal
composition traffic on the broker under `aeolus/events/...`. Use `shared.set()` for that.
The distinction and the eleven publishers it was applied to are recorded in
[ADR-0016](../adr/0016-shared-state-and-automation-events.md).

Emit an event when all of these hold: it is an occurrence rather than a level; a consumer
needs to see every one; and discarding an intermediate value would lose a fact.

Aeolus publishes a versioned envelope to a reserved namespace it owns:

```text
aeolus/events/<sourceRuleId>/<eventName>
```

The `<sourceRuleId>` segment is generated from the executing automation and is
not caller-selectable, so an event can never escape the reserved namespace.
`events.emit()` is available to scoped automations even though raw
`mqtt.publish()` remains forbidden for them — it is not a verified command,
creates no command record, and only ever publishes inside `aeolus/events`.

Another automation can subscribe with an ordinary MQTT topic trigger such as
`aeolus/events/#`. For an object payload, `context.state` is that object.
Arrays, scalars and `null` arrive as `{ value: payload }`. For example, a
reading of `18` is in `context.state.value`. The broker path carries causal
metadata in `context.meta` and leaves `context.event` absent. Automation
events never create Device Registry entries. A bounded causal depth stops
an `A → B → A` cycle from publishing forever.

Provenance metadata (`context.meta`: `eventId`, `causationId`, `traceId`,
`source`, …) is **not verified**. Any broker client can publish an envelope on
`aeolus/events/` that claims any producer, and it triggers a topic rule exactly
as a real event does. Command evidence records the claimed source as received.
Aeolus never treats this metadata as an authorization credential: a receiving
automation's own authorization scope still governs every command it attempts.

### Declared events (`contracts/events.json`)

A project can declare the events it publishes in an optional
`contracts/events.json`. The file is data, never executed:

```json
{
  "formatVersion": 1,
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
  "subscribes": [{ "alias": "sourceTank", "event": "tank.low", "version": 1 }]
}
```

- **Names** are lowercase dot-separated segments (`[a-z][a-z0-9-]*`), at most 8
  segments and 64 characters, with no `/`. Each name is declared once, with an
  integer version from 1.
- **Schemas** use the same subset as Project API response schemas: `type`,
  `properties`, `required`, `additionalProperties`, `items`, item and length
  bounds, `minimum`, `maximum`, `enum` and `description`. No `pattern`, `$ref`,
  `format` or composition keywords; at most 8 KiB and depth 8 per schema.
- **File limits:** 32 KiB, at most 32 published events and 32 subscription
  aliases, and at most 32 levels of nested objects and arrays (a valid file
  needs at most 19). Nesting is checked before anything else walks the file,
  so a deeper file gets one positioned error. Unknown keys are refused, so a declaration cannot name a producer
  automation, package or device.
- **Saving** checks the file. Errors are reported on `contracts/events.json`
  at their line and column, and nothing is saved. The editor's
  [Events view](dashboard.md#automations) runs the same check while the file is
  written. The file is deployed content: changing it creates a new
  deployment generation, and restoring a generation restores its contracts.
- **TypeScript hints** in Logic use the last valid declarations. The editor
  suggests published names and payload shapes, including required fields,
  arrays and enum values. In strict mode only declared names are offered.
  With the events trigger, checking `context.event?.alias` narrows the name
  and version. Check the payload before use because the alias alone gives
  no schema. The host still enforces bounds, size and runtime validation.
- **Subscriptions** can be bound to a producer and approved by an admin in
  the receiving project's **Events** view. See
  [Connect two automations](../how-to/connect-automation-events.md) or use
  the [event subscription API](api.md#event-subscriptions-admin-only). An
  approval binds the producer's contract digest. A save or restore of either
  automation that no longer matches it ends it (`stale` or `unavailable`),
  journaled with the save; a description-only change does not. Approved
  subscriptions are delivered to `events` automations by the host
  ([Trusted delivery](#trusted-delivery-the-events-trigger)).

When Logic emits a declared name, the host checks it before anything is
published:

- the payload's JSON is at most **16 KiB in UTF-8 bytes** and matches the
  schema; what is published is that JSON, so `undefined` fields are dropped;
- only an execution of the automation's **active, running deployment
  generation** may emit it. An execution still running after a newer version was
  saved or restored, or after the automation was disabled, drained or deleted,
  is refused, and stays refused if the automation is enabled or resumed again
  before it finishes. The execution itself carries on; only the emit is refused.

**Strict mode.** A project that declares any published event may emit only
declared names. Set `"strict": false` to let undeclared names through with the
legacy behaviour, unvalidated. A project without `contracts/events.json` behaves
exactly as before.

`events.emit()` returns `{ published, eventId?, topic?, error?, reason?,
declared?, contract?, dispatched?, dropped? }`. `published: true` means only
that the local broker client accepted the message. `declared` and
`contract: { name, version }` are set for a declared event, and so are
`dispatched` (approved subscriptions scheduled for host delivery, not yet
processed) and `dropped` (approved subscriptions refused, for example because
the consumer is not running or its queue is full). Host delivery does not depend
on the broker: with the broker down, a declared event still dispatches
(`published: false, reason: "broker", dispatched: n`). `reason` says why nothing
was published:

| `reason` | Meaning |
|---|---|
| `undeclared` | Strict mode, and the name is not declared |
| `invalid-payload` | The payload does not match the declared schema |
| `payload-too-large` | The declared payload is over 16 KiB of UTF-8 |
| `superseded` | This execution started on an older deployment generation, or before the automation was registered again (re-enabled, resumed after a drain, or a restore that did not complete) |
| `disabled`, `paused`, `not-running` | The automation is disabled; draining, drained or being restored; or deleted or not running |
| `rate-limited` | More than 20 per second (burst 40) of this event from this automation, or 200 per second (burst 400) of declared events across the installation; nothing was published or dispatched |
| `not-serializable`, `too-large` | The payload is not JSON, or the envelope is over 64 KiB of UTF-8 |
| `invalid-name`, `depth`, `no-context`, `broker` | As for any event: a bad name, the causal depth limit (16), no execution context, or a broker failure |

Every event, declared or not, is also published to the broker, where topic
triggers, the simulator and external listeners receive it with **unverified**
metadata: a broker client can forge that copy.

### Trusted delivery (the `events` trigger)

An automation with the `events` trigger runs when Aeolus delivers a declared
event to one of its approved subscriptions. The host does this in-process,
straight from the producer's `events.emit()`: nothing received from the broker,
the REST publish route or an automation's `mqtt.publish()` ever reaches it, so a
forged envelope cannot wake it.

A delivery requires, at the moment of the emit: the producer's current
activation (as for any declared emit), an approval for exactly the contract it
emitted under, and a consumer that is running, uses the `events` trigger, and
declares the alias in the version it runs. It waits in the consumer's own queue
like any trigger, and is checked again when it starts: the same registered
version of the consumer, the same approval, and machine access not suspended. A
withdrawal, rebind, re-approval, save, disable or restore while it waits drops
it. One that has started runs to the end. Nothing is retried or replayed,
including after a restart, and nothing is delivered while machine access is
suspended.

The consumer gets the original, schema-checked value in `context.event.payload`.
The same normalisation as the broker path applies to `context.state`.
An object such as `{ level: 18 }` is available as `context.state.level`.
For a scalar `18`, both `context.event.payload` and `context.state.value` are `18`.

Aeolus supplies the delivery details in `context.event`, including `alias`,
`name`, `version`, `eventId`, `emittedAt`, `receivedAt`, `producer` (automation
ID and deployment generation when available), optional `causationId`, `traceId`,
`depth`, `cause` and `trusted: true`. The producer supplies the payload.
`cause.provenance` describes how the producer itself was triggered. A schedule,
Shared State change, manual fire, connector or another trusted delivery has
`host` provenance. A broker message has `mqtt` provenance. In that case the
producer is verified and its cause is unverified.

A chain of trusted deliveries has its own causal depth, kept by the host and
limited to 16; the depth in a legacy broker event can neither reset nor exhaust
it. On a consumer's command evidence, `deploymentGeneration` is the version
of the Logic that issued the command. `triggerDeploymentGeneration` is the
producer's version. A trusted delivery records `triggerProvenance: "host"`,
`triggerSubscriptionId` and `triggerCauseProvenance`. A direct MQTT trigger
records `triggerProvenance: "mqtt"`. Older records can omit these fields.
See
[Declared application events](../architecture/application-events.md#8-trusted-dispatch-and-consumer-admission-e2-design-for-review).

#### Capacity

Every delivery runs the consumer's Logic as an execution of its own, with its own
isolate and its own execution-history record, so one emit to *n* approved
subscriptions costs *n* executions. Those executions run back to back on the
backend's event loop, which serves nothing else until they finish. Trusted
delivery suits a handful of consumers per event, not high-rate fan-out to many.

Measured limits (declared emits per second meeting a p99 event-loop delay under
50 ms) are in
[E2-C4 as built](../architecture/application-events.md#e2-c4-as-built). They
are an x86-64 baseline. On a Raspberry Pi 5, 1 declared emit per second in
aggregate to 1, 2, 4 or 8 consumers kept the p99 event-loop delay under 50 ms;
that is the rate tested, not a limit, and higher Pi rates have not been
measured. They are installation-wide
totals across several producers: one producer's event is limited to 20 per
second (burst 40) by its own bucket, whatever the number of consumers. Beyond
the limits, Aeolus degrades safely:

- deliveries that do not fit the consumer's queue are dropped and counted as `queue_full`;
- nothing is retried or replayed, and nothing runs without an approval;
- the dashboard and other automations slow down while the load lasts, and recover when it stops.

**Sizes.** Every envelope is limited to 64 KiB measured in UTF-8 bytes. The
backend drops a larger message on `aeolus/events/` before decoding it, counts
it, and logs a warning at most once a minute.

Design and status: [Declared application events](../architecture/application-events.md)
and [ADR-0029](../adr/0029-declared-application-events.md).

Source: `src/automations/automation-event-service.ts`, `src/automations/event-contracts.ts`.

## Execution history

`ExecutionLog` records recent runs with:

- automation identity;
- trigger context;
- duration;
- success or failure;
- failure reason;
- command completion/lifecycle state where relevant.

Runs are written to SQLite (`execution_history`) and the most recent 200 are also held in memory for the dashboard. Execution history is kept for 7 days by default; completed command evidence is retained indefinitely without automatic pruning. See [history retention](data-and-storage.md#history-retention). Only the live pending-command registry is process memory.

When a history write fails, the engine logs the rule and execution IDs. The completion event and the manual fire API response include `historyRecorded: false`. The `success` field still describes the execution. The engine keeps the prior history intact and never replays an action to repair a missing entry. Check the device and its command evidence before retrying.

Shutdown stops new automation runs and cancels queued runs before they start. An action already in progress can still affect its device. Shutdown does not guarantee that the action finishes before the process exits.

## Main source files

```text
src/automations/automation-engine.ts
src/automations/sandbox.ts
src/automations/transpiler.ts
src/automations/automation-state-store.ts
src/automations/command-service.ts
src/automations/command-result-collector.ts
src/automations/command-lifecycle.ts
src/automations/pending-command-tracker.ts
src/automations/automation-project.ts
frontend/src/components/AutomationProjectEditor.tsx
frontend/src/components/AutomationAuthoringFields.tsx
frontend/src/components/automation-authoring.ts
frontend/src/sandbox/
```

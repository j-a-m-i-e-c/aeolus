# Custom UI SDK

An operator edits the transfer target, then presses **Start transfer**. Changing
the number should leave the pump alone. Use `save` for the setting and `fire`
for the request. Let Logic decide whether the transfer can start.

The React component receives `aeolus` as its `CustomComponentProps` argument.

| Task | Component call | Return value |
|---|---|---|
| Read this project's private state | `aeolus.read(key)` | Current local value or `undefined` |
| Request a change without starting Logic | `aeolus.save(key, value)` | `void` |
| Request a run with a named event | `aeolus.fire(eventName, payload?)` | `void` |
| Save a setting and request a run in one call | `aeolus.saveAndFire(key, value)` | `void` |
| Send a direct operator command | `aeolus.control(deviceId, actionType, params?)` | `Promise<UiCommandResult>` |
| Request an MQTT publish | `aeolus.publish(topic, payload)` | `void` |

These are the methods available to the **component**. Awaiting a `void` method
cannot tell you whether the server accepted the request or whether Logic ran.
The frame updates its local copy of a setting optimistically on `save` and
`saveAndFire`. An immediate `read` of the same key can show the requested
value before it reaches SQLite.

## Show the result of a run

Have Logic write the outcome to a separate key. For example, a tank monitor
can publish a summary to its own UI after checking its readings.

```ts
state.set("waterSummary", {
  tankLevel: 72,
  pumpRunning: true,
  healthy: true,
});
```

The paired UI reads the latest summary. Handle an absent value on first use.

```tsx
const water = aeolus.read("waterSummary") as {
  tankLevel: number;
  pumpRunning: boolean;
  healthy: boolean;
} | undefined;
return <span>{water ? String(water.tankLevel) + "%" : "Awaiting reading"}</span>;
```

The host pushes state changes to the UI. When more than one request can be
outstanding, include an identifier in the request and the corresponding result
so that the previous run's result cannot be mistaken for the current one.
Use [Shared State](data-and-storage.md#shared-automation-state) only for values
another automation needs.

## Save a preference

```tsx
aeolus.save("transferTargetLitres", 750);
```

After the server saves the setting, Logic can read it on a future trigger with
`state.get("transferTargetLitres")`. Saving alone does not start a run.

## Request an action

For a one-off request, pass the operator's choice with the event. Sending the
value explicitly avoids a race with a separate save request.

```tsx
<button onClick={() => aeolus.fire("start-transfer", { litres: 750 })}>
  Request 750 L
</button>
```

The paired Logic gets a topic of `ui/<ruleId>/start-transfer` and a
`context.state.litres` value of `750`. The payload belongs to this run.
Validate it in Logic, check the site conditions, then decide whether to act.
A named UI event works independently of the project's automatic trigger.
The [README walkthrough](../../README.md#automation-projects) shows the
round trip without issuing a device command.

The hosting pane assigns each named `fire` request a local number while it
waits for a reply. A successful run clears its notice. A refusal, a failed
run or a missing reply shows a warning. After 30 seconds without a reply the
outcome is unknown. This warning neither cancels nor repeats the request.
Check the device and command evidence before trying again.

The pane shows up to three recent notices and warns if it hides an older one.
Notices belong to that display session. Use execution history for later review.

## Save and request a run together

```tsx
<button onClick={() => aeolus.saveAndFire("operatingMode", "automatic")}>
  Request automatic mode
</button>
```

This sends one request. The server checks the enabled automation, permission
and input, then performs two steps in order.

1. Persist `operatingMode = "automatic"`.
2. Request a run on `ui/<ruleId>/state-set` with
   `{ key: "operatingMode", value: "automatic" }` in `context.state`.

The setting can survive a refused, superseded or failed run. Use
`context.state` for the change that requested this run, even if a newer edit
has arrived. A later run can read the latest setting with `state.get`.
Show the requested and applied modes separately. If the applied mode has
not changed, check the execution history and actual device state before retrying.

## Direct controls

Use `control` for a direct operator action. Await its result and check
`success` and `lifecycleState` against the confirmation you need. A successful
dispatch establishes that the command was sent. To show a measured effect,
look for the corresponding observation. If `commandHistoryRecorded === false`,
a transition could not be saved even though the command may have taken effect.
See [command evidence](automations.md#command-evidence).

A permission refusal can return `success: false` and an error without a
command ID or lifecycle state. A connection failure or unreadable reply can
also return `success: false`. In that case the device may still have acted.
Check the evidence before sending another command.

When a command depends on project policy, use `fire` and make the decision in
Logic. Disabling Logic stops new runs, but a mounted UI can still offer direct
controls under the user's permissions. A view-only frame cannot send mutations.
A raw MQTT publish gives the component no command receipt.

## Related reference

- [Automation runtime](automations.md) covers the sandbox and device actions.
- [API and WebSocket](api.md) describes the server requests and live updates.
- [Data and storage](data-and-storage.md) covers private state, shared values and history.
- [Why Aeolus?](../WHY_AEOLUS.md) explains why Logic and UI belong together.

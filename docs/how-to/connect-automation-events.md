# Connect two automations with a declared event

This example shows a tank reading on a second pane without touching a device.
Use an admin account outside the public demo. Create two script automations
on the same installation, each with a dashboard pane. Use the **Events** view
to create or open `contracts/events.json` in each project.

## 1. Publish a reading

Name the first automation **Tank**. Choose the trigger with no automatic
source so that only the button in this example starts a run.

`contracts/events.json`

```json
{
  "formatVersion": 1,
  "publishes": [{
    "name": "tank.low",
    "version": 1,
    "schema": { "type": "number", "minimum": 0, "maximum": 100 }
  }]
}
```

`logic/index.ts`

```ts
export default function run() {
  const result = events.emit("tank.low", 18);
  state.set("sent", result.dispatched ?? 0);
}
```

`ui/index.tsx`

```tsx
export default function Panel(aeolus: CustomComponentProps) {
  return <button onClick={() => aeolus.fire("sample")}>
    Send 18% (last scheduled deliveries: {String(aeolus.read("sent") ?? 0)})
  </button>;
}
```

Save and enable Tank. Press the button. With no approved listeners the count
stays at zero. This count measures scheduling. Check the receiving pane to
confirm that its code actually ran.

## 2. Receive the reading

Name the second automation **Gauge** and choose the events trigger.

`contracts/events.json`

```json
{
  "formatVersion": 1,
  "subscribes": [{ "alias": "tank", "event": "tank.low", "version": 1 }]
}
```

`logic/index.ts`

```ts
export default function run(context: EventContext) {
  const event = context.event;
  if (event?.alias !== "tank" || typeof event.payload !== "number") return;
  state.set("level", event.payload);
  state.set("count", Number(state.get("count") ?? 0) + 1);
}
```

`ui/index.tsx`

```tsx
export default function Panel(aeolus: CustomComponentProps) {
  const level = aeolus.read("level");
  return <div>{level == null ? "Waiting" : String(level) + "%"}
    {" · readings "}{String(aeolus.read("count") ?? 0)}</div>;
}
```

Save and enable Gauge. Its alias is still unbound.

## 3. Connect and verify

1. In Gauge, open **Events → Bindings (admin)**. Bind `tank` to Tank.
2. Review the producer, event name, version, number schema, bounds and full
   digest. Approve only if they match the contract you intend to accept.
   If the digest changes, review the replacement before approving.
3. Press the Tank button. Gauge should show **18% · readings 1**. The earlier
   reading is never replayed.
4. Withdraw approval and press again. The displayed reading stays at 18% and
   the count stays at one. To resume, bind again and review the contract.

The host delivers approved events locally. Publishing the same data on MQTT
cannot start Gauge. A schema change makes the approval stale even if the
version stays the same. Installing the projects elsewhere requires fresh
bindings and approvals. See [trusted delivery](../reference/automations.md#trusted-delivery-the-events-trigger)
and [capacity](../reference/automations.md#capacity) before increasing the rate.

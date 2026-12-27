# Connector Developer Guide

A connector translates a device protocol or service into Aeolus readings and, where supported, commands. One **type** can have several **instances**. Each instance owns the devices it discovers. Enabling a connector and [giving a user access to its devices](#show-devices-on-a-dashboard) are separate steps.

## Choose a distribution path

| Goal | Start here |
|---|---|
| Build a polling connector for your own installation | Try the [standalone simulated meter and plug](../../examples/polling-connector/README.md). Build a [private image](../../scripts/connector-sdk/README.md) and [check the meter](#try-the-private-example). No core edits or upstream PR are required. |
| Bundle a connector with Aeolus, add pairing or implement richer commands | Use the native module below. See [Hue](hue/) for guided pairing, [Kasa](kasa/) for discovery and [Aeolus Remote](aeolus-remote/) for a read-only sensor. |

Both paths run trusted code in the backend and include that code in the offline secrets CLI. Review the source and keep the matching registry in both tools throughout upgrades. A connector has different privileges from a sandboxed Automation Project.

## Quick start for a bundled connector

1. From the repository root, copy the template with `cp -r src/connectors/_template src/connectors/my-connector`.
2. Keep the export names in `index.ts`. Choose a unique type ID and configuration fields. Implement `connector.ts` and test it with a simulated transport. The unchanged template reports no devices.
3. Import the module in [bundled.ts](bundled.ts) with `import * as myConnector from "./my-connector/index.js"` and append `myConnector` to `BUNDLED_CONNECTOR_MODULES` alongside the existing modules.
4. Rebuild the backend and CLI together. Check that `GET /api/connectors/available` includes your type before creating an instance.

`ConnectorRegistry.discoverFromDirectory()` is for development and tests. Production registration is explicit.

## Directory Structure

```
src/connectors/
├── README.md                    ← You are here
├── _template/                   ← Copy this to start a new connector
│   ├── index.ts                 ← Module exports (metadata, configSchema, createConnector)
│   └── connector.ts             ← Connector class implementation
├── connector.interface.ts       ← Core TypeScript interfaces
├── connector-registry.ts        ← Module validation, registration and development discovery
├── connector-manager.ts         ← Lifecycle management
├── connector-store.ts           ← SQLite persistence
├── aeolus-remote/               ← Read a granted Project API route as a sensor
├── hue/                         ← Philips Hue (reference implementation with setup flow)
│   ├── index.ts
│   └── hue-connector.ts
└── kasa/                        ← TP-Link Kasa (reference implementation without setup flow)
    ├── index.ts
    └── kasa-connector.ts
```

Development discovery skips `_template`, directories beginning with `connector` and non-directories.

---

## Required Exports

Each native module (`src/connectors/<name>/index.ts`) needs the first three exports below. Optional exports extend the [module contract](connector.interface.ts). The examples use a hypothetical Zigbee connector.

### 1. `metadata: ConnectorMetadata`

Static descriptor used by the registry and dashboard.

```typescript
export const metadata: ConnectorMetadata = {
  id: "zigbee",                        // Unique ID — used as DB key and device.integration
  displayName: "Zigbee",               // Shown in dashboard UI
  icon: "radio",                       // lucide-react icon name
  description: "Zigbee devices via local coordinator",
  supportedDeviceTypes: ["light", "sensor", "switch"],
  requiresSetup: false,                // collect the required port before enable
};
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | `string` | Unique identifier. Used as `connector_type` in the database and `integration` field on discovered devices. Must be URL-safe. |
| `displayName` | `string` | Human-readable name for the dashboard card. |
| `icon` | `string` | A valid [lucide-react](https://lucide.dev/icons/) icon name. |
| `description` | `string` | Short description shown beneath the display name. |
| `supportedDeviceTypes` | `DeviceType[]` | Device types are open strings. Standard panes recognise specific combinations of type and integration. |
| `requiresSetup` | `boolean` | When `true`, the connector must implement `getSetupSteps()` and `executeSetupStep()`. |

### 2. `configSchema: ConnectorConfigSchema`

With `requiresSetup: false`, **Connectors → Enable** opens a form. Require `coordinatorPort` here because the connector needs it before the first connection attempt. For a wizard that collects details later, use the [pairing flow](#setup-flow-pattern).

```typescript
export const configSchema: ConnectorConfigSchema = [
  {
    id: "coordinatorPort",
    label: "Coordinator Port",
    type: "text",
    required: true,
    placeholder: "/dev/ttyUSB0",
    helpText: "Serial port of the Zigbee coordinator",
  },
  {
    id: "channel",
    label: "Channel",
    type: "number",
    required: false,
    default: 11,
    helpText: "Zigbee channel (11-26)",
  },
];
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | `string` | Config key — becomes a key in the `config` object passed to `createConnector()`. |
| `label` | `string` | Form label shown to the user. |
| `type` | `"text" \| "number" \| "password" \| "boolean" \| "select"` | Declare every secret as `"password"` for storage encryption and masking in list and status responses. |
| `required` | `boolean` | If `true`, the REST API rejects enable requests missing this field (400). |
| `default` | `string \| number \| boolean` | Initial value in the dashboard form. Supply your own fallback for omitted optional fields in API requests. |
| `placeholder` | `string` | Placeholder text inside the input. |
| `helpText` | `string` | Guidance shown below the input. |
| `options` | `Array<{ label, value }>` | Choices for `"select"` type fields. |

### 3. `createConnector(config): Connector`

Factory function that returns a new connector instance.

```typescript
export function createConnector(config: Record<string, unknown>): Connector {
  return new ZigbeeConnector({ channel: 11, ...config });
}
```

The manager passes the values it receives. It checks required fields but does not fill in defaults or infer types from the form. Use the same fallback when applying edits. Add a pure `validateConfig` export for constraints on both enable and update.

```typescript
export function validateConfig(config: Record<string, unknown>): string[] {
  const problems: string[] = [];
  const port = config.coordinatorPort;
  if (typeof port !== "string" || !port.trim()) problems.push("Enter a coordinator port");
  const channel = config.channel === undefined ? 11 : config.channel;
  if (typeof channel !== "number" || !Number.isInteger(channel) || channel < 11 || channel > 26) {
    problems.push("Choose a channel from 11 to 26");
  }
  return problems;
}
```

### 4. `snippets: SnippetDescriptor[]` (optional but recommended)

The snippet picker groups examples by the connector’s display name. Snippets are available after registration, even with no enabled instance. Remind users to select the correct device ID.

Provide snippets that match the features your connector supports.

- **Logic snippets** (`mode: "logic"` or omitted) — shown in the Logic tab. Use sandbox globals (`devices`, `mqtt`, `log`, `state`, etc.) to control devices and react to events.
- **UI snippets** (`mode: "ui"`) — shown in the UI tab. Use the Automation UI props object (conventionally named `aeolus`) to render connector-specific controls and call `aeolus.control`, `aeolus.fire`, `aeolus.read`, and related UI APIs.

```typescript
export const snippets: SnippetDescriptor[] = [
  // Logic snippet (mode defaults to "logic" when omitted)
  {
    id: "toggle-device",
    name: "Toggle Zigbee Device",
    description: "Toggle a Zigbee device on or off",
    code: `const result = await devices.action("zigbee-device-1", "toggle");\nif (!result.success) throw new Error(result.error ?? "Toggle failed");\nlog.info("Toggle command succeeded");`,
  },
  {
    id: "check-battery",
    name: "Condition: Low Battery",
    description: "Check if a Zigbee sensor has low battery",
    code: `const sensor = devices.get("zigbee-sensor-1");\nif (Number(sensor?.state?.battery ?? 100) >= 20) return;\nlog.warn("Low Zigbee sensor battery");`,
  },
  // UI snippet — shown in the UI tab
  {
    id: "ui-device-card",
    name: "Device Status Card",
    description: "Card showing Zigbee device state",
    mode: "ui",
    code: `const zigbeeDevices = aeolus.devices.filter(d => d.integration === "zigbee");\n// In JSX:\n// {zigbeeDevices.map(d => (\n//   <div key={d.id}>{d.name}: {d.state.on ? "On" : "Off"}</div>\n// ))}`,
  },
];
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | `string` | Unique snippet identifier scoped to your connector (e.g. `"toggle-device"`). |
| `name` | `string` | Short display name shown in the snippet picker. |
| `description` | `string` | One-line description of what the snippet does. |
| `code` | `string` | TypeScript inserted at the cursor. Logic snippets should fit inside the existing `run(context)` function. |
| `mode` | `"logic" \| "ui"` | Which editor tab this snippet appears in. Defaults to `"logic"` if omitted. |

### 5. `actionHandlers: Record<string, ConnectorActionContribution>` (optional)

Most Automation Logic should control connector devices through the normal `devices.action()` API. Add a contributed handler only when the connector genuinely needs a connector-specific command type that is not represented by its normal device action catalog. Contributed handlers are an advanced extension point registered with the `CommandService`.

Every contribution must classify its effect on hardware so command history records the right operations. Use `physical: true` for hardware commands and `physical: false` for queries, logging or reporting.

```typescript
import type { ConnectorActionContribution } from "../connector.interface.js";

export const actionHandlers: Record<string, ConnectorActionContribution> = {
  zigbee_group_action: {
    physical: true,
    handler: async (action, ruleId, deps) => {
      deps.logger.info({ ruleId, group: action.params.group }, "Executing Zigbee group action");
      return deps.connectorManager.executeAction(action.target, {
        type: "group",
        deviceId: action.target,
        params: action.params,
      });
    },
  },
};
```

Prefix handler names with your connector ID to avoid collisions (for example `zigbee_group_action`, not `group_action`).

### 6. `conditions: Record<string, ConditionFactory>` (legacy compatibility only)

Custom condition factories extend the retained form-rule runtime for historical records. New Automation Projects express guards directly in Logic and do not need connector condition factories. When present, these factories are registered with the `ConditionRegistry` while at least one instance of the type is enabled.

```typescript
import type { ConditionFactory } from "../../automations/condition-registry.js";

export const conditions: Record<string, ConditionFactory> = {
  zigbee_battery_below: (conditionValue: string) => {
    const threshold = Number(conditionValue);
    return (ctx) => Number(ctx.state.battery) < threshold;
  },
};
```

Each factory receives the `conditionValue` string from the rule config and returns a predicate function `(ctx: EventContext) => boolean`.

---

## Connector Lifecycle

The manager validates new instances before calling the factory. On startup it recreates enabled instances from their stored configuration. Keep your factory compatible with existing settings.

A successful enable request confirms registration. Check the instance’s health and device count separately. During enable or restore the manager can still call discovery after a failed connection attempt. Preserve a useful disconnected status, keep error messages free of credentials and handle discovery safely when no client is connected.

### Method Reference

| Method | When Called | What To Do |
|--------|-----------|------------|
| `connect()` | On enable, restore or manual Retry | Initialise the client, authenticate and verify reachability. Record the failure in health and throw on error. |
| `disconnect()` | On disable or shutdown | Close connections, stop listeners. |
| `discoverDevices(signal?)` | After connect, then every poll cycle | Query external system, return `Device[]` with `integration` matching your `metadata.id`. Never called twice at once for one instance. Pass `signal` to network calls: it is aborted when the instance is disabled. |
| `getPollIntervalMs()` (optional) | After every poll and config change | Delay before the next poll, clamped to 5 seconds through 1 hour. Defaults to 60 seconds. |
| `execute(action)` | When user triggers a device action | Route to the owning device. Throw for an unsupported action, an unknown device or a failed command. Dispatch alone cannot confirm a physical result. |
| `getHealthStatus()` | On API status requests | Return `{ status, lastSeen, errorMessage?, warnings? }`. `warnings` are standing configuration warnings shown on the card. Return a copy, not a reference. |
| `onConfigUpdate(config)` | On `PATCH /api/connectors/:id` | Apply resolved settings synchronously, without commands or network requests. Reject invalid settings earlier in `validateConfig`. |
| `dispose()` | After disconnect during disable, shutdown or a pause | Clear caches, timers, event listeners, allocated memory. |
| `getSetupSteps()` | Dashboard renders wizard | Return `SetupStepDescriptor[]` defining the flow. Only needed when `requiresSetup: true`. |
| `executeSetupStep(stepId, params)` | User advances wizard | Run step logic, return `SetupStepResult`. Set `complete: true` on the final step. |

### Retry and disable

Concurrent Retry requests for one instance share an attempt. When Disable starts, superseded Retry requests return HTTP 409. New device actions for that owner fail with a transport error (HTTP 503) while it is closing. The manager never redirects them to a sibling. An action already sent can still take effect. Its outcome is preserved, but a late completion cannot recreate or modify devices after the owner starts closing.

Give `connect()` a bounded duration in the connector. It has no cancellation signal. Disable stops polling immediately and waits for an outstanding connection attempt before disconnecting and disposing that instance. If the attempt never settles, Disable remains pending and the stored record can still be enabled on restart. Other instances close independently. Shutdown retains its existing five-second process deadline.

### Configuration and secrets

- The manager calls `createConnector(config, { instanceId })` with the stable instance ID. Use it to distinguish devices across instances.
- The module’s optional `validateConfig(config)` runs after required-field checks on enable and update. Each problem should explain a correction without revealing a secret. Any problem returns HTTP 400.
- Non-empty `password` fields in the list and status responses appear as `********`. When an edit posts `********` back for a `password` field that has a stored secret, the stored secret is kept. The mask is refused for a new instance and when no secret is stored, so it can never be saved in place of a credential. Post a new value to replace a secret, or `""` to clear an optional one.
- Set `metadata.multiInstance: true` when the dashboard should allow several instances (one per remote installation, for example).
- The [connector store](connector-store.ts) encrypts fields declared as `password` before writing to SQLite. Ordinary fields remain readable. Keep credentials out of device state, logs, health, errors and setup messages.

### Recover from a rejected edit

| Result | What happened | What to do |
|---|---|---|
| HTTP 400 | Required fields, a password mask or `validateConfig` failed before the live update. | Correct the fields and save again. |
| “The previous settings are still in use.” | Saving failed before `onConfigUpdate` ran. | Check storage and try saving again after the problem is resolved. |
| “Connector paused.” | The hook threw, returned a promise or the transaction failed after the hook began. Aeolus rolls back the edit, stops polling and closes this instance. | Select **Disable**, check the settings and enable a new instance. In an unsaved wizard, **Cancel** requests disable. A new instance has a new ID. Check any device IDs and bindings that depend on it. |

Disable keeps the saved configuration, including encrypted fields. Keep the type and password-field definitions available to the backend and offline CLI. See [retiring a private connector](../../scripts/connector-sdk/README.md#compatibility-upgrades-and-removal).

---

## Setup Flow Pattern

A wizard needs a valid **empty** initial configuration. With `requiresSetup: true` the dashboard starts by posting `{"connector_type":"hue","config":{}}` for [Hue](hue/index.ts), then fetches the steps. Both `bridgeIp` and `apiKey` are optional at this point. A required field or validator that rejects `{}` would prevent the wizard from opening.

For a connector using this pattern, follow the [Hue implementation](hue/hue-connector.ts).

1. Keep the unpaired instance disconnected until it has the details needed for a connection. In particular, do not issue device commands while unpaired.
2. Return the steps from `getSetupSteps()`. Implement `executeSetupStep(stepId, params)` to validate each step. The dashboard treats `press-button` as a special polling step.
3. Return the fields to save in `data`. The final result needs `success: true` and `complete: true`. Step responses reach the administrator’s browser directly. Include only necessary data.
4. The dashboard merges the step results, saves them with `PATCH`, requests a connection retry and checks health. For a lost save response, use **Retry save** unless the connector is paused. After a confirmed save, use **Retry connection** to avoid pairing again.

---

## Device Mapping

Return a `Device` for each discovered device. This example uses a stable native identifier and a brightness percentage.

```typescript
import type { Device } from "../../core/types.js";

const light: Device = {
  id: "zigbee-00158d0000aabbcc",         // Native address with type prefix
  name: "Living Room Light",              // Human-readable display name
  type: "light",                          // Connector-defined descriptive string
  capabilities: ["on/off", "brightness"], // What the device can do
  state: { on: true, brightness: 80 },    // Current state as key-value pairs
  integration: "zigbee",                  // Must match metadata.id
  lastSeen: Date.now(),                   // Unix timestamp in ms for a new reading
};
```

Set `integration` to `metadata.id`. The manager records the owning `connectorInstanceId` when it publishes the device. Commands go to that owner. Give each device a stable ID that is unique across all instances. Use an immutable hardware identifier or include the instance UUID with the native key. See [device ownership](../../docs/reference/connectors.md#device-ownership).

---

## REST API Endpoints

Signed-in dashboard users can list types and instances and inspect status. Management operations and wizard steps require an admin. See [all connector routes](../../docs/reference/api.md#connectors), including Hue light search.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/connectors/available` | List all discovered connector types |
| `GET` | `/api/connectors` | List enabled instances with health and device count |
| `POST` | `/api/connectors` | Enable a connector (`{ connector_type, config }`) |
| `PATCH` | `/api/connectors/:id` | Update a running connector with `{ config }` |
| `DELETE` | `/api/connectors/:id` | Disable a connector, retaining the stored settings |
| `GET` | `/api/connectors/:id/status` | Get detailed health status |
| `GET` | `/api/connectors/:id/setup-steps` | Fetch wizard steps |
| `POST` | `/api/connectors/:id/setup/:stepId` | Execute a setup wizard step |
| `POST` | `/api/connectors/:id/retry` | Retry connection for disconnected connectors |

---

### Try the private example

On a disposable installation built with the [private example](../../scripts/connector-sdk/README.md), sign in as an admin and open **Connectors → Example → Enable**. Set **Plug name** to **Bench plug** and **Token** to `simulated`. The example has no transport. Expect two read-only devices, **Meter** and **Bench plug**.

Alternatively, run the equivalent request **once** from Node 24. Set `AEOLUS_API` to the test server’s origin and `AEOLUS_ADMIN_TOKEN` to a short-lived dashboard admin access token in your environment. A Project API client key cannot administer connectors.

```bash
node --input-type=module <<'JS'
const { AEOLUS_API, AEOLUS_ADMIN_TOKEN } = process.env;
if (!AEOLUS_API || !AEOLUS_ADMIN_TOKEN) throw new Error("Set the test origin and admin token");
const url = new URL("/api/connectors", AEOLUS_API);
const headers = { Authorization: "Bearer " + AEOLUS_ADMIN_TOKEN, "Content-Type": "application/json" };
const request = async (url, options = {}) => {
  const response = await fetch(url, { headers, redirect: "error", ...options });
  if (!response.ok) throw new Error("Connector request failed with HTTP " + response.status);
  return response.json();
};
const { id } = await request(url, {
  method: "POST",
  body: JSON.stringify({
    connector_type: "example",
    config: { name: "Bench plug", token: "simulated" },
  }),
});
const instance = await request(url.href + "/" + id + "/status");
console.log(id, instance.connectorType, instance.health.status, instance.deviceCount);
JS
```

Expect an instance ID followed by `example connected 2`. The creation field is `connector_type`. The returned status uses `connectorType`. If the result is unclear, refresh **Connectors** before repeating the request. A second POST creates a second instance. See [how to display the meter](#show-devices-on-a-dashboard).

## Testing

### Unit Tests

Place tests next to the connector, for example `src/connectors/my-connector/connector.test.ts`. Exercise enable, restore and disable against a simulated transport.

- Valid and rejected edits, including a deliberate apply failure that pauses only the affected instance
- Saved password encryption, masked edits and retained settings after disable
- Metadata shape matches `ConnectorMetadata` interface
- Config schema has correct required/optional fields
- `createConnector()` returns a valid `Connector` instance
- `discoverDevices()` maps external devices to correct Aeolus `Device` format
- `execute()` routes actions to the correct device
- `getHealthStatus()` returns correct status based on connectivity
- Error handling: unreachable devices, invalid actions, malformed responses

### Running Tests

```bash
# Run all connector tests
NODE_OPTIONS=--no-node-snapshot npm test -- src/connectors/

# Run tests for a specific connector
NODE_OPTIONS=--no-node-snapshot npm test -- src/connectors/my-connector/

# Check the API and sensor access with a limited account
NODE_OPTIONS=--no-node-snapshot npm test -- src/api/routes/connector.routes.test.ts \
  src/__integration__/read-surface-authorization.integration.test.ts
```

The project uses [Vitest](https://vitest.dev/) as the test runner and [fast-check](https://fast-check.dev/) with `@fast-check/vitest` for property-based tests.

---

## Show devices on a dashboard

Use an admin account to add a pane to a custom tab through **Browse Panes**. The [device filter](../auth/device-filter.ts) determines which devices become visible to a reader.

| Pane | Devices the pane exposes |
|---|---|
| **Monitoring → Sensor Panel** | All devices with `type: "sensor"`, including the private example’s meter and Aeolus Remote readings |
| **Controls → Hue Lights** | `integration: "hue"` and `type: "light"` |
| **Controls → Kasa Devices** | `integration: "kasa"` |

A standard Sensor Panel grants access to the full state of all sensors, including future additions. Check [Sensor Panel access](../../docs/security/permissions.md#sensor-panel-access) before sharing a tab. The private example’s plug has no matching standard device pane.

Test with a non-admin account whose only access is **read** on your test tab. Confirm **Meter** is visible in the panel and its ID appears in `GET /api/state`. Remove the panel and reconnect. With no other matching pane, the sensor should disappear from that reader’s inventory.

For a new dedicated control, follow the [pane registration guide](../../docs/reference/dashboard.md#pane-registration) and review server-side device visibility and command permissions separately. A new renderer alone grants no device access. Show pending commands and failures accurately, and use fresh device readings for observed state.

---

## Checklist

**Bundled backend**

- [ ] The connector module is in `BUNDLED_CONNECTOR_MODULES` (`src/connectors/bundled.ts`)
- [ ] `index.ts` exports `metadata`, `configSchema`, and `createConnector`
- [ ] Optional snippets use the current Logic and UI contracts
- [ ] If needed, `index.ts` exports `actionHandlers` only for advanced connector-specific `CommandService` action types, with an explicit `physical` classification
- [ ] Any custom conditions for legacy rules use the `conditions` export
- [ ] `metadata.id` is unique and URL-safe
- [ ] `metadata.id` matches the `integration` field on all discovered devices
- [ ] Configuration validation covers direct API requests and the dashboard enable flow
- [ ] `connect()` throws a descriptive error on failure
- [ ] `discoverDevices()` returns stable device IDs across restarts
- [ ] `execute()` handles all action types your devices support
- [ ] `getHealthStatus()` accurately reflects connectivity
- [ ] `dispose()` cleans up all resources (no leaked timers or listeners)
- [ ] Unit tests cover core functionality and error paths

**Dashboard**

- [ ] The intended audience can see the right devices and no unintended ones
- [ ] A new pane, if needed, has metadata, a renderer, permission checks and tests
- [ ] The UI distinguishes requests from observed device state

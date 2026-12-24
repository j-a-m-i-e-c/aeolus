# Connector Developer Guide

Build connectors to integrate external device ecosystems into Aeolus. A connector bridges a third-party protocol such as Hue, Kasa, Zigbee or Z-Wave into the Aeolus device model. Connector devices appear in the Device Grid and can be targeted by automations. A bundled connector must be added to `BUNDLED_CONNECTOR_MODULES` in `src/connectors/bundled.ts` (registered by `src/index.ts`); the connector contract itself does not require changes to the registry or manager. For connector-specific controls such as colour pickers or energy statistics, you can optionally add a frontend pane component.

## Choose a distribution path

For a private polling connector, start with the [standalone SDK example](../../examples/polling-connector/README.md) and [custom image guide](../../scripts/connector-sdk/README.md). You can build your own image without editing core source or submitting an upstream PR. The code runs with backend and offline CLI privileges.

## Quick start for a bundled connector

```bash
# 1. Copy the template
cp -r src/connectors/_template src/connectors/my-connector

# 2. Edit the metadata and config schema in index.ts
# 3. Implement the Connector interface in connector.ts
# 4. Add the module to BUNDLED_CONNECTOR_MODULES in src/connectors/bundled.ts
# 5. Restart Aeolus
```

Bundled production connectors are registered explicitly in the backend composition root. `ConnectorRegistry.discoverFromDirectory()` remains useful for development and tests, but adding a folder alone does not place it in the production bundle.

---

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
├── hue/                         ← Philips Hue (reference implementation with setup flow)
│   ├── index.ts
│   └── hue-connector.ts
└── kasa/                        ← TP-Link Kasa (reference implementation without setup flow)
    ├── index.ts
    └── kasa-connector.ts
```

Each connector lives in its own subdirectory. Directory discovery skips `_template`, files starting with `connector`, and `README.md`; production registration is explicit.

---

## Required Exports

Every connector module (`src/connectors/<name>/index.ts`) must export exactly three members:

### 1. `metadata: ConnectorMetadata`

Static descriptor used by the registry and dashboard.

```typescript
export const metadata: ConnectorMetadata = {
  id: "zigbee",                        // Unique ID — used as DB key and device.integration
  displayName: "Zigbee",               // Shown in dashboard UI
  icon: "radio",                       // lucide-react icon name
  description: "Zigbee devices via local coordinator",
  supportedDeviceTypes: ["light", "sensor", "switch"],
  requiresSetup: true,                 // true → dashboard shows setup wizard
};
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | `string` | Unique identifier. Used as `connector_type` in the database and `integration` field on discovered devices. Must be URL-safe. |
| `displayName` | `string` | Human-readable name for the dashboard card. |
| `icon` | `string` | A valid [lucide-react](https://lucide.dev/icons/) icon name. |
| `description` | `string` | Short description shown beneath the display name. |
| `supportedDeviceTypes` | `DeviceType[]` | Device categories this connector produces: `"light"`, `"sensor"`, `"switch"`, `"climate"`, `"plug"`. |
| `requiresSetup` | `boolean` | When `true`, the connector must implement `getSetupSteps()` and `executeSetupStep()`. |

### 2. `configSchema: ConnectorConfigSchema`

Defines the configuration form rendered in the dashboard.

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
| `type` | `"text" \| "number" \| "password" \| "boolean" \| "select"` | Input type. `"password"` fields are redacted in API responses and encrypted at rest; declare every secret as one. |
| `required` | `boolean` | If `true`, the REST API rejects enable requests missing this field (400). |
| `default` | `string \| number \| boolean` | Applied when the user doesn't provide a value. |
| `placeholder` | `string` | Placeholder text inside the input. |
| `helpText` | `string` | Guidance shown below the input. |
| `options` | `Array<{ label, value }>` | Choices for `"select"` type fields. |

### 3. `createConnector(config): Connector`

Factory function that returns a new connector instance.

```typescript
export function createConnector(config: Record<string, unknown>): Connector {
  return new ZigbeeConnector(config);
}
```

The `config` object contains values matching your `configSchema` field ids, with defaults applied for optional fields the user did not provide.

### 4. `snippets: SnippetDescriptor[]` (optional but recommended)

Code snippets for the automation editor. These appear grouped under your connector's display name in the snippet picker, helping users write automations for your devices.

Connectors should provide **both logic and UI snippets**:
- **Logic snippets** (`mode: "logic"` or omitted) — shown in the Logic tab. Use sandbox globals (`devices`, `mqtt`, `log`, `state`, etc.) to control devices and react to events.
- **UI snippets** (`mode: "ui"`) — shown in the UI tab. Use the Automation UI props object (conventionally named `aeolus`) to render connector-specific controls and call `aeolus.control`, `aeolus.fire`, `aeolus.read`, and related UI APIs.

```typescript
export const snippets: SnippetDescriptor[] = [
  // Logic snippet (mode defaults to "logic" when omitted)
  {
    id: "toggle-device",
    name: "Toggle Zigbee Device",
    description: "Toggle a Zigbee device on or off",
    code: `const result = await devices.action("zigbee-device-1", "toggle");\nif (!result.success) throw new Error(result.error ?? "Toggle failed");\nlog.info("Toggled Zigbee device");`,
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
    description: "Card showing Zigbee device state with toggle",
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
| `code` | `string` | TypeScript code inserted at the cursor position. Logic snippets should be cursor-insertable statements for the current module-style `run(context)` editor; do not wrap them in a second whole-script function. |
| `mode` | `"logic" \| "ui"` | Which editor tab this snippet appears in. Defaults to `"logic"` if omitted. |

Include snippets for:

**Logic tab:**
- Common device actions (toggle, set brightness, set temperature, etc.)
- Useful conditions (device online, threshold checks, state comparisons)
- Multi-device patterns (filter by integration, loop and control)

**UI tab:**
- Device status cards (show state, name, type for your connector's devices)
- Control buttons (toggle, sliders, colour pickers using `aeolus.control`)
- Data displays (energy stats, sensor readings, battery levels)

### 5. `actionHandlers: Record<string, ConnectorActionContribution>` (optional)

Most Automation Logic should control connector devices through the normal `devices.action()` API. Add a contributed handler only when the connector genuinely needs a connector-specific command type that is not represented by its normal device action catalog. Contributed handlers are an advanced extension point registered with the `CommandService`.

Every contribution must explicitly classify whether it represents a physical command. This keeps command IDs/history truthful: reporting, logging or query helpers must use `physical: false`; handlers that command real hardware use `physical: true`.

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

Custom condition factories extend the retained form-rule runtime for historical records. New Automation Projects express guards directly in Logic and do not need connector condition factories. When present, these factories are registered with the `ConditionRegistry` while the connector is enabled and unregistered when it is disabled.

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

The `ConnectorManager` drives the lifecycle in this order:

```
┌─────────────────────────────────────────────────────────┐
│  createConnector(config)                                │
│       │                                                 │
│       ▼                                                 │
│  connect()  ──── throws? ──→  health = "disconnected"   │
│       │                       (user can retry)          │
│       ▼                                                 │
│  discoverDevices()  ←──── polling loop (default 60s) ─┐ │
│       │                                               │ │
│       ▼                                               │ │
│  execute(action)  ←── routed by device.integration    │ │
│       │                                               │ │
│       └───────────────────────────────────────────────┘ │
│                                                         │
│  disconnect()  ←── user disables or system shuts down   │
│       │                                                 │
│       ▼                                                 │
│  dispose()  ←── release all resources                   │
└─────────────────────────────────────────────────────────┘
```

### Method Reference

| Method | When Called | What To Do |
|--------|-----------|------------|
| `connect()` | On enable, restore or manual Retry | Initialize SDK, authenticate, verify reachability. Throw on failure. |
| `disconnect()` | On disable or shutdown | Close connections, stop listeners. |
| `discoverDevices(signal?)` | After connect, then every poll cycle | Query external system, return `Device[]` with `integration` matching your `metadata.id`. Never called twice at once for one instance. Pass `signal` to network calls: it is aborted when the instance is disabled. |
| `getPollIntervalMs()` (optional) | After every poll and config change | Delay before the next poll. Clamped to 5 s – 1 h; without it the manager polls every 60 s. |
| `execute(action)` | When user triggers a device action | Route the action to the correct device. Throw if device unknown or action fails. |
| `getHealthStatus()` | On API status requests | Return `{ status, lastSeen, errorMessage?, warnings? }`. `warnings` are standing configuration warnings shown on the card. Return a copy, not a reference. |
| `onConfigUpdate(config)` | On `PATCH /api/connectors/:id` | Receives the complete resolved config (stored values merged, any password mask replaced by the stored secret). Throw to refuse it: nothing is persisted. |
| `dispose()` | After disconnect, on permanent disable | Clear caches, timers, event listeners, allocated memory. |
| `getSetupSteps()` | Dashboard renders wizard | Return `SetupStepDescriptor[]` defining the flow. Only needed when `requiresSetup: true`. |
| `executeSetupStep(stepId, params)` | User advances wizard | Run step logic, return `SetupStepResult`. Set `complete: true` on the final step. |

### Retry and disable

Concurrent Retry requests for one instance share an attempt. When Disable starts, superseded Retry requests return HTTP 409. New device actions for that owner fail with a transport error (HTTP 503) while it is closing. The manager never redirects them to a sibling. An action already sent can still take effect. Its outcome is preserved, but a late completion cannot recreate or modify devices after the owner starts closing.

Give `connect()` a bounded duration in the connector. It has no cancellation signal. Disable stops polling immediately and waits for an outstanding connection attempt before disconnecting and disposing that instance. If the attempt never settles, Disable remains pending and the stored record can still be enabled on restart. Other instances close independently. Shutdown retains its existing five-second process deadline.

### Configuration and secrets

- `createConnector(config, { instanceId })` receives the stable instance id; use it for device ids that must survive restarts and stay distinct across instances.
- An optional `validateConfig(config)` export returns problems (never containing a secret). The manager runs it, after the required-field check, before an instance is enabled and before an update is applied or persisted; any problem is a 400.
- `password` fields are returned as `********` by every connector API response. When an edit posts `********` back for a `password` field that has a stored secret, the stored secret is kept. The mask is refused for a new instance and when no secret is stored, so it can never be saved in place of a credential. Post a new value to replace a secret, or `""` to clear an optional one.
- Set `metadata.multiInstance: true` when the dashboard should allow several instances (one per remote installation, for example).
- Connector config is stored as JSON in SQLite, credentials included; encryption at rest is a separate decision. Never log config values.

---

## Setup Flow Pattern

For connectors that require multi-step pairing (e.g. button-press, OAuth):

1. Set `requiresSetup: true` in metadata
2. Implement `getSetupSteps()` returning step descriptors
3. Implement `executeSetupStep(stepId, params)` with step logic
4. The dashboard renders steps as a guided wizard
5. Each step is executed via `POST /api/connectors/:id/setup/:stepId`
6. Return `{ complete: true }` from the final step to close the wizard

See `src/connectors/hue/hue-connector.ts` for a complete example with bridge discovery and button-press pairing.

---

## Device Mapping

When returning devices from `discoverDevices()`, each device must conform to the Aeolus `Device` interface:

```typescript
{
  id: "my-connector-living-room-light",  // Stable, unique ID (prefix with connector name)
  name: "Living Room Light",              // Human-readable display name
  type: "light",                          // Connector-defined descriptive string
  capabilities: ["on/off", "brightness"], // What the device can do
  state: { on: true, brightness: 200 },   // Current state as key-value pairs
  integration: "my-connector",            // MUST match metadata.id
  lastSeen: Date.now(),                   // Unix timestamp in ms
}
```

The `integration` field is critical — it's how the `ConnectorManager` routes actions to the correct connector. It must exactly match your `metadata.id`.

---

## REST API Endpoints

All connectors are managed through a single generic API. No custom routes needed.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/connectors/available` | List all discovered connector types |
| `GET` | `/api/connectors` | List enabled instances with health and device count |
| `POST` | `/api/connectors` | Enable a connector (`{ connectorType, config }`) |
| `PATCH` | `/api/connectors/:id` | Update config on a running connector |
| `DELETE` | `/api/connectors/:id` | Disable and dispose a connector |
| `GET` | `/api/connectors/:id/status` | Get detailed health status |
| `POST` | `/api/connectors/:id/setup/:stepId` | Execute a setup wizard step |
| `POST` | `/api/connectors/:id/retry` | Retry connection for disconnected connectors |

---

## Testing

### Unit Tests

Place tests next to your connector source files:

```
src/connectors/my-connector/
├── index.ts
├── connector.ts
└── connector.test.ts        ← Unit tests
```

Test the following at minimum:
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
npx vitest --run src/connectors/

# Run tests for a specific connector
npx vitest --run src/connectors/my-connector/

# Run with coverage
npx vitest --run --coverage src/connectors/
```

The project uses [Vitest](https://vitest.dev/) as the test runner and [fast-check](https://fast-check.dev/) with `@fast-check/vitest` for property-based tests.

---

## Examples

### Simple Connector (no setup flow)

See `src/connectors/kasa/` — auto-discovers devices via UDP broadcast, no pairing required.

### Connector with Setup Flow

See `src/connectors/hue/` — requires bridge discovery and button-press pairing before connecting.

---

## Frontend Control Pane (optional but recommended)

The backend connector framework handles everything automatically — your devices appear in the Device Grid pane, the Connectors page shows enable/disable/config UI, and automations can target your devices. No frontend changes are required for a working connector.

However, the built-in connectors each ship a dedicated control pane with connector-specific UI:

- `HueControlPane.tsx` — brightness slider, colour picker with swatches, per-light toggle
- `KasaControlPane.tsx` — toggle, device type badge, energy monitoring stats (voltage, current, power, kWh)

If your connector has device-specific controls that don't fit the generic Device Grid (colour pickers, energy stats, thermostat setpoints, camera feeds, etc.), you should build a pane component.

### How to add a control pane

1. Create `frontend/src/components/panes/MyConnectorPane.tsx`
2. Filter devices from the store by `integration === "my-connector"`
3. Render connector-specific controls (use `HueControlPane.tsx` or `KasaControlPane.tsx` as reference)
4. Add the defaults to `PANE_METADATA` in `frontend/src/lib/pane-metadata.ts`.

```typescript
"my-connector-control": {
  displayName: "My Connector",
  defaultIcon: "radio",           // lucide-react icon name
  defaultConfig: {},
  defaultSize: { w: 12, h: 6 },
  category: "controls",
},
```

5. Import `MyConnectorPane` into `frontend/src/lib/pane-registry.ts` and add `"my-connector-control": MyConnectorPane` to `renderers`. TypeScript checks that every pane has a renderer.
6. Verify that the pane appears under Controls in the picker and opens with the expected size and configuration.

### Pane component pattern

```tsx
import type { PaneConfig } from "../../types/dashboard";
import { useDeviceStore } from "../../store/device-store";
import { sendAction } from "../../lib/api-client";

interface Props {
  config: PaneConfig;
}

export function MyConnectorPane({ config }: Props) {
  const devices = useDeviceStore((s) => s.devices);

  // Filter to only your connector's devices
  const myDevices = Object.values(devices).filter(
    (d) => d.integration === "my-connector",
  );

  if (myDevices.length === 0) {
    return <div>No devices found. Enable the connector on the Connectors page.</div>;
  }

  return (
    <div>
      {myDevices.map((device) => (
        <div key={device.id}>
          <span>{device.name}</span>
          <button onClick={() => sendAction(device.id, "toggle")}>
            Toggle
          </button>
          {/* Add connector-specific controls here */}
        </div>
      ))}
    </div>
  );
}
```

Key points:
- Use `useDeviceStore` to get live device state (updated via WebSocket)
- Use `sendAction(deviceId, actionType, params?)` from `lib/api-client.ts` to trigger actions
- The store updates optimistically — update local state before the API call, revert on failure
- Empty state should direct users to the Connectors page to enable your connector

---

## Checklist

Before shipping your connector:

**Backend (required):**
- [ ] The connector module is in `BUNDLED_CONNECTOR_MODULES` (`src/connectors/bundled.ts`)
- [ ] `index.ts` exports `metadata`, `configSchema`, and `createConnector`
- [ ] `index.ts` exports `snippets` array with logic snippets (device actions, conditions) and UI snippets (component controls, status displays)
- [ ] If needed, `index.ts` exports `actionHandlers` only for advanced connector-specific `CommandService` action types, with an explicit `physical` classification
- [ ] If legacy form-rule compatibility needs a custom condition type, `index.ts` exports `conditions`; new Automation Projects normally express guards directly in Logic
- [ ] `metadata.id` is unique and URL-safe
- [ ] `metadata.id` matches the `integration` field on all discovered devices
- [ ] Required config fields are validated (the REST API handles this via your schema)
- [ ] `connect()` throws a descriptive error on failure
- [ ] `discoverDevices()` returns stable device IDs across restarts
- [ ] `execute()` handles all action types your devices support
- [ ] `getHealthStatus()` accurately reflects connectivity
- [ ] `dispose()` cleans up all resources (no leaked timers or listeners)
- [ ] Unit tests cover core functionality and error paths

**Frontend (optional but recommended):**
- [ ] Control pane component in `frontend/src/components/panes/`
- [ ] Registered in `frontend/src/lib/pane-registry.ts` under the `"controls"` category
- [ ] Filters devices by `integration === "your-connector-id"`
- [ ] Empty state directs users to enable the connector
- [ ] Uses optimistic UI updates for toggle/action controls

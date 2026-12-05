# Dashboard reference

The dashboard is a React 19 application built with Vite, Zustand, Tailwind CSS, Monaco and `react-grid-layout`.

## Main areas

### System

The System area shows:

- backend, broker and automation health;
- host CPU, memory, disk, temperature and uptime;
- current devices and recent activity;
- logs;
- history retention: how long execution logs are kept (admin); command evidence does not expire (see [history retention](data-and-storage.md#history-retention));
- metrics and sparklines;
- MQTT traffic inspection;
- version and update availability.

### Connectors

The Connectors area lists available and configured connector instances. It provides setup flows, status, retry, configuration editing and integration-specific actions such as Hue light search. A stored secret is shown only as `********`; leaving it unchanged keeps it. Standing warnings (such as plain HTTP for Aeolus Remote) and the reason for a refused configuration are shown on the card. Aeolus Remote may have several instances, one per remote route.

### Data

The Data area covers two separate things, in three tabs:

- **Collections** — optional historical records, with retention, limits and export. The
  landing tab, and the reason most operators open the page.
- **Shared Automation State** — durable current values automations share with each other.
  Always browseable; needs no setup.
- **Storage Settings** — configuration for historical accumulation.

Disabling the historical Data Store removes Collections, not Shared Automation State. See
[Data and storage](data-and-storage.md).

### Automations

Automation authoring is code-only. One panel creates and edits an automation, covering:

- trigger selection;
- free-form Logic editor;
- optional custom UI editor;
- snippets and type declarations;
- execution history;
- manual fire and enable controls.

There is no automation-level acknowledgement setting. A single automation may command many devices with different acknowledgement capabilities, so one level spanning the whole automation could only ever be an aspiration that the command boundary clamped per device. The required level is stated per command in Logic — `devices.action(id, type, params, { tier })` — or omitted, in which case each device independently resolves to the strongest level it can actually prove. See [Automations](automations.md) for the command result model.

Form rules are runtime-only. Existing `rule_type = 'form'` automations continue to load, run, toggle and delete, but the dashboard no longer authors them; the Logic editor is the single authoring surface.

### Users and MQTT security

Admin pages manage:

- users;
- groups and tab assignments;
- broker security level controls;
- shared credentials;
- per-device MQTT credentials.

The default Compose stack provides the shared Mosquitto files and reload sidecar without a Docker socket. Open, Shared Password and Per-Device can all be managed directly from the dashboard with no provisioning feature flags. See [MQTT security](../security/mqtt.md).

### Machine access warning

While Project API access is suspended (after a restored database, a replaced keyring or a damaged record of revocations), admins see a red banner on every page. **Review** opens the recovery view, which is also shown first in every project's Endpoints section. It gives the cause, what callers get (`503`) and how many keys and grants recovery revokes, and needs explicit confirmation, plus a second one when the record of revocations must be replaced. Afterwards it says what to issue again. Non-admins and public-demo sessions never see it. See [Machine access after a restore](operations.md#machine-access-after-a-restore).

## Modular dashboard

Custom tabs contain draggable and resizable panes. Layout is persisted through `/api/layout`.

Common pane types include:

- device and sensor views;
- automation;
- trigger button;
- activity and event feeds;
- state history;
- metrics;
- data collection (a live view of one Data Store collection);
- connector-specific controls;
- custom automation UI.

Pinned platform pages are separate from user-created tabs.

## Live event visibility

Live WebSocket events are scoped server-side to the tabs that surface each
resource, so a non-admin receives only the events for resources on tabs their
group can reach. Devices resolve their exposing tabs live from the purposeful
device panes that match them; automations and Data Store collections resolve
theirs from an explicit pane reference — a data-collection pane's
`config.collection` records which tabs surface a collection, exactly as an
automation pane's `config.ruleId` does for automations. A resource no pane
surfaces is admin-only (fail-closed).

## Frontend state

Zustand stores manage:

- authenticated user and token lifecycle;
- devices;
- dashboard layout;
- automation state;
- Data Store information;
- toasts and UI state.

REST calls provide snapshots and mutations. WebSocket messages update live device, automation and Data Store state.

## Custom automation UI

Custom UI is not imported into the dashboard JavaScript realm.

The host creates a sandboxed iframe, establishes a `MessageChannel` and provides a restricted SDK through `SdkBroker`.

Key source files:

```text
frontend/src/sandbox/SandboxHost.tsx
frontend/src/sandbox/useSandboxedComponent.ts
frontend/src/sandbox/sdk-broker.ts
frontend/src/sandbox/runtime/
```

The sandbox pool limits the number of live iframe runtimes to avoid unbounded browser and Raspberry Pi memory use.

## Pane registration

Normal pane types are registered in:

```text
frontend/src/lib/pane-registry.ts
```

Connector-specific panes are frontend code and must be registered separately from the backend connector module.

## Design system

Use [BRANDING.md](../BRANDING.md) for the current colour, typography, spacing and motion rules.

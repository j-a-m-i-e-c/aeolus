# Architecture

Aeolus is a local application platform that sits between physical devices, automation logic, stored data and the people operating a site.

The project README uses a deliberately simple mental model:

```text
Devices and services
        ↕
Aeolus backend
        ↕
Local data and user interfaces
```

The component-level view is below.

```mermaid
flowchart TB
    subgraph Equipment[Devices and local services]
        MQTTDevices[MQTT devices<br/>ESP32 · sensors · gateways]
        Products[Connected products and APIs<br/>Hue · Kasa · future connectors]
    end

    subgraph Backend[Aeolus backend]
        MQTT[MQTT service]
        Connectors[Connector manager]
        Bus[Typed event bus]
        Registry[Device registry]
        Engine[Automation engine]
        Logic[Isolated Logic runtime]
        Commands[Action and command execution]
        State[Automation state · Shared State · history · Collections]
    end

    subgraph Interface[Authoring and operator layer]
        API[REST API and WebSocket]
        Dashboard[React dashboard]
        Broker[Host SDK broker]
        CustomUI[Sandboxed custom UI<br/>opaque-origin iframe]
    end

    Database[(SQLite)]

    MQTTDevices <--> MQTT
    Products <--> Connectors

    MQTT --> Bus
    Connectors --> Bus
    Bus --> Registry
    Bus --> Engine

    Engine <--> Logic
    Logic --> Commands
    Commands --> MQTT
    Commands --> Connectors

    Registry <--> State
    Engine <--> State
    State <--> Database

    Registry --> API
    Engine --> API
    State --> API
    API <--> Dashboard
    API <--> Broker
    Broker <--> CustomUI
```

## Runtime flow

1. MQTT messages and connector updates are normalised into internal events.
2. The event bus feeds the device registry, state history, WebSocket broadcasts and matching automations.
3. Script automations execute inside isolated V8 contexts. Form rules use the same action layer without user-authored code.
4. Device commands leave through the transport that owns the device.
5. SQLite stores platform configuration, users, layouts, automations, private Automation State, Shared Automation State, device history and historical Collection records.
6. The dashboard reads through the REST API and receives live changes over WebSocket.
7. Custom automation UI runs in a sandboxed iframe and communicates with the host through a restricted message-based SDK.

## Where to start in the backend

[The entry point](../../src/index.ts) shows the order of startup, HTTP middleware and route mounts. It connects the broker after restoring the connectors and registering the rules. To follow one part of startup, use the map below.

| Question | Start here |
| --- | --- |
| When can a connector read its credentials? | [Installation](../../src/bootstrap/installation.ts) opens the keyring. The entry point then verifies the access journal before loading devices. |
| What happens to a command interrupted by a restart? | [Messaging](../../src/bootstrap/messaging.ts) reconciles unfinished records without replaying commands. It wires the same tracker into MQTT and command dispatch. |
| Where does a device action go? | [Commands](../../src/bootstrap/commands.ts) connects the device registry, connectors, action handlers and permission checks. |
| Who owns current values and recorded history? | [Storage](../../src/bootstrap/storage.ts) creates Shared State and passes it to the historical Data Store. |
| When can projects exchange events? | [Automation runtime](../../src/bootstrap/automation-runtime.ts) constructs the engine and dispatcher. The entry point reconciles subscriptions and loads projects before enabling delivery. |
| What closes first? | [Shutdown](../../src/bootstrap/shutdown.ts) stops new automation work and drains HTTP. The entry point lists cleanup in order, ending with SQLite. |

The [startup test](../../src/__integration__/server-startup-order.integration.test.ts) exercises the real entry point against a temporary installation, with the broker connection replaced.

## Following an automation

Suppose a button on your Water tab runs a project that starts a pump. These are the places to look if the project is missing, the click seems to do nothing or the pump hasn't reported back.

| Question | Start here |
| --- | --- |
| Can I see the project and its history? | The [router](../../src/api/routes/automation.routes.ts) checks requests. [Queries](../../src/api/automations/queries.ts) build the list and history the user can read. [Lifecycle operations](../../src/api/automations/lifecycle.ts) handle enabling, disabling and deleting a rule. |
| What does the button send? | The [interaction handler](../../src/api/automations/interactions.ts) turns the request into a trigger for the [engine](../../src/automations/automation-engine.ts). If the request also sets state, that write happens before the run. A failed run can still leave the new value in place. |
| What can Logic call? | The [sandbox](../../src/automations/sandbox.ts) supplies the host functions and manages the isolate. Its [bootstrap script](../../src/automations/sandbox-bootstrap.ts) turns those functions into the API your code uses. |
| Did the pump start? | [Script commands](../../src/automations/sandbox-commands.ts) pass the requested completion level to the [command service](../../src/automations/command-service.ts). “Dispatched” means the handler accepted the command. The pump may still be off. Check the [history](../../src/automations/command-history-store.ts) for further evidence. |
| Where does the result appear? | The [automation pane](../../frontend/src/components/panes/AutomationPane.tsx) owns editing. Its [status view](../../frontend/src/components/panes/AutomationStatus.tsx) reads command activity and device updates. Connector setup has its own [wizard](../../frontend/src/components/connectors/SetupWizard.tsx) and [management hook](../../frontend/src/components/connectors/useConnectorManagement.ts). |

The [runtime benchmark](../../scripts/bench/README.md#local-runtime-benchmark) lets you time Logic, simulated dispatch, local WebSocket delivery and storage without connecting to a pump or a broker.

## Main process boundaries

### Mosquitto

The local MQTT broker accepts device telemetry and command traffic. Aeolus models Open, Shared and Per-Device broker security modes. Applying broker changes automatically depends on deployment-specific provisioning access.

### Backend

The Node.js backend owns:

- authentication and permissions;
- device registry and history;
- MQTT ingestion;
- connector lifecycle;
- automation execution;
- private Automation State, Shared Automation State, device history and historical Collections;
- REST and WebSocket APIs;
- metrics and structured logging.

### Frontend

The React application provides:

- system and device views;
- connector setup;
- automation Logic and UI editors;
- draggable dashboard panes;
- Shared Automation State and historical Collection exploration;
- user and MQTT security administration;
- logs, metrics and diagnostics.

### SQLite

Aeolus uses `better-sqlite3` for local persistence. Versioned migrations run at startup before normal services are initialised.

## Event model

The internal event bus decouples input transports from platform behaviour. Current event families include:

- device state changes;
- raw MQTT traffic;
- automation execution and automation state;
- WebSocket state changes;
- Shared State changes, historical Collection writes and collection deletion.

An MQTT device and a Hue light enter through different adapters, but both become devices and events inside the same platform model.

## Device model

A device record contains:

- stable ID;
- display name;
- type;
- capabilities;
- current state;
- owning integration;
- last-seen time.

`integration` identifies the transport or connector responsible for actions. MQTT devices use the MQTT path; connector-backed devices are routed to the matching connector instance.

## Further reading

- [Automation runtime](automations.md)
- [Connector architecture](connectors.md)
- [Data and storage](data-and-storage.md)
- [API and WebSocket](api.md)
- [Dashboard architecture](dashboard.md)
- [Security](../security/README.md)

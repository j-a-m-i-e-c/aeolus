<p align="center">
  <img src="docs/media/logo.png" alt="Aeolus" width="120" />
</p>

<h1 align="center">Aeolus</h1>

<h3 align="center">Local software for the physical world</h3>

<p align="center">
  <img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/React-61DAFB?logo=react&logoColor=black" alt="React" />
  <img src="https://img.shields.io/badge/MQTT-660066?logo=eclipsemosquitto&logoColor=white" alt="MQTT" />
  <img src="https://img.shields.io/badge/Docker-2496ED?logo=docker&logoColor=white" alt="Docker" />
  <img src="https://img.shields.io/badge/SQLite-003B57?logo=sqlite&logoColor=white" alt="SQLite" />
  <img src="https://img.shields.io/badge/Raspberry_Pi-C51A4A?logo=raspberrypi&logoColor=white" alt="Raspberry Pi" />
</p>

<p align="center">
  <a href="docs/WHAT_IS_AEOLUS.md">What Is Aeolus?</a> ·
  <a href="#why-aeolus">Why Aeolus</a> ·
  <a href="#what-it-looks-like">What it looks like</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#automation-projects">Automation Projects</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#documentation">Documentation</a>
</p>

Aeolus is a local-first, self-hosted application platform for developers building software around physical devices and places.

Most smart equipment works well on its own. The problem is that every manufacturer tends to bring its own app, cloud account and data model. Hardware you build yourself, such as an ESP32 sensor or controller, has no natural place in those systems.

Aeolus puts both kinds of hardware in the same local system. Custom microcontrollers, MQTT devices and commercial integrations can share state, trigger the same automation logic, write to the same history and appear in interfaces built for the job.

Aeolus can still call cloud APIs, use remote services and be accessed remotely when needed. The difference is that the core system stays on site and does not depend on an internet connection to keep working.

**One local control plane. No required cloud account.**

Aeolus is in [early alpha](#project-maturity). You can [try the whole thing with simulated equipment](#explore-without-hardware).

## Why Aeolus

Physical places increasingly contain smart equipment, but "smart" often means one app per product family. Those apps are useful until the site needs devices to respond to each other, keep shared history or present one interface built around the job rather than the brand.

Aeolus began on a rural property with pumps, tanks, solar equipment, weather data, commercial smart devices and small controllers I could build myself. Some equipment came with its own app. Some exposed a local API. Other jobs were simple enough to solve with an ESP32, Arduino class board or another small controller. Making each part work was not the hard bit. Making them work together was.

Every new project seemed to need the same things. Somewhere to keep the readings, something to run the code, a screen to use it, a way to log in and some idea of what had happened while I was away. A pile of scripts could solve the first problem, but it would leave the same platform work to rebuild for the next one.

Aeolus brings the tools and practices of modern software development to physical systems. It supplies the repeated edge plumbing so the developer can spend more time on the behaviour and interface that are specific to the site.

> **Edge automation should feel like application development.**

Aeolus treats the site as the system boundary. A custom microcontroller and a commercial device reached through a connector become peers in the same device and event model. Automation code can work with both without being built around the vendor protocol underneath. External services can still take part. The cloud can be useful without becoming the owner of the runtime.

> **Build the part that is unique to the place on top of a common local platform.**

Aeolus is designed for developers and technical integrators working with mixed hardware, custom behaviour and interfaces that need to match the job. It is less useful when a standard product already fits the site.

Aeolus is not trying to replace mature home automation platforms, PLCs or SCADA systems. Home automation platforms are a better fit when broad device support and simple setup matter most. PLC and SCADA systems are the right choice for deterministic control, certified safety functions and hard real time requirements. Aeolus is for custom supervisory software where the hardware is mixed and the behaviour is easier to express as ordinary application code.

For the full technical argument, including where mature alternatives are stronger, read [**Why Aeolus?**](docs/WHY_AEOLUS.md). For a code-free introduction, read [**What Is Aeolus?**](docs/WHAT_IS_AEOLUS.md).

## What it looks like

The same Aeolus installation can be both the development environment and the finished operating interface.

A builder can inspect devices, MQTT traffic, state, history and logs, then open an Automation Project and work in TypeScript and React. An operator can use a focused dashboard that exposes only the information and controls needed for the job.

![Agriculture in Aeolus, with the Water Management and Livestock panels side by side](docs/media/agriculture.webp)

*Agriculture in the [showcase](demo/README.md). The simulator runs in fast-forward. The meter has counted 250 litres towards a 500 litre transfer.*

Select **Edit** on Water Management and you're looking at the code behind that panel. [Follow the button through the project](docs/how-to/README.md#trace-a-button-press-in-an-existing-project) or [browse the whole thing on GitHub](demo/seed/projects/farm-water/).

Automation Projects keep backend Logic and the operator interface in one project. Logic handles events, decisions and device actions. The optional React UI provides the controls and display for that same workflow.

Now open [Stage & Show](demo/seed/projects/stage-show-sequencer/). You can build a lighting desk in the same editor you used to change the water transfer rules.

![Show Control with twelve simulated lights, the local cue stack, effects and a GO button for Chorus + Haze](docs/media/stage-show.webp)

*The simulated lights have changed to Verse Blue. Hit GO again to bring up the lights and haze for the chorus.*

There's also an [escape room](demo/seed/projects/escape-game-master/), a [wildlife camera](demo/seed/projects/wildlife-detection/) and, in case things really do go pear-shaped, an [off-grid bunker](demo/seed/projects/bunker-overview/).

## Quick Start

Use a Linux host with Git, Make, Docker Engine and Docker Compose. The backend uses Linux host networking for LAN discovery and direct communication with devices such as Kasa plugs and Hue bridges. The [contributor guide](CONTRIBUTING.md) covers source development.

Before starting either installation, keep the host reachable only by people you trust. The first successful setup creates the administrator, and the bundled broker starts in Open mode. Claim the account promptly and review **Security → MQTT** before connecting other clients.

Choose **one** setup below. If you are using the [Raspberry Pi installer](#raspberry-pi-installation), skip the manual checkout. For the showcase, use a separate machine or disposable Linux VM with its own broker and storage. The showcase adds a simulator to the same Compose project as a normal installation. It publishes retained readings as soon as it starts, before the seeder checks for existing data.

```bash
git clone https://github.com/j-a-m-i-e-c/aeolus.git
cd aeolus
```

<a id="start-your-own-site"></a>

### Start Aeolus

For a site with your own devices, run `make up`. Open **http://localhost:3000** on the host, or use the host's address from another computer. [Create the first administrator account](docs/how-to/first-run-setup.md), then [connect an MQTT device](docs/how-to/add-mqtt-device.md).

### Explore without hardware

On a fresh, disposable host, start the showcase from the checkout. Replace the example password with a unique password for this installation. If you already have a showcase, [back up your edits before reseeding](docs/reference/operations.md#updating-an-existing-showcase).

```bash
make showcase
make showcase-seed USER=admin PASS=replace-with-a-unique-demo-password
```

The seeder creates the first administrator on an empty installation. Open **http://localhost:3000** and sign in as `admin` with the password you supplied. If you already created an administrator in the browser on this test installation, pass that account’s username and password to the seeder instead.

Open **Agriculture → Water Management** and choose **Transfer 500 L**. Once the transfer finishes, open **Evidence → View proof**. Check what the meter reported for the start and the stop separately. Then [follow the button through the code](docs/how-to/README.md#trace-a-button-press-in-an-existing-project).

The [showcase](demo/README.md) gives you the full editor with simulated devices and seeded Automation Projects. The Space and Northern Rivers tabs also use public data feeds, which need internet access to update. Stopping the simulator leaves the seeded projects and retained MQTT messages in place.

### Raspberry Pi installation

Use a [fresh Pi](docs/how-to/validate-on-raspberry-pi.md). The script changes the hostname and Avahi interfaces, stops and disables an active native Mosquitto service, and updates an existing `~/aeolus` checkout. Review [the installer](scripts/setup-pi.sh) first. To pin a release, download the matching script and set `AEOLUS_REF` to the tag or commit when running it.

```bash
curl -fsSL https://raw.githubusercontent.com/j-a-m-i-e-c/aeolus/main/scripts/setup-pi.sh -o setup-pi.sh
less setup-pi.sh
bash setup-pi.sh
```

If the script has just installed Docker and you get a Docker permission error, sign out and back in so the new group membership takes effect, then run the script again.

The setup script installs Docker, clones the repository, starts the services, enables restart on boot and sets the hostname to `aeolus`. The dashboard is then available at **http://aeolus.local:3000** on supported local networks. [Claim the admin account](docs/how-to/first-run-setup.md) and check the broker settings before adding clients.

## Core capabilities

| Area | What Aeolus provides |
|---|---|
| **Automation runtime** | JavaScript and TypeScript Logic executed in isolated V8 contexts with memory and execution limits |
| **Automation Projects** | Backend Logic, React UI, project files and private persistent state kept together as one edge application unit |
| **Devices** | Custom microcontrollers over MQTT, automatic discovery, commercial connectors and one common device/event model |
| **Operator UI** | Custom tabs, movable panes and sandboxed React interfaces made for a site or workflow |
| **State and data** | Automation state, reactive Shared State, device history and optional time series Collections |
| **Command outcomes** | A record of the request, dispatch, acknowledgement and observed state where supported |
| **Security** | Local authentication, groups, dashboard permissions, MQTT credential modes and isolated user written code |
| **Operations** | Logs, health, metrics, history, database backups and versioned migrations |
| **Concurrent users** | Server owned revisions prevent stale dashboard or Automation Project edits from silently overwriting newer work |
| **Project Library** | Export a project, inspect its source, bind the devices available on another installation and review the project before enabling it |
| **Deployment history** | Compare retained versions, inspect file changes and restore a previous version as a new deployment |
| **Project APIs** | Publish read-only HTTP endpoints, download an OpenAPI description and grant individual clients access to specific routes |
| **Automation Events** | Declare the events a project publishes, approve subscriptions and inspect deliveries in the editor |
| **Deployment** | Docker Compose on Linux and Raspberry Pi, with no mandatory hosted Aeolus service |

## One environment for building and operating

On your own installation, an administrator has **System**, **Connectors**, **Data**, **Security** and **Library** in the sidebar. What other people can see depends on their access. Custom tabs can then be built around a site, workflow or operating role.

A custom tab is made from movable and resizable panes. Built in panes cover devices, automations, sensor values, history, MQTT traffic, events, schedules, logs and system health. Automation Projects can also render their own purpose built React interface inside a pane.

This means a technical user can work on the system in the same environment where another user sees a much simpler operating view.

Several people can view and operate the same site at once. If two people edit the same project, a stale save stops for review before it can overwrite the newer work.

## Automation Projects

An Automation Project is one saved script automation. It can contain backend Logic, an optional React UI and supporting files. A site can run many of them. [Water History](demo/seed/projects/farm-water-history/), for example, has no UI at all. With the Data Store enabled it records the tank levels every five minutes. Larger projects can use ordinary files and relative imports instead of growing into one large script.

```text
my-automation/
├── logic/
│   ├── index.ts          # readable orchestration entry point
│   ├── policy.ts
│   └── commands.ts
├── ui/
│   ├── index.tsx         # readable UI composition entry point
│   ├── Dashboard.tsx
│   └── hooks.ts
├── shared/
│   └── constants.ts
├── contracts/
│   └── events.json       # optional event declarations
└── api/
    ├── routes.json       # optional read-only endpoints
    └── handlers.ts
```

For substantial projects, `logic/index.ts` and `ui/index.tsx` should stay readable enough to show the shape of the automation. Detailed policy, device handling, projections and visual components can live in named files.

A project can run on an MQTT message, a change in Shared State, a schedule or an approved event from another project. You can also select **None** and let the person using the interface decide when to run it.

Logic and UI are bundled in memory but run through separate isolation boundaries. Keeping them in one project does not give either side extra runtime privileges. See [Automation Projects](docs/architecture/AUTOMATION_PROJECTS.md).

![Water Management open in the Aeolus editor with the trigger, Logic, UI, Files, Endpoints and Events controls visible](docs/media/water-editor.webp)

### Logic, UI and state

```mermaid
sequenceDiagram
    participant UI as React UI
    participant Logic as TypeScript Logic
    participant Store as Private project state
    UI->>Logic: aeolus.fire("sample", { level: 42 })
    Logic->>Logic: Check context.state.level
    Logic->>Store: state.set("level", 42)
    Store-->>UI: Update over WebSocket
    Note over UI: aeolus.read("level") returns 42
```

* `state.set()` writes private project state. The dashboard receives updates over WebSocket.
* `aeolus.save()` requests a change to a setting without starting Logic. A later run can read the saved value with `state.get()`.
* `aeolus.fire()` requests a run with an event name and optional payload. If a run depends on a value the operator just chose, pass it with the event, for example `aeolus.fire("apply", { target: 70 })`.
* `aeolus.saveAndFire()` asks the server to save a setting and then request a run. The setting can survive a failed run. Use a separate result in state to show what happened.

For examples of each method, see [**Custom UI SDK: state, events and operator intent**](docs/reference/custom-ui-sdk.md).

### Logic stays ordinary TypeScript

Aeolus supplies the surrounding runtime. The project contains the part that belongs to this particular place.

Here's a small project you can run as an administrator without a single device connected or a Data Store configured. A button stands in for a tank sensor. Logic checks the reading and stores it. The component displays whatever came back from the server.

1. Choose **Add Tab**, give it a name and select **Add**. Select **New Automation**.
2. Name the project **Tank reading** and set the trigger to **None**. This gives the button control over when Logic runs.
3. In **Logic**, replace `logic/index.ts` with the following function.

<!-- example: reading logic/index.ts -->
```ts
export default function run(context: EventContext) {
  const level = context.state.level;
  if (typeof level !== "number" || !Number.isFinite(level) || level < 0 || level > 100) return;
  state.set("level", level);
}
```

### Custom UI stays close to the behaviour

Select **UI** to create `ui/index.tsx`. Replace its contents with this component.

<!-- example: reading ui/index.tsx -->
```tsx
export default function Panel(aeolus: CustomComponentProps) {
  const level = aeolus.read("level");
  return <button onClick={() => aeolus.fire("sample", { level: 42 })}>
    {level == null ? "Simulate a reading" : String(level) + "% (simulated)"}
  </button>;
}
```

Choose **Save Automation**. Press **Simulate a reading** in the pane. Expect **42% (simulated)**. Refresh the page. The value should still be there.

The button asks the server to run Logic. The label changes when the saved value comes back. If it stays unchanged, check the project's execution log and confirm you saved both files. Next, [pass a reading to another project](docs/how-to/connect-automation-events.md) or [publish a read-only endpoint](docs/reference/project-apis.md).

A project's UI can read automation state, persist operator choices and fire explicit events back into Logic. It is compiled on save and loaded into a sandboxed iframe with an opaque origin. Privileged operations pass through a capability scoped RPC bridge, so the frame never receives the user's authentication token or general access to the host application.

### When somebody solves a puzzle

A tank reading is all very well, but how do you run an escape room?

Here's the entire [Logic entry point](demo/seed/projects/escape-puzzles/logic/index.ts) for **Puzzle Progress** in the showcase. The game master can press a button to simulate a solve. The scoreboard waits for a report from the puzzle sensors before it gives the players any credit.

```ts
import { handlePuzzleDemoEvent, projectPuzzleNetwork, publishPuzzleProgress } from "./puzzle-progress";

export default async function run(context: EventContext) {
  const topic = String(context.topic || "");
  const event = topic.split("/").pop();

  if (topic.startsWith("ui/")) {
    handlePuzzleDemoEvent(event);
    return;
  }

  if (topic !== "sensor/escape/puzzles") return;

  const progress = projectPuzzleNetwork();
  publishPuzzleProgress(progress);
}
```

The [other file](demo/seed/projects/escape-puzzles/logic/puzzle-progress.ts) works out which of the four puzzles are solved and writes the result to Shared State. [Game Master](demo/seed/projects/escape-game-master/) is a separate automation. It listens for changes under `escape-observed/#`, so it can follow the game without knowing how to read a single puzzle sensor.

### What Logic can use

| Global | Purpose |
|---|---|
| `context` | Argument passed to `run` with the event that triggered it |
| `devices` | Query the registry and request device actions |
| `mqtt` | Publish MQTT messages |
| `state` | Private persistent state for one Automation Project |
| `shared` | Durable current values shared between unrestricted projects, when available |
| `roles` | Resolve a device role declared by a package to the device bound on this installation |
| `events` | Emit a discrete occurrence other automations can trigger on |
| `db` | Historical time series Collections when enabled |
| `http` | Bounded HTTP(S) requests to public services and [approved local networks](docs/reference/automations.md#local-http-for-automation-projects) |
| `log` | Structured application logs |
| `automation()` | Compatibility helper for existing condition and action sequences |

### Taking a project with you

If I give you my irrigation project, you shouldn't have to rename all your pumps to match mine. I can declare a `pump` role and look up its local device ID with `roles.device("pump")`. The code needs to handle a missing device, in which case the lookup returns `undefined`.

[Export the project and open it in Library](docs/how-to/manage-projects.md#move-a-project) on another installation. You can read the source and choose which of your devices does each job. The installed copy starts disabled. Review it before you enable it, then choose where its panel belongs on your dashboard.

## Devices and connectors

Custom microcontrollers can join Aeolus directly over MQTT. An ESP32, Arduino class board or other MQTT client can publish telemetry, expose state and subscribe to commands through the local broker. Aeolus then represents that hardware in the same device registry used by commercial connectors.

```cpp
mqtt.subscribe("switch/workshop/extractor/set");
mqtt.publish("switch/workshop/extractor/state", "{\"on\":false}");
```

In this example the workshop extractor is off. Its controller listens for commands on `set` and reports the actual state on `state`. Subscribe again each time the controller connects.

Incoming topic and state data can populate the device registry without a platform specific firmware format. Device firmware remains responsible for local electrical safety, watchdogs and fail safe behaviour.

See the [**Microcontroller integration guide**](docs/MICROCONTROLLERS.md) for sensor, actuator, authentication and reconnection examples.

Commercial products and services can enter through connectors. Aeolus includes three.

* **Philips Hue**, with guided bridge pairing, light controls and editor snippets
* **TP-Link Kasa**, with LAN discovery, plug controls and energy data where supported
* **[Aeolus Remote](docs/reference/connectors.md#aeolus-remote)**, which reads a permitted endpoint on another installation and marks stale readings

A connector plugs its own discovery and action model into the same Aeolus device registry used by MQTT hardware. Start with the [**connector developer guide**](src/connectors/README.md) and [`src/connectors/_template`](src/connectors/_template/).

You can also [build a private connector](scripts/connector-sdk/README.md) into your own backend image without submitting it to Aeolus. Only use connector code you trust. It runs with the backend's privileges.

### Talking to a device on the LAN

If a weather station already serves its readings over HTTP, a project can ask it directly with `await http.get("http://192.168.1.42/status")`. An administrator enables [local HTTP](docs/reference/automations.md#local-http-for-automation-projects) in **Security → Automation networking**, adds the private IPv4 networks, ticks the saved, admin-controlled project and selects **Save changes**. That project can contact devices across the approved networks. There's no need to add every device separately.

What if the weather station has a little display and you want it to show the tank level? [Publish a read-only Project API](docs/reference/project-apis.md#try-a-tank-reading-without-hardware) and give the display a client key with access to that route. It can ask Aeolus for the reading without a dashboard login or the local HTTP switch.

## State, history and physical outcomes

Aeolus separates several kinds of information that are often collapsed into one generic state store.

**Automation state** belongs to one Automation Project and is shared between its Logic and UI.

**Shared State** holds durable current values that unrestricted automations intentionally share. If a puzzle sensor reports the same solved count ten times, the game master only needs to hear about the change.

**Automation Events** tell you that something happened. Two alarms on the same topic still count as two alarms. A project can declare the events it produces in `contracts/events.json`. In the editor, [connect another project to that source](docs/how-to/connect-automation-events.md) and approve the subscription.

**Collections** hold historical measurements, events, sessions, equipment readings, power data or command outcomes. Queries support time ranges, tags and basic aggregation. Historical Collections are optional and have explicit storage and retention limits.

The distinction is deliberate. A current value, an occurrence and a historical series answer different questions, and a store that treats them alike makes the wrong one convenient.

Physical commands also have more uncertainty than an ordinary function call. Where the integration supports it, Aeolus can distinguish between a command being requested, dispatched, acknowledged by a device and confirmed through observed state.

If I ask for 500 litres of water up at the header tank, hearing the pump click on is a promising start. I'd still like to know if there's any water coming out of the pipe.

Here's the part of [Water Management](demo/seed/projects/farm-water/logic/transfer.ts) that starts the simulated pump. By this point the project has checked the source reserve, the room left in the header tank and the available battery information.

```ts
const result = await devices.action(pump.id, "command", { payload: { on: true, litres } }, {
    tier: "observed",
    deviceId: flow.id,
    condition: { field: "litresPerMinute", op: "gt", value: 0 },
    timeoutMs: 5000,
    evidence: {
        intent: "Transfer " + litres + " L",
        observedLabel: "flow detected",
    },
});
state.set("lastCommand", devices.commandEvidence(result.commandId));
```

The command goes to `pump.id`. The reading comes from **a different device**, `flow.id`. The project checks `result.success` before announcing that the transfer has started. If it can't verify flow within five seconds, the operator sees a warning. The pump may still be running.

That first reading tells us water is moving. [The rest of the automation](demo/seed/projects/farm-water/logic/water-control.ts) tracks how much has gone through the meter and asks the pump to stop at the target. The stop command checks for zero flow. You can [see the evidence for a command](docs/media/command-evidence.webp) afterwards, or read about [what each result means](docs/reference/automations.md#command-result-model).

## Operations and deployment

When yesterday's automation worked and today's doesn't, open **History** on the project. [Compare the files and restore the earlier code](docs/how-to/manage-projects.md#restore-a-retained-version) as a new deployment. The current state, command records and published API stay in place. Restoring code can't undo a command.

Aeolus includes the tools to monitor, troubleshoot and maintain a deployed site.

* live health, logs and MQTT inspection
* connector status and action latency
* device state and automation execution history
* Prometheus compatible metrics
* optional built in metric history when the Data Store is enabled
* versioned database migrations with backups before upgrade
* health checks and repeatable Docker deployment

[Back up the secrets volume separately](docs/reference/operations.md#backups-and-upgrades) from the database. It contains the keyring needed to read stored credentials and the journal used to check machine access after a restore.

Security boundaries are explicit too. Backend Logic executes in fresh `isolated-vm` contexts with memory and execution limits. Custom UI runs in opaque origin sandboxed iframes. Authentication, user groups, dashboard permissions and MQTT credential modes are built into the local control plane.

Aeolus should still be deployed on a segmented or otherwise trusted network when it controls meaningful physical equipment. It is not a substitute for independent electrical, mechanical or certified safety protection.

## Architecture

At the highest level, equipment talks to one local Aeolus backend. The backend keeps local state and data, runs Automation Projects and routes commands. People use the dashboard to build and operate the system.

```mermaid
flowchart LR
    MQTT["Microcontrollers and MQTT devices"] <--> Broker["Mosquitto"]
    Broker <--> Core["Aeolus backend"]
    Products["Hue, Kasa and other services"] <--> Core
    Core <--> Storage[("SQLite")]
    Core <--> Interface["Dashboard and custom UI"]
```

The backend normalises incoming events, maintains the device registry, executes isolated Logic, persists state and data, and routes commands back to equipment. The React dashboard is both the development environment and the home of finished operator interfaces.

| Service | Default port | Responsibility |
|---|---:|---|
| `mosquitto-config-init` | not exposed | Initialises the broker configuration and exits |
| `aeolus-mosquitto` | `1883` | Local MQTT broker |
| `aeolus-mosquitto-reloader` | not exposed | Scoped sidecar for managed Mosquitto reloads |
| `aeolus-backend` | `3001` | API, WebSocket, connectors, registry, automations and storage |
| `aeolus-frontend` | `3000` | React dashboard served through nginx |

| Layer | Stack |
|---|---|
| Backend | Node.js 24, TypeScript, Express, SQLite, mqtt.js, `ws`, `isolated-vm`, pino, prom-client |
| Frontend | React 19, Vite, Zustand, Tailwind CSS, Monaco Editor, react-grid-layout |
| Infrastructure | Docker Compose, Eclipse Mosquitto, Linux host networking |

For the component level architecture, event flow, connector lifecycle, sandbox boundaries and command path, see the [**detailed architecture**](docs/WHY_AEOLUS.md#detailed-architecture).

## Project maturity

Aeolus is an **early alpha platform under active development**.

The core runtime, dashboard, Automation Project model, MQTT integration, connector framework, local data, migrations, authentication, code isolation and concurrent authoring protections are implemented. APIs and operating assumptions can still change while the project gains more deployment experience.

It is appropriate for development, supervised pilots and automation that is not safety critical, with independent physical safeguards. It is not a replacement for certified control systems, hardwired interlocks, motor protection, dry run protection, emergency stops or other safety equipment.

The present design is centred on a trusted single site deployment. Aeolus is not currently a fleet manager, hard real time control system or hostile multi tenant platform.

## Configuration

Runtime defaults come from [`src/config.ts`](src/config.ts). `docker-compose.yml` overrides a few values for the container deployment.

| Variable | Default | Purpose |
|---|---|---|
| `MQTT_BROKER_URL` | `mqtt://localhost:1883` | Broker used by the backend |
| `MQTT_TOPICS` | `#` | MQTT subscription filter |
| `MQTT_DISCOVERY_IGNORED_TOPIC_SUFFIXES` | `set,command,cmd,heartbeat,availability` | Topic leaf names excluded from automatic discovery |
| `PORT` / `API_PORT` | `3001` | Backend listener, set from `API_PORT` in Compose |
| `FRONTEND_PORT` | `3000` | Dashboard port on the same host |
| `CORS_ORIGINS` | empty | Additional exact browser origins for [custom dashboard addresses](docs/security/tokens-and-api.md#cors-and-rate-limits) |
| `AEOLUS_SECRETS_DIR` | `secrets` beside the database directory (`/app/secrets` in Compose) | Keyring and machine access journal |
| `DB_PATH` | `./data/aeolus.db` (`/app/data/aeolus.db` in Compose) | SQLite database path |
| `LOG_LEVEL` | `debug` (`info` in Compose) | Application logging level |
| `NODE_ENV` | `development` (`production` in Compose) | Runtime environment |
| `JWT_SECRET` | generated and stored encrypted in SQLite if absent | Access token signing secret |
| `METRICS_TOKEN` | unset | Bearer token for `/metrics`, which is closed until it is set |

See [`.env.example`](.env.example), [`frontend/.env.example`](frontend/.env.example) and [`docker-compose.yml`](docker-compose.yml) for deployment starting points.

## Documentation

The README is meant to explain the product and get a developer running. The deeper material lives in the documentation set.

| Document | Audience |
|---|---|
| [**Documentation map**](docs/README.md) | All guides and references, organised by task and audience |
| [**What Is Aeolus?**](docs/WHAT_IS_AEOLUS.md) | Anyone who wants the idea without the code |
| [**Why Aeolus?**](docs/WHY_AEOLUS.md) | Developers and technical reviewers evaluating the product and architecture |
| [**Guides**](docs/how-to/README.md) | Try your first project, trace a button press, [move a project or restore a version](docs/how-to/manage-projects.md) |
| [**Logic**](docs/reference/automations.md) and [**Custom UI SDK**](docs/reference/custom-ui-sdk.md) | Write an automation and its React panel |
| [**Project APIs**](docs/reference/project-apis.md) | Share selected readings with other software |
| [**Technical reference**](docs/reference/README.md) | Runtime, API, storage, dashboard and operations reference |
| [**Security reference**](docs/security/README.md) | Authentication, permissions, tokens and MQTT security |
| [**Microcontrollers**](docs/MICROCONTROLLERS.md) | ESP32 and Arduino MQTT integration |
| [**Production deployment**](docs/production-deployment.md) | Operational deployment guidance |
| [**Demo subsystem**](demo/README.md) | Showcase boundaries, seeding and operations |
| [**Testing**](docs/TESTING.md) | Test strategy, coverage and CI |
| [**Connector guide**](src/connectors/README.md) | Building a new integration |
| [**Roadmap**](docs/ROADMAP.md) | Current priorities and longer term directions |
| [**Changelog**](CHANGELOG.md) | Upgrade notes and changes to existing behaviour |
| [**Architecture decisions**](docs/adr/README.md) | The reasoning behind the design |
| [**Security policy**](SECURITY.md) | How to report a vulnerability |
| [**Contributing**](CONTRIBUTING.md) | Development workflow and pull requests |

## Roadmap

The near term focus is to prove the platform on real equipment, make the development and operating experience solid, and keep deployment easy to understand and recover.

You can already move an Automation Project between sites and publish read-only APIs. Next on the list are Modbus and energy equipment, better device provisioning and a look at what it would take to let external clients request actions safely.

See the complete [roadmap](docs/ROADMAP.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for repository setup, development workflow and pull request expectations. Connector contributions can begin with [`src/connectors/_template`](src/connectors/_template/) and the [connector developer guide](src/connectors/README.md).

## Licence

Aeolus is open source under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`). You may use, modify and redistribute Aeolus, including commercially, under the terms of that licence. If you modify the covered software and make that modified version available for users to interact with over a network, the AGPL requires those users to be offered the corresponding source code.

See [LICENSING.md](LICENSING.md) for the licensing model, third party software and possible alternative commercial terms.

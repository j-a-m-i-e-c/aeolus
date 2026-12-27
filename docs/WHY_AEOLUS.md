# Why Aeolus?

**Edge automation should feel like application development.** I want to be able to change the way a place works by editing a small piece of software, see what it did and have a way back if I got the change wrong.

[Plain English introduction](WHAT_IS_AEOLUS.md) · [Run the showcase](../README.md#explore-without-hardware) · [Detailed architecture](#detailed-architecture) · [Design decisions](adr/README.md)

## It started with a real place

I started Aeolus on a rural property. There were pumps, tanks, solar equipment, weather data, cameras, commercial devices and small controllers I could build myself. Each part was useful. Joining them together was the problem.

An ESP32 could tell me how much water I had. The solar system knew how much energy I could spare. The question I cared about was whether it made sense to pump water **now**. No single piece of equipment owned that decision.

I could write the first version in a script. The second version would need a screen. Sooner or later I'd want a record of why it ran, a way for somebody else to operate it, somewhere to store the readings and a way to change it without losing yesterday's working version. I'd need most of that again for the next job.

That's the part I wanted to build once.

## Start with the decision, then follow it back

Consider the [simulated water transfer](../demo/seed/projects/farm-water/). A developer can inspect three different parts of the same decision.

| Question | Where to look |
|---|---|
| What was the operator asking for? | [The React entry point](../demo/seed/projects/farm-water/ui/index.tsx) sends a named request for a 500 L transfer. |
| What was allowed to happen? | [The transfer function](../demo/seed/projects/farm-water/logic/transfer.ts) checks the reported conditions, caps the batch to available capacity and saves the meter's starting total. |
| What actually changed? | [The control loop](../demo/seed/projects/farm-water/logic/water-control.ts) compares the running total with the baseline. The command record captures the condition the system was waiting for and the evidence it received. |

![Command Evidence for a simulated transfer. The start request was dispatched over MQTT. A separate flow meter satisfied litresPerMinute greater than zero. The stop has its own record.](media/command-evidence.webp)

*Two commands from one simulated batch. Expand the start and you can see the actuator, observation device, condition, timing and execution ID. This command didn't require an acknowledgement.*

### How much can a green tick tell you?

The start in this example reached `OBSERVED` because the flow meter reported a positive rate within the confirmation window. That answers “did we see flow?” The [Logic](../demo/seed/projects/farm-water/logic/transfer.ts) gives it five seconds. It takes a change in the cumulative meter reading to estimate volume, a separate command to stop the pump and another observation to see zero flow. A leak downstream would need other evidence.

Where hardware only supports dispatch, the honest result is `DISPATCHED`. An acknowledgement can establish that the device replied. An observation establishes that a configured condition matched. The receiver knows when it saw a reading. Sensor sampling time and causation can still be uncertain. [Command semantics and timing](reference/automations.md#command-result-model) spell out these limits.

This changes how you write Logic. Inspect the result of `await devices.action(...)` before issuing a dependent command. A failed result can return control to your function. After a timeout, the first device may still act. Decide what evidence you need before allowing another attempt.

### Who owns the stop?

A tank report and a flow report can arrive together. Two runs can read the same final total before either records that a stop is in progress. During a showcase test that produced two stop requests for one batch.

In the example, **the flow meter update owns the target-volume stop**. Tank updates can still refresh the display. Manual stops, high water levels and low battery have their own reasons to stop. [The regression test](../src/automations/farm-water-transfer.test.ts) exercises those decisions separately. This is a useful constraint when designing another project. Give each transition a clear owner, and decide how to handle repeated or missing reports.

## Detailed architecture

The site is the unit of operation. One backend owns the device model, compiled projects, execution, data and access decisions. A browser is a client. A device can keep publishing and a scheduled project can keep running while every browser is closed.

```mermaid
flowchart TD
  A["MQTT devices"] <-->|"Readings and commands"| B["Local broker"]
  B <--> C["Aeolus backend"]
  D["Other equipment"] <-->|"Trusted connectors"| C
  C -->|"Events and schedules"| E["Project Logic"]
  E -->|"Actions and state"| C
  C <-->|"Local records"| F["SQLite"]
  C <-->|"HTTP and WebSocket"| G["Dashboard"]
  G <-->|"Scoped messages"| H["Project UI"]
  I["External reader"] -->|"Granted Project API"| C
```

*Logical boundaries. Logic runs in a V8 isolate inside the backend. Connectors run in that backend process too, with a much larger trust boundary. The [standard Compose stack](../docker-compose.yml) also initialises the broker configuration and runs a helper to reload it.*

### One project is small enough to understand

A project is one script automation with its own files. TypeScript modules hold site policy. A React entry point can show a purpose-built view alongside that policy. A [history collector](../demo/seed/projects/farm-water-history/) can omit the interface entirely. The dashboard lets an admin put several views on one tab.

The backend compiles the files and exposes a bounded set of APIs to Logic. The UI runs in a sandboxed iframe and asks the dashboard host for data and actions. In the [first example](../README.md#automation-projects), the button requests a run and the display reads back a value saved by the server. That extra round trip keeps an operator's intention distinct from the result.

You can debug a job by following its execution through the source version, logs, command records and device readings. Keeping the source and the screen together shortens the distance between seeing a bad decision and finding the line that made it.

### Choose which information should survive

| Information | Suitable home | Design consequence |
|---|---|---|
| A batch's initial meter total | Private project state | It survives individual runs. A new deployment must understand the value left by the previous one. |
| Available power used by several jobs | Shared Automation State | Agree on units, writer and freshness. The latest value alone cannot reconstruct a day. |
| A tank trend | A historical Collection | Choose a sample rate and retention policy independently of the control loop. Handle disabled storage and rejected writes. |
| A request to act | An event or a UI request | A subscription schedules work. The recipient's own result tells you whether it succeeded. |
| Why the pump was asked to run | Execution history and command evidence | Execution logs have their own retention setting. Command records have a separate lifetime. |

SQLite keeps commissioning and maintenance manageable on one host. A single file also means a single writer at a time. The host's storage, write load and backup discipline matter. If a record is essential, arrange to write it successfully before taking the action. A database transaction cannot put water back in a tank. See [Data and storage](reference/data-and-storage.md).

### Change a running site

1. **Save deliberately.** A save checks the revision the editor started from. If another person saved first, review the newer version. A private recovery draft and an active deployment serve different purposes.
2. **Inspect and restore.** The [deployment history](architecture/project-deployments.md#d3-as-built) shows the diff and the effects on the trigger and device roles. Restoring a retained version creates a new deployment. It keeps current readings, state and command records. It never replays the old commands. Check that older Logic understands today's state.
3. **Move the source.** [Package export and Library](reference/dashboard.md#library) let an admin inspect a project, install a separate disabled copy and bind its roles to local devices. Review the exact source and bindings before enabling. A role tells the project which device fills a job. It cannot confine everything trusted code could do.
4. **Connect projects explicitly.** A producer can [declare an event](how-to/connect-automation-events.md). An administrator of the same installation binds and approves the source for the subscription. A matching packet copied onto MQTT cannot grant that trust.

Publishing a [read-only Project API](reference/project-apis.md) is a separate decision. A client uses a key with route grants. Each authorised read runs the published handler against current data. An editor save or a source restore leaves that publication alone. Review what existing clients will see before republishing. A code change can leave the route and its grants intact.

### Plan for interruption

An isolate has resource limits. The [execution gate](../src/automations/execution-gate.ts) bounds pending work and can combine pending state updates. Independent sources can run concurrently. A local network can lose a message. Treat the last reading on a dashboard as evidence with an age.

On restart, an unfinished command is recorded as interrupted. Earlier evidence remains. The site might have lost power just before dispatch or just after the device acted. Automatically repeating a physical command in that situation would be a decision about the equipment. Aeolus leaves it to the operator or an explicitly designed recovery routine.

## Which boundaries are you willing to own?

**Local operation** buys independence from a cloud control service. It also leaves one site responsible for power, network access, backups, key material and updates. The [optional radar feed](../scripts/radar/README.md) illustrates the distinction. A local tank routine can run through an internet outage while radar stops updating.

**Extensibility** comes with different levels of trust. An admin can let selected projects use [HTTP on approved local networks](reference/automations.md#local-http-for-automation-projects). A [private connector](../scripts/connector-sdk/README.md) can implement a protocol without an upstream merge, but it runs with backend privileges. Review its code accordingly. Treat the machine, its admins and the local network as trusted. [Security model](security/README.md) covers the finer distinctions.

**Control over the interface** costs development time. If a vendor app or an existing home automation integration already does the whole job, start there. If the site needs deterministic timing or certified protection, keep that work in suitable controllers and interlocks. Aeolus earns its place when the logic spans equipment families, the operator needs a screen specific to the job and you expect both to evolve.

## What you can verify today

Aeolus is early alpha. The [showcase](../demo/README.md) makes decisions and their consequences inspectable with simulated equipment. The repository also includes [process interruption tests](../src/__integration__/f2-d2-activation-crash.integration.test.ts), [restore tests](../src/__integration__/f2-d3-restore-runtime.integration.test.ts) and a [browser exercise for approved events](../e2e/declared-events.spec.ts).

That evidence has limits. Validate the actual equipment, loss of communications, power recovery and restore procedures for your installation before depending on it. A past test on a particular board or release only describes that build.

[Try a project](../README.md#automation-projects) · [Architecture reference](reference/architecture.md) · [Engineering decisions](adr/README.md) · [Test strategy](TESTING.md) · [Roadmap](ROADMAP.md)

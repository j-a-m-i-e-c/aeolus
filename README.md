<p align="center">
  <img src="docs/media/logo.png" alt="" width="88" />
</p>

# Aeolus

**Build the application your site needs. Run it on your own network.**

Aeolus brings homemade sensors, commercial equipment and software services into one local application. Write TypeScript that responds to a reading, keep history in SQLite and build a React screen for the person doing the job. The server runs on your Linux machine. Local workflows can keep running without an internet connection or a cloud account.

[What is Aeolus?](docs/WHAT_IS_AEOLUS.md) · [Why build it?](docs/WHY_AEOLUS.md) · [Quick start](#quick-start) · [Build your first project](#automation-projects) · [Documentation](#documentation)

![The Agriculture dashboard during a simulated transfer, with live tank levels, flow, a stop control and the adjoining livestock panel](docs/media/agriculture.webp)

*Agriculture showcase. The simulation runs in fast-forward. The operator requested 500 L. The meter has counted 250 L so far. [Open the project source](demo/seed/projects/farm-water/).*

## Why Aeolus

“Can we move 500 litres up to the header tank?” sounds like a switch until you have to answer it. How much water can we spare? Is there room at the top? Did water actually start moving? If someone opens the dashboard tomorrow, how will they know what happened?

The [Water Management project](demo/seed/projects/farm-water/logic/transfer.ts) checks the source, destination and available battery information. It commands the pump and asks a **separate flow meter** for evidence. The [batch logic](demo/seed/projects/farm-water/logic/water-control.ts) uses the change in the meter total to decide when to stop. The [operator panel](demo/seed/projects/farm-water/ui/index.tsx) puts progress, controls and the reason for a refusal together.

You write that behaviour. Aeolus provides the device connections, event delivery, persistent state, live dashboard, accounts, command records and deployment history. The same tools can run a [stage cue desk](demo/seed/projects/stage-show-sequencer/) or collect readings in the background with no screen at all.

**Early alpha.** Built for development and supervised use on a trusted single site. Interfaces can change. The showcase demonstrates software behaviour with simulated equipment. Keep motor protection, emergency stops and other safety functions independent of Aeolus.

## Quick start

Use Linux with Git, Make, Docker Engine and Docker Compose. The backend uses host networking for LAN discovery. **Limit access to trusted people before startup.** The first person to complete setup becomes administrator. The bundled MQTT broker starts in Open mode.

```bash
git clone https://github.com/j-a-m-i-e-c/aeolus.git
cd aeolus
```

Choose one path per host.

### Explore without hardware

Use a **fresh, disposable Linux host or VM** with its own broker and storage. The simulator starts publishing retained readings before the seeder checks for existing data. Stopping it leaves data and projects behind.

```bash
make showcase
make showcase-seed USER=admin PASS=replace-with-a-unique-demo-password
```

Replace the example password before running the command. The seeder creates the first account on an empty installation. Open [the dashboard](http://localhost:3000), sign in as `admin` and open **Agriculture → Water Management**. Choose **Transfer 500 L**, then **Evidence → View proof**. Check what the meter reported for the start and stop separately. See the [showcase guide](demo/README.md) for setup and reset details.

### Start your own site

Run `make up`. Open [the dashboard](http://localhost:3000) on the host or use its LAN address on port 3000. [Create the first administrator](docs/how-to/first-run-setup.md) immediately. Choose the broker policy under **Security → MQTT** before connecting other clients. Then [add an MQTT device](docs/how-to/add-mqtt-device.md) or try the exercise below.

Using a fresh Raspberry Pi? Review the [installer](scripts/setup-pi.sh) before running it. It changes the hostname and Avahi configuration, can disable an active native Mosquitto service and updates an existing `~/aeolus` checkout. See the [Pi validation guide](docs/how-to/validate-on-raspberry-pi.md).

## Automation Projects

One Automation Project is one saved script automation. Its **Logic** runs on the server. Its optional **UI** runs in the dashboard. **Files** holds the source they use. Several projects can share a tab, and a project can run without a tab.

Try the round trip on an installation you administer. The exercise works without hardware or a configured Data Store. It sends no commands to devices.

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

4. Select **UI** to create `ui/index.tsx`. Replace its contents with this component.

<!-- example: reading ui/index.tsx -->
```tsx
export default function Panel(aeolus: CustomComponentProps) {
  const level = aeolus.read("level");
  return <button onClick={() => aeolus.fire("sample", { level: 42 })}>
    {level == null ? "Simulate a reading" : String(level) + "% (simulated)"}
  </button>;
}
```

5. Choose **Save Automation**. Press **Simulate a reading** in the pane. Expect **42% (simulated)**. Refresh the page. The value should still be there.

The button asks the server to run Logic. The label changes when the saved value comes back. If it stays unchanged, check the project's execution log and confirm you saved both files. Next, [pass a reading to another project](docs/how-to/connect-automation-events.md) or [publish a read-only endpoint](docs/reference/project-apis.md).

## Architecture

One site runs a Node.js backend, an MQTT broker and a web dashboard. SQLite holds local data. The browser can disconnect while the server continues processing device events and schedules. [Why Aeolus?](docs/WHY_AEOLUS.md#detailed-architecture) follows a command across these boundaries.

| If you want to… | Start here |
|---|---|
| Bring an ESP32 or Arduino | [Publish state and receive commands over MQTT](docs/MICROCONTROLLERS.md) |
| Connect commercial equipment or another site | [Connectors](docs/reference/connectors.md) include Kasa, Hue and Aeolus Remote. [Build a private connector](scripts/connector-sdk/README.md) without an upstream PR. It runs as trusted backend code. |
| Call a LAN device from Logic | An admin chooses [approved networks and individual projects](docs/reference/automations.md#local-http-for-automation-projects) under **Security → Automation networking**. |
| Let a device read a project's data | Publish a [Project API](docs/reference/project-apis.md) and grant the client access to specific routes. This is independent of outbound HTTP. |
| Reuse a project on another installation | [Export a package, install it disabled in Library and review local bindings before enabling](docs/reference/dashboard.md#library). |
| Investigate a change | Compare [deployment history](docs/architecture/project-deployments.md) with execution logs and command evidence. Restoring source cannot undo a physical action. |

## Documentation

- **Operate a site** — [Administration guides](docs/how-to/README.md), [security](docs/security/README.md), [private security reporting](SECURITY.md), [deployment](docs/production-deployment.md) and [operations](docs/reference/operations.md).
- **Develop a project** — [Logic](docs/reference/automations.md), [custom UI](docs/reference/custom-ui-sdk.md), [data and history](docs/reference/data-and-storage.md) and [API reference](docs/reference/api.md).
- **Evaluate or contribute** — [Architecture decisions](docs/adr/README.md), [testing](docs/TESTING.md), [CI runs](https://github.com/j-a-m-i-e-c/aeolus/actions), [roadmap](docs/ROADMAP.md), [changelog](CHANGELOG.md) and [contributing](CONTRIBUTING.md).

[Browse all documentation](docs/README.md)

## Licence

Aeolus is open source under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`). See [Licensing](LICENSING.md) for source availability obligations, third-party software and commercial terms.

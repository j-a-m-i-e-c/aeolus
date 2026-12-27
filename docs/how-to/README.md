# Get started with Aeolus

## See your first reading

1. **Choose the right environment.** [Try the showcase](../../README.md#explore-without-hardware) on a disposable host with its own broker and storage, or [start a site](../../README.md#start-your-own-site) and [claim the first account](first-run-setup.md). Use an administrator account for the exercises.
2. **Make one value appear.** [Build a small project](../../README.md#automation-projects). Click its button, check for **42% (simulated)** and refresh. The value comes from the project's saved state.
3. **Give the value a second use.** Try [a receiving panel with an approved event](connect-automation-events.md) or [a read-only API for a separate client](../reference/project-apis.md#try-a-tank-reading-without-hardware). These are separate exercises with their own example projects.

Have hardware already? Follow [Add an MQTT device](add-mqtt-device.md) and [the microcontroller guide](../MICROCONTROLLERS.md). Start with a reading. Check the device ID, units and time before adding a command.

## Trace a button press in an existing project

Once you've seen the [simulated transfer](../../README.md#explore-without-hardware), open **Agriculture → Water Management → Edit** as the showcase administrator. You can follow the whole decision without changing the project.

![Water Management editor with the MQTT trigger, Logic, UI, Endpoints, Events and Files controls, and the branch for operator requests](../media/water-editor.webp)

*The Logic entry point in the Agriculture simulator. The MQTT trigger at the top listens for sensor reports. The same project also receives button presses from its UI.*

1. Open **UI**. Find `transfer500` in [`ui/index.tsx`](../../demo/seed/projects/farm-water/ui/index.tsx). Pressing the button sends `transfer-500`.
2. Open **Logic**. In [`logic/index.ts`](../../demo/seed/projects/farm-water/logic/index.ts), the `ui/` branch sends the button event to `handleWaterOperatorEvent`. Sensor reports take the other path.
3. Open **Files** and select [`logic/water-control.ts`](../../demo/seed/projects/farm-water/logic/water-control.ts). Find `transfer-500` again. This is where the event becomes a request for a quantity of water.
4. Follow `startTransfer` into [`logic/transfer.ts`](../../demo/seed/projects/farm-water/logic/transfer.ts). Look for the pump ID and the separate meter ID. Which one does the project command? Which one reports flow?
5. Choose **Cancel** to return to the panel. Compare those two devices with **Evidence → View proof** for the start command. The pump is the target and the meter provides the observation.

## Connect in the right direction

| Goal | Where to start | If the request fails |
|---|---|---|
| Logic reads a local device | An admin opens [Security → Automation networking](../reference/automations.md#local-http-for-automation-projects), approves a network and selects the saved project. | For `status: 0`, inspect `body`. A permission refusal, timeout and invalid certificate need different fixes. |
| A device reads Aeolus | An admin [publishes an endpoint](../reference/project-apis.md#publishing-and-access-in-the-editor), issues a client key and grants the route. | Check [response meanings](../reference/project-apis.md#responses) before replacing a key. Outbound networking settings do not apply. |
| A browser signs into a dashboard | Use the built-in address or [configure another trusted browser origin](../security/tokens-and-api.md#cors-and-rate-limits). | For a session request refused with 403, compare the browser's scheme, host and port to the configured origins. |

## Manage a project

- [Move a project to another installation](manage-projects.md#move-a-project)
- [Restore an earlier deployment](manage-projects.md#restore-a-retained-version)
- [Understand what the UI can do](../reference/custom-ui-sdk.md)
- [Check what a device command achieved](../reference/automations.md#command-result-model)
- [Build a private connector](../../scripts/connector-sdk/README.md) and [validate a connector](../reference/connector-validation.md)

## Look after the site

- [Add a user](add-a-user.md), [set up groups and permissions](setup-groups-permissions.md) or [reset a password](reset-admin-password.md).
- [Configure MQTT security](../security/mqtt.md), [deploy with HTTPS](../production-deployment.md) and [troubleshoot access](../security/troubleshooting.md).
- [Validate on a Raspberry Pi](validate-on-raspberry-pi.md) or review [operations and recovery](../reference/operations.md).

[Documentation map](../README.md) · [Technical reference](../reference/README.md)

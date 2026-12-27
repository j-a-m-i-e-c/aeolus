# Known limitations and open questions

A tank can stop reporting without disappearing from the dashboard. A missing pump reading might mean the pump never ran, or that its controller hasn't reported back. This page collects cases like these where it helps to know what Aeolus does today.

For proposed work, see [open issues](https://github.com/j-a-m-i-e-c/aeolus/issues?q=is%3Aissue%20is%3Aopen). For release checks, see the [roadmap](ROADMAP.md). The [earlier review notes](https://github.com/j-a-m-i-e-c/aeolus/blob/3d6d309f408e694fd64b20d3ac9bf3d5cb69cccf/docs/BACKLOG.md) include closed findings and the original reasoning.

## Running a site

| Situation | What to expect |
| --- | --- |
| A device disappears from a bridge | A missed discovery can leave the device and its last known state in the registry. Use a [report timeout](reference/dashboard.md#device-reporting-timeouts) for devices that report regularly. An automatic removal policy would have to account for temporary outages. |
| A switch appears unchanged after an action | An explicit on or off action can leave the previous value on screen until the next report. Check [field provenance](reference/data-and-storage.md#device-state-provenance) and [command evidence](reference/automations.md#command-result-model) before deciding to try again. |
| The server restarts during a command | [Startup reconciliation](reference/automations.md#restart-semantics-no-physical-replay) records the interruption. It cannot establish the physical outcome and won't replay the command. |
| The MQTT state topic is just `pump` | Without an explicit command topic, [routing](../src/mqtt/command-routing.ts) replaces the last segment with `set`. For `pump` that produces `set`. For `pump/state` it produces `pump/set`. Check the preview before sending a command. |
| A Hue project requests a scene or colour loop | The bundled [Hue actions](../src/connectors/hue/index.ts) can request these operations, but the connector currently reports them as unsupported. |
| The disk fills faster than expected | The [history budget](reference/data-and-storage.md#retention-and-safeguards) estimates 200 bytes per record. Larger payloads can use more space. Shared State has its own limits. Monitor free disk space as well. |
| You remove a pane or delete a project | Removing its pane leaves the project intact. Explicit deletion removes the project and its private state. There is no undo. [Export a copy](how-to/manage-projects.md#move-a-project) for the source and keep [backups](reference/operations.md#backups-and-upgrades) for the site data. |

## Decisions still open

* **Project deletion.** Would an archive help operators recover mistakes? Decide how long to keep state and what to do with bindings and running work before changing deletion.
* **Custom UI.** Review a project's React code before sharing it, especially with an admin. When someone opens a panel, it can request device controls and MQTT publishes [under the viewer's account](adr/0005-opaque-origin-ui-sandbox.md). The viewer may have more access than the author. Choosing [Tab resources](reference/dashboard.md#tab-resources) only changes the view. A project-specific list of allowed actions remains an open question.
* **MQTT publishing.** Scoped Logic cannot publish arbitrary raw messages. A project-specific topic prefix remains an idea. See the [current permissions](security/permissions.md#automation-authoring-scope) before designing around it.

## Checks worth keeping visible

* **Broker access.** The [broker checks](security/mqtt.md) can confirm connectivity and regenerated credentials. Aeolus does not retain a removed device's original password for a second login attempt. [Earlier field testing](adr/0017-mqtt-security-modes.md) and a successful health probe answer different questions.
* **Hue pairing.** Before release, verify the [embedded bridge root certificate](../src/connectors/hue/hue-local-transport.ts) against Signify's published copy and exercise the connection on a real bridge. See the [connector guide](reference/connectors.md) for current and legacy pairing behaviour.
* **Reader access.** The [browser test](../e2e/reader-navigation.spec.ts) covers assigned tabs and admin controls. Extend this with a reader using allowed resources and being refused access to devices, projects and collections outside their grants.

For a shared public demo, follow the [dedicated demo setup](reference/operations.md#public-demo-deployment-hardened). Keep it separate from your live installation.

# Aeolus roadmap

Aeolus targets one trusted site. Start with [what you can use today](#available-today), then check the remaining work for the environment you plan to run.

## Available today

| Capability | What an operator or developer can do |
|---|---|
| [Automation Projects](../README.md#automation-projects) | Run TypeScript on the server, build a React panel, keep private and shared state, and record history in optional Collections. Existing form rules still run. |
| [Command evidence](reference/automations.md#command-result-model) | Inspect dispatch, acknowledgements and matching observations where supported. An interrupted command keeps its earlier evidence and is never replayed at startup. |
| [Portable projects](how-to/manage-projects.md#move-a-project) | Export source and requirements, inspect a package in Library, install it disabled, bind devices and review the source before enabling it. |
| [Deployment history](how-to/manage-projects.md#restore-a-retained-version) | Compare a retained version and restore its source as a new deployment. Current state, command records and the published API remain in place. |
| [Declared events](how-to/connect-automation-events.md) | Declare a payload schema, bind and approve an event source and receive local deliveries with verified provenance. Inspect bindings and delivery counts in the editor. |
| [Project APIs](reference/project-apis.md) | Publish a read-only endpoint from the editor, download its OpenAPI description and grant individual routes to a client. [Aeolus Remote](reference/connectors.md#aeolus-remote) reads a granted route from another installation. |
| [Local HTTP](reference/automations.md#local-http-for-automation-projects) | An admin approves private IPv4 networks once and chooses which saved projects can call devices there. |
| [Tab resources](reference/dashboard.md#tab-resources) | Choose the devices, projects and collections that belong together on a dashboard tab. An admin can compare that selection with actual access. Saving the list leaves permissions alone. |
| [Device reporting](reference/dashboard.md#device-reporting-timeouts) | Check the [origin and time](reference/data-and-storage.md#device-state-provenance) of each field and set an optional timeout to spot late reports in the dashboard and Logic. |
| [Device integration](reference/connectors.md) | Connect MQTT hardware, Hue, Kasa and Aeolus Remote. Build a [private connector](../scripts/connector-sdk/README.md) into a local image without an upstream merge. |

The [standard installation](reference/operations.md) includes a managed MQTT broker, local accounts and groups, SQLite migrations and checkpoints, logs, metrics and health views. See the [changelog](../CHANGELOG.md) for upgrade notes and [known limitations](BACKLOG.md) for cases to watch on a running site.

## Now

### Verify the release candidate

Keep previous measurements tied to their revisions. An automated test with simulated equipment and a field trial answer different questions.

* **Project lifecycle.** Package compilation was measured on a Pi 5 at `458406e`. Deployment activation and restore were validated on a Pi 5 at [their respective revisions](architecture/project-deployments.md#stage-boundaries).
* **Declared events.** The [load decision](architecture/application-events.md#decision-c4-accepted-and-closed-21-december-2026) accepted practical workloads with limited Pi measurements. The formal Pi load run remains unassessed. Record the separate [two-project browser and broker check](TESTING.md#declared-events-on-a-raspberry-pi) against the candidate.
* **Connectivity.** Record the [private connector and read-only multi-site checks](reference/connector-validation.md) separately. Keep hardware measurements distinct from emulation and from the [earlier Project API hardening run](architecture/project-apis-security-hardening.md#raspberry-pi-5-run).

### Prove Aeolus on real equipment

Turn the Koonorigan installation into a strong reference deployment using real sensors, water, energy and shed infrastructure.

Exercise the command path on the actual equipment. Compare the result recorded for a requested change with what the device did, including after a disconnect or restart. Document how the operator distinguishes a missing observation from a failed command.

### Improve first run and authoring

Follow the [first project](how-to/README.md) through to a live reading. Identify where a new operator needs extra steps for the device, a connector or the dashboard. Keep examples and screenshots aligned with those steps.

### Keep operations repeatable

Validate upgrades, migration checkpoints and restarts. Rehearse recovery from a genuine off-host backup, including the database, keyring and access journal. The [disposable recovery checks](TESTING.md) cover only part of that procedure.

Compare [runtime measurements](../scripts/bench/README.md#local-runtime-benchmark) on the same machine when changing busy paths. Follow the [load and failure checks](TESTING.md#load-and-failure-checks) with sustained workloads on the target hardware.

## Open product questions

These are ideas to test with a real project. The [issue tracker](https://github.com/j-a-m-i-e-c/aeolus/issues) has the details. None has a committed release date.

* **Writing an automation.** Could a [local assistant](https://github.com/j-a-m-i-e-c/aeolus/issues/19) help you write both the TypeScript Logic that controls a pump and the React panel that shows what happened? How would you [check a project in your own editor](https://github.com/j-a-m-i-e-c/aeolus/issues/23)?
* **Moving a project.** Which [setup defaults](https://github.com/j-a-m-i-e-c/aeolus/issues/404) would you want to keep when you take a working project to another site?
* **Connecting equipment.** Can we read useful [inverter telemetry over Modbus](https://github.com/j-a-m-i-e-c/aeolus/issues/140) with one Deye profile? What would a [Zigbee sensor](https://github.com/j-a-m-i-e-c/aeolus/issues/3) need beyond an MQTT gateway?
* **Sharing a site.** Which tasks would an [operator](https://github.com/j-a-m-i-e-c/aeolus/issues/143) need beyond today's user role? When should someone [review a newly discovered device](https://github.com/j-a-m-i-e-c/aeolus/issues/142)?
* **Working across sites.** What would you want to do that [Aeolus Remote can't do today](https://github.com/j-a-m-i-e-c/aeolus/issues/139)? Published Project APIs are read-only. A [request for write access](https://github.com/j-a-m-i-e-c/aeolus/issues/405) needs a concrete use case and a separate permissions review.

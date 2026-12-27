# Aeolus roadmap

Aeolus targets one trusted site. Start with [what you can use today](#available-today), then check the remaining work for the environment you plan to run.

## Available today

| Capability | What an operator or developer can do |
|---|---|
| [Automation Projects](../README.md#automation-projects) | Run TypeScript on the server, build a React panel, keep private and shared state, and record history in optional Collections. Existing form rules still run. |
| [Command evidence](reference/automations.md#command-result-model) | Inspect dispatch, acknowledgements and matching observations where supported. An interrupted command keeps its earlier evidence and is never replayed at startup. |
| [Portable projects](architecture/portable-automation-projects.md) | Export source and requirements, inspect a package in Library, install it disabled, bind devices and review the source before enabling it. |
| [Deployment history](architecture/project-deployments.md#d3-as-built) | Compare a retained version and restore its source as a new deployment. Current state, command records and the published API remain in place. |
| [Declared events](how-to/connect-automation-events.md) | Declare a payload schema, bind and approve an event source and receive local deliveries with verified provenance. Inspect bindings and delivery counts in the editor. |
| [Project APIs](reference/project-apis.md) | Publish a read-only endpoint from the editor, download its OpenAPI description and grant individual routes to a client. [Aeolus Remote](reference/connectors.md#aeolus-remote) reads a granted route from another installation. |
| [Local HTTP](reference/automations.md#local-http-for-automation-projects) | An admin approves private IPv4 networks once and chooses which saved projects can call devices there. |
| [Device reporting](reference/dashboard.md#device-reporting-timeouts) | Check the [origin and time](reference/data-and-storage.md#device-state-provenance) of each field and set an optional timeout to spot late reports in the dashboard and Logic. |
| [Device integration](reference/connectors.md) | Connect MQTT hardware, Hue, Kasa and Aeolus Remote. Build a [private connector](../scripts/connector-sdk/README.md) into a local image without an upstream merge. |

The [standard installation](reference/operations.md) includes a managed MQTT broker, local accounts and groups, SQLite migrations and checkpoints, logs, metrics and health views. See the [changelog](../CHANGELOG.md) for upgrade notes and the [backlog](BACKLOG.md) for narrower limitations.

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

## Next

### Modbus and distributed energy

Add a practical Modbus path for inverters, meters, VFDs, PLCs and building equipment.

A Deye or compatible energy integration is the likely first proving case. Read only telemetry should come before control writes.

### Possible write access through Project APIs

Consider carefully scoped write actions only after reviewing the authority they would give external clients. Any device command would need to go through the normal Command Service and record evidence. Today's published routes are read-only.

### Better device provisioning

Keep low friction discovery for development, while adding optional stricter operation:

* pending-device approval;
* allowlists;
* tags and groups;
* credential assignment;
* visible firmware and version metadata.

### Explore a power-user role

Investigate whether a middle tier between `user` and `admin` is worth its cost.

Today the two roles split cleanly into "governs the system" (admin) and "uses the system" (user). A power user would sit between them: elevated *operational and visibility* reach for building dashboards and automations, publishing more freely, removing private topic filters and gaining broader real time visibility, without any authority over *identity, access grants or MQTT credentials*, which must stay with admins so the tab boundary keeps meaning.

Points to weigh before committing:

* whether a fixed tier or per-group capability grants (e.g. manage layout, publish anywhere) fit a small, mostly trusted deployment better;
* the migration and middleware cost of a role hierarchy (`admin > power > user`) versus flat admin checks;
* keeping the single node, few users experience simple rather than modelling a permission system the deployments do not need.

### Load and failure testing

The [existing tests](TESTING.md#backend-integration-tests) cover bursts of sensor messages, broker disconnection, connector timeouts and storage pressure. Extend those checks with sustained workloads on the target hardware. Record resource use and how the site recovers from interrupted commands.

## Later

### Aeolus federation and multi-site systems

Allow independent Aeolus installations to cooperate without making a central service part of their runtime dependency. Each site should remain authoritative for its own devices, automations and safety behaviour.

A future federation layer can build on the same secure transport and capability model as Published APIs, but should remain a distinct Aeolus-to-Aeolus protocol rather than raw MQTT bridging or shared administrator credentials. Possible capabilities include:

* stable installation identity, health and version discovery;
* machine credentials with explicit cross-site capabilities rather than full admin authority;
* selective publication of current state, discrete events and callable operations;
* remote state caching with latest-value semantics while occurrence events retain their event semantics;
* cross-site commands that preserve causation and Command Evidence across both nodes;
* multiple-site views, diagnostics, backups and staged application deployment;
* graceful offline behaviour where loss of the WAN link removes coordination but never stops local control.

The intended model is federation, not one cloud controller owning every node. A pump station, shed, laboratory or remote instrument should continue operating correctly when every other Aeolus deployment is unreachable.

### More connectors and transports

Potential integrations include:

* Shelly and Tasmota;
* Zigbee through a local coordinator or zigbee2mqtt;
* Z-Wave;
* Art-Net, sACN or OLA for stage control;
* BLE and LoRa gateways;
* local camera and inference services.

New connectors should be driven by real deployments rather than connector count.

### Visual helpers alongside code

Improve flow views, trigger builders and reusable snippets without making a generated diagram the only editable source.

Code remains available for the cases that need it.

### Local inference

Treat local computer vision and small on device models as normal event sources.

Possible uses include workshop safety, wildlife observation, equipment monitoring and visual inspection. Inference should remain optional and should not redefine Aeolus as an AI product.

### High availability and larger deployments

Clustering, external queues and larger time series systems only make sense when installations exceed the current single node edge model.

The Raspberry Pi and small site experience should not be made worse to solve a scale problem that has not appeared.

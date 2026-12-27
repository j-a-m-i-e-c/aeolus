# What Is Aeolus?

> A plain English introduction for grant reviewers, designers and anyone else who wants to understand the idea without reading code. For the technical version, see [Why Aeolus?](./WHY_AEOLUS.md).

## In one sentence

**Aeolus brings your devices, data and automated tasks together in a private system that runs on site, even when the internet goes down.**

## The problem it addresses

Physical places increasingly contain “smart” equipment, but the equipment rarely behaves like one system.

Aeolus started on a rural property. A place like that might have solar equipment from one manufacturer, pumps controlled by relays, home-built tank sensors, a weather station with its own app and lights managed through another platform. A research vessel, theatre, workshop or greenhouse faces the same problem in a different costume.

Each product may work well on its own. The difficulty appears when the owner wants them to work together:

* show everything on one useful screen
* keep history in one place
* make decisions using several sources of information
* operate when the internet is unavailable
* avoid sending sensitive site data through several companies’ clouds
* create controls that match the actual job rather than a generic device menu
* understand whether a command was merely sent or the expected result actually occurred.

At that point the problem is no longer “buy a smart switch”. The place needs a small software system of its own.

Aeolus provides the shared foundation for that system.

## A practical example

Imagine a rural property with:

* a lower water tank and a header tank
* a transfer pump
* solar panels and a battery
* a flow meter
* weather and temperature sensors
* shed lighting and power monitoring.

Aeolus can collect the readings and present them in one local dashboard. It can then coordinate a workflow such as:

> When the header tank is low and there is enough stored energy, start a transfer cycle. Stop at the upper limit, keep a record and let the operator know if something does not behave as expected.

The operator does not need to study raw sensor messages. They see the information and controls made for this job: tank levels, available energy, pump state, recent flow and anything that needs attention.

The same system can still provide technical views for the person who built or maintains it.

![Water Management showing the shed catchment, transfer pump and header tank after a simulated batch](media/water-management.webp)

*Water Management in the [Agriculture showcase](../README.md#explore-without-hardware). The equipment is simulated. The transfer has finished, the header tank is at 75% and the flow meter has reported zero flow.*

## What Aeolus actually does

Aeolus sits between the equipment and the people operating the site. It collects readings, follows the rules you set, records what happened and puts the results and controls on a dashboard.

### It connects different equipment

Custom sensors and controllers can communicate through MQTT, a common lightweight messaging standard. Commercial products can be added through connectors that translate their own APIs into the same Aeolus device model.

Aeolus includes connectors for Philips Hue lighting and TP-Link Kasa devices. A developer can [add a connector of their own](../scripts/connector-sdk/README.md).

If your weather station already makes its readings available over HTTP on your local network, a project can ask it directly. An administrator [approves the network](reference/automations.md#local-http-for-automation-projects) once and chooses which projects can use it.

Two places can share a reading too. Say the farm and the packing shed each run Aeolus. The shed could [share its cool room temperature](reference/project-apis.md) with the farm. With [Aeolus Remote](reference/connectors.md#aeolus-remote), the grower can check that reading from the farm dashboard without having access to the shed’s controls.

### It runs automated decisions locally

Rules and workflows run on the computer installed at the site. An internet outage does not need to stop a water cycle, a stage cue, a local alarm or an instrument display.

External information can still be useful, such as a weather forecast or launch schedule. Those feeds need the internet to update. The site can keep running the jobs that use local information.

### It presents information in a form suited to the task

Aeolus is not limited to a standard list of device cards. A technical author can build a specific panel for a water system, greenhouse zone, CTD profiler, game-master console or stage cue stack.

That means the everyday user can see a clear operating screen without being exposed to the underlying complexity.

Some jobs don’t need a screen at all. On the [simulated research vessel](../demo/seed/tabs/research-vessel/index.mjs), one project lets you lower an instrument called a CTD profiler into the water and watch the readings change with depth. Another quietly records the measurements for later.

### It stores useful local history

Aeolus can retain device history, measurements, calculated values and automation results. This supports questions such as:

* How quickly is the tank falling?
* What did the CTD profiler measure at 80 metres?
* Which puzzle held up the last escape-room session?
* Did the gas reading rise before the ventilation fans changed speed?
* Which stage cue was active when an effect failed?

### It keeps useful evidence

Aeolus records state, events and automation activity so the operator can see what the system believed and what it did. A pump controller might confirm that it received the start command. A separate flow meter can tell you whether water was moving. If all Aeolus knows is that it sent the command, that’s what it records.

That extra confirmation is useful when available, but it is one feature of a much larger platform. The main goal is to make the whole site easier to understand, operate and change.

## What makes it different

### Local first ownership

Aeolus is intended to run on a small Linux computer at the site, such as a Raspberry Pi or other compact machine. You can close the browser and put your laptop away. The computer on site keeps running the automations.

The site keeps its operating logic and central application data locally. There is no mandatory Aeolus cloud account or subscription required for core operation.

This is valuable when:

* connectivity is unreliable
* privacy matters
* response time should not depend on the internet
* a vendor service may change, close or become expensive
* the system needs to remain useful for years.

### Built for custom requirements

Many automation products are designed to make common tasks easy. Aeolus is designed for the point where the requirement is unusual enough that someone needs to build the exact behaviour.

It trades mass market simplicity for flexibility. The author is expected to be a software developer, technical integrator or capable enthusiast. The person who uses the finished dashboard each day does not need to be a programmer.

### One platform for behaviour and interface

In Aeolus, an **Automation Project** can contain both the behaviour and the screen used to operate it.

A research-vessel CTD profiler might collect depth, temperature and salinity while presenting the cast through a custom scientific display. An escape-room sequencer might track puzzle progress, release locks and give the game master a timer and hint controls. A solar pump manager might combine levels, energy and manual overrides in one panel.

These are different applications, but they use the same platform underneath. The interface stays close to the behaviour it represents.

Projects can also [let each other know when something happens](how-to/connect-automation-events.md). In an escape room, for example, the puzzle project could announce that somebody has finally cracked the safe. The lighting project could take that as its cue to turn the room red. The person who wrote the puzzle doesn’t have to know a thing about the lighting rig.

### Designed as a platform, not one fixed appliance

Aeolus began with real rural infrastructure, but its building blocks are general. Devices produce events, automated applications make decisions, data is stored and operators use tailored interfaces.

Those same building blocks can serve many environments.

## Where it could be used

The [showcase](../demo/README.md) deliberately jumps between very different settings. Seven of them use simulated equipment.

* **rural property and agriculture:** tanks, troughs, pumps, fencing, weather and energy
* **research vessel:** water sampling at different depths, underwater vehicle readings and seawater instruments
* **underground mine:** gas monitoring, ventilation demand, personnel muster and dewatering
* **stage and show control:** lighting scenes, cue stacks, haze and operator controls
* **escape room:** puzzles, locks, hints, timers and game-master tools
* **off grid bunker:** generator fuel, air filtration, supplies and perimeter events
* **wildlife projects:** nest sensors, local camera detections and biodiversity records

Two more tabs use real public data. [Space](../demo/seed/projects/space/) follows the International Space Station and upcoming launches. Closer to home, [Northern Rivers](../demo/seed/projects/regional-conditions/) brings together river heights, rainfall and fire reports in northern New South Wales. Both rely on outside services for fresh readings.

The earlier [spacecraft simulation](reference/legacy-demo-tabs/spacecraft.mjs) is still in the archives. There’s quite a difference between tracking the space station and being allowed to fly it.

These examples show the range of the platform. They make no claim of certified hardware support for those industries.

## Who it is for

Aeolus has two kinds of user.

### The builder

The builder is likely to be:

* a software developer
* an IoT or automation integrator
* an engineer comfortable with software
* a technically capable owner building a system for their own site.

They connect devices, write the logic for the site and design the interface.

If you’ve spent a few weekends getting the watering system just right and a neighbour wants one, you can [give them a copy of the project](how-to/manage-projects.md#move-a-project). They can inspect it in their Library and install it switched off. They choose their own pump and sensors, check the settings and decide when to enable it.

If the clever improvement you made on Sunday turns out to be a terrible idea on Monday, you can [compare versions and bring back Saturday’s code](how-to/manage-projects.md#restore-a-retained-version). The weekend’s readings and command records stay put. So does any water you’ve already moved.

### The operator

The operator may simply need to:

* check the site
* respond to an alert
* change a target
* start or stop a process
* understand why an automatic decision occurred.

The operator can use a focused dashboard without seeing or editing code.

## What Aeolus is not

Aeolus is not a consumer appliance that works without configuration, and it is not a replacement for certified safety systems. It is a platform for developers building custom projects, and it still expects the real equipment to have the electrical, mechanical and emergency protection appropriate to the job.

It is also still an early alpha project intended for a trusted network at a single site. The core is working, but it has not yet earned the kind of field history that comes from hundreds of installations.

## What exists today

The current platform includes:

* a local dashboard with custom tabs and movable panes
* MQTT device ingestion and command publishing
* connectors for Philips Hue, TP-Link Kasa and Aeolus Remote
* automation defined in code with a built-in editor, project Library and version history
* optional custom interfaces for individual automations
* persistent state and local time series storage
* device history and operational metrics
* authentication, user groups and MQTT credential controls
* isolated execution for backend logic and custom frontend components
* versioned database upgrades with a local checkpoint before the database structure changes
* Docker and Raspberry Pi deployment.

[Try a small automation without hardware](../README.md#automation-projects) or [browse the projects in the showcase](../demo/seed/projects/README.md).

## Why it may matter

Many physical sites are too specialised for a mass market product but too small to justify commissioning a completely new software platform.

Today, a capable integrator may assemble MQTT, scripts, a dashboard, a database and several vendor APIs for each project. That can work, but the shared platform work is repeated and the result may be difficult to maintain.

Aeolus tries to make that middle ground reusable:

> Build the part that is unique to the place on top of a common local platform.

Aeolus is already [open source under the AGPL](../LICENSING.md). If that model proves useful to people beyond its original author, Aeolus could become

* an open source project with a community of people sharing what they build
* the foundation for bespoke integration work
* a platform used by small IoT integrators
* technology underneath a more focused rural, energy or automation product
* or simply a substantial demonstration of modern edge-platform engineering.

The right direction should come from real users and deployments, not from guessing in a README.

## The takeaway

Aeolus gives a physical place something closer to its own small software platform.

It connects equipment that was never designed to work together, keeps the important runtime on site, lets a developer build the exact behaviour the place needs and gives the operator an interface that makes sense for the job.

It began with pumps, tanks, solar and sensors on one rural property. The same building blocks can become a research instrument, a game-master console, a mine ventilation view or a stage cue system. That is the larger idea: one local foundation that can be shaped around many different parts of the physical world.

And when the zombie apocalypse finally arrives and the internet goes dark, every smart home on the street that depends on cloud access becomes a very expensive collection of switches that no longer switch. Meanwhile, down in the bunker, Aeolus is still tracking the generator fuel, cycling the air filter, counting the tins of beans and lighting the perimeter when something shuffles past. It does not need the cloud. It never did.

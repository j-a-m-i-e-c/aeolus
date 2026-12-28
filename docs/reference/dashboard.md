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

Choose **System → MQTT tools** for the site feed, topic privacy and manual publishing. Typing a topic containing a slash in device search offers a shortcut to the same blank form. Opening it sends nothing. Existing broker permissions still apply. On a custom tab the MQTT Inspector pane is read-only. Its saved topic pattern filters the displayed messages only.

### Connectors

The Connectors area lists available and configured connector instances. It provides setup flows, status, retry, configuration editing and integration-specific actions such as Hue light search. A stored secret is shown only as `********`; leaving it unchanged keeps it. Standing warnings (such as plain HTTP for Aeolus Remote) and the reason for a refused configuration are shown on the card. Aeolus Remote may have several instances, one per remote route.

For Hue, admins can use **Manage bridge lights** on the active connector to search, rename and remove lights. These changes affect every tab. The Hue Lights pane keeps day-to-day controls. A saved Connectors pane points to the setup page.

### Data

The Data area includes:

- **Collections** — optional historical records, with retention, limits and export. The
  landing tab, and the reason most operators open the page.
- **Shared Automation State** — durable current values automations share with each other.
  Always browseable; needs no setup.
- **Storage Settings** — configuration for historical accumulation.
- **Device History** — admins can review and clear recorded device snapshots for one device or all devices, even with Collections off. Deletion affects all time ranges across tabs. Use a State History pane for everyday viewing.

Disabling recording leaves existing Collections and Shared Automation State in
place. Authorised clients can still read stored history. A Logic run started
while recording is off has no `db` binding. See [Data and storage](data-and-storage.md).

### Automations

Automation authoring is code-only. One panel creates and edits an automation, covering:

- trigger selection;
- free-form Logic editor;
- optional custom UI editor;
- an **Events** view of the project's declared events;
- an **Endpoints** view for admins of saved projects outside the public demo
  to publish [read-only APIs](project-apis.md) and manage access;
- snippets and type declarations;
- execution history;
- manual fire and enable controls.

There is no automation-level acknowledgement setting. A single automation may command many devices with different acknowledgement capabilities, so one level spanning the whole automation could only ever be an aspiration that the command boundary clamped per device. The required level is stated per command in Logic — `devices.action(id, type, params, { tier })` — or omitted, in which case each device independently resolves to the strongest level it can actually prove. See [Automations](automations.md) for the command result model.

The **Events** view, beside Logic and UI, is there for every author. It shows what the project's [`contracts/events.json`](automations.md#declared-events-contractseventsjson) declares, checked by the parser a save uses through [`POST /api/event-contracts/inspect`](api.md#checking-event-contracts) once typing pauses:

- each published event with its version, payload fields and the start of its contract digest;
- whether the project is strict;
- each subscription alias and the event it names.

Errors are listed with their line and column, and **Show** opens the file at that position. The check starts when the editor loads a project with this file. Its last valid result supplies TypeScript completions for `events.emit` in Logic and alias hints on `context.event` for events triggers. While the draft has errors, the view keeps showing the last version that had none. Results belong to one project and are cleared when the file is removed. A project without the file is offered one that publishes and subscribes to nothing, so saving it changes no behaviour. In the public demo the check is refused, and the view says it is not checked.

Package inspection, Library details and export show published names, versions and subscription aliases from saved source. Installation lists the aliases as unbound. Each installation needs its own approvals. See [Connect two automations](../how-to/connect-automation-events.md).

**Bindings (admin)** appears inside **Events** for saved automations outside the public demo. Open the automation that receives the event. The list shows each alias on the active deployment, its status and reason, the approved digest and delivery and drop counts since the backend started.

1. Choose a producer for the alias and bind it. The subscription stays pending until you approve it. Rebinding an approved alias asks for confirmation and ends its approval.
2. Review the producer's schema and full contract digest before approving. If the contract changes during review, check the replacement before approving again.
3. To stop delivery, choose **Withdraw** and confirm. If another admin changed the subscription first, the view reloads their change. Review it before trying again.

Bindings affect the active deployment immediately. Saving the draft is a separate action. The view compares draft and active declarations and warns when changing a published contract would invalidate approvals. It cannot list the affected consumers. See the [event subscription API](api.md#event-subscriptions-admin-only).

Form rules are runtime-only. Existing `rule_type = 'form'` automations continue to load, run, toggle and delete, but the dashboard no longer authors them; the Logic editor is the single authoring surface.

Each script automation in the list has an **Export package** action. It sets the package identity, version and declared device roles first when none are set (saving them advances the project revision), then downloads `<id>-<version>.aeolus-project.json` for exactly the revision shown. An automation installed from the Library is marked **imported**. Enabling any automation that carries package metadata, from the list, the automation pane or the schedule viewer, opens the activation screen instead of toggling it. Disabling is always direct. See [Portable Automation Projects](../architecture/portable-automation-projects.md).

### Library

Admins see a **Library** page (`/library`; not in the public demo). Importing a package file inspects it first: format, checksums, the compile check, what it declares (trigger, device roles, connectors, a Project API) and which local devices could fill each role. Nothing is stored until **Add to Library**, and nothing in the Library runs. An entry opens read-only, file by file, and can be removed without affecting automations installed from it.

**Install** creates a new, disabled automation from an entry. The package's trigger is only a starting point to review for this site. Each role gets a device picker of suitable local devices; a required role may be left unbound, which the form says will block enabling.

After installation, use **Review and enable…** to check that copy.
Installing a project with UI source does not place it on a tab. **New Automation**
starts a separate project. There is currently no dashboard picker for an
existing installation. A layout managed through the API can reference its
existing automation ID. Check the tab's permissions before exposing its UI.

If the install response is lost, open the entry and choose **Check installation**. This reads the server’s result without submitting the form again. If no result is visible yet, check Automations before choosing **Prepare another installation**. A new copy has its own ID and starts disabled.

Tabs in the same browser profile share one submission ID and a confirmation flag per site, account and Library entry. A stale form stops if another tab has already submitted it. The dashboard needs IndexedDB to claim an installation and sends nothing if it cannot store the claim. Clearing site data, using another browser profile or switching sites removes this coordination. The dashboard never retries an install automatically.

### Activation screen

Enabling an installed project is a separate screen. It shows:

- the server's trust notice, verbatim;
- the package and the digest of the document it was installed from, worded as original provenance: later edits are not checked against it;
- each role's binding and readiness, with a picker to bind or rebind (saving advances the revision), and the note that a binding selects hardware but does not limit what an admin-authored project can do;
- on request, the source of exactly the revision under review. It is fetched again when that revision changes, and withheld, with a prompt to reload the review, if the server already holds a different revision.

**Enable project** stays disabled until every required role is usable, the bindings are saved, and the confirmation checkbox is ticked. It sends the reviewed revision as `If-Match`. If the project changed after review, or a role stopped being usable, nothing is enabled: the screen reloads the review, shows why, and asks for confirmation again.

**Disabling an automation** stops new Logic runs and drops queued requests.
A running execution can finish. A pane already linked to the automation can
keep showing its UI. Direct controls such as `aeolus.control` use the operator’s
own permissions and can still send commands. If the aim is to remove device
access, review the user’s [permissions](../security/permissions.md) separately.

### Users and MQTT security

Admin pages manage:

- users;
- groups and tab assignments;
- broker security level controls;
- shared credentials;
- per-device MQTT credentials;
- approved local HTTP networks and project permissions under **Automation networking**.

The default Compose stack provides the shared Mosquitto files and reload sidecar without a Docker socket. Open, Shared Password and Per-Device can all be managed directly from the dashboard with no provisioning feature flags. See [MQTT security](../security/mqtt.md).

### Machine access warning

While Project API access is suspended (after a restored database, a replaced keyring or a damaged record of revocations), admins see a red banner on every page. **Review** opens the recovery view, which is also shown first in every project's Endpoints section. It gives the cause, what callers get (`503`) and how many API keys, route grants and event subscription approvals recovery will remove, and needs explicit confirmation, plus a second one when the record of revocations must be replaced. Afterwards it reports the actual counts. Issue replacement keys, grant the routes again and update clients. To resume approved events, open **Events → Bindings** on the receiving project, choose **Bind again**, then **Review and approve**. Non-admins and public-demo sessions never see it. See [Machine access after a restore](operations.md#machine-access-after-a-restore).

## Modular dashboard

Custom tabs contain draggable and resizable panes. Layout is persisted through `/api/layout`.

**Pane settings** only saves the fields shown in the form. If a pane has no editable settings, choose **Close**. This leaves the linked project or trigger in place.

If a save fails, the dashboard keeps your edits in the current browser tab across reconnects. **Retry save** uses the revision you started from. If someone else saved a newer layout, **Reload latest layout** discards your unsaved edits and loads theirs. Refreshing or closing the tab also loses unsaved layout changes.

In device details, each value shows its [origin and timing](data-and-storage.md#device-state-provenance) when available. **Last registry update** can include a local preview. A retained MQTT message may have been measured long before Aeolus received it. Check command history for acknowledgement.

Common pane types include:

- device and sensor views;
- automation;
- trigger button (administrators only);
- activity and event feeds;
- state history;
- metrics;
- data collection (a live view of one Data Store collection);
- connector-specific controls;
- custom automation UI.

A named trigger can start automations on other tabs. Only an administrator can fire it, even when a user has interaction or write access to this tab. Other users see a disabled button with an explanation.

Pinned platform pages are separate from user-created tabs. A System Stats pane shows the selected diagnostics. Manage retention, releases and logs from System.

### Tab resources

Open **System → Site inventory** as an admin to find background jobs, devices and collections, including projects without a pane. Choose **Open all projects** to inspect or edit an unplaced project. An owner determines where scoped Logic gets its permissions. A home tells people where the project belongs. The same project can appear on several tabs.

On a saved custom tab, open **Tab resources** to choose the devices, projects and collections that belong together. A saved empty selection is different from resetting it. Reset restores the previous display behaviour and is required before deleting the tab. Check permissions before removing a pane. Existing pane-based access rules still apply.

#### Finding work on a tab

Suppose you have a header tank on Water and want to see it on Overview too. In **Water → Tab resources**, tick the tank, the transfer project and the collection that holds the measurements. Choose **Save resources**. On Overview, select just the tank. Both tabs now show the same device. Its history stays in one place and the transfer still runs once.

* **Search devices**, **Ctrl+K** and **Cmd+K** use the current selection. On a pinned page, or before anyone saves a list for this tab, search covers all the devices you can read. An intentionally empty list stays empty.
* The sensor, Hue, Kasa and device history views draw from those devices. **Projects**, **Schedules**, **Activity**, **Device history** and **Collections** let you inspect related work without adding panes. If the tab already has a projects, schedules, activity or history pane, use that pane. Linked collections keep their original identity even if someone later reuses a name.
* A project can run without a pane. When you create one from the projects list, check **Just created** and ask an admin to link it in **Tab resources**. Saving the project can start it straight away. An admin still creates site-wide Logic. A member creating scoped Logic needs write access here and this tab becomes its owner.
* Existing custom project interfaces still receive their usual inputs. Site diagnostics, MQTT traffic and trigger destinations keep their existing scope. Changing a tab selection does not restrict code, duplicate timers or affect clients using a published API.

#### Reading warnings

The tank controller can keep sending battery updates after its level sensor stops. To watch the level on Water, open **Tab resources**, select the tank, then choose the level under **Reading warnings**. Select **Add warning**, choose a time in minutes or seconds and **Save resources**. Warnings start off. Adding one suggests two minutes. Use **Readings** on the tab to see values and ages.

If the level arrived at 10:00 and the battery at 10:10, the level is eleven minutes old at 10:11. Water can warn after two minutes while Overview stays quiet for thirty. Aeolus uses the sample time when available and otherwise labels the time it received or fetched the reading. A retained message, a command preview or a value of unknown origin cannot confirm freshness. Warnings never fire automations.

#### Reviewing access

An admin can open **System → Site inventory → Compare access by tab**. Choose a tab to see what could change if its saved list replaced the existing pane rules. Check project owners and device bindings, especially a background job or a project shared across tabs. The comparison preserves owners and flags known connections. Only reading the Logic can reveal some dependencies.

This is a preview. Saving a selection grants no permission. An existing pane can still affect access when you change or remove it. Check **Security** for group assignments, since another tab can give someone access to the same resource.

### Device reporting timeouts

For a site-wide timeout, open **System** and choose **Search devices**, or press **Ctrl+K** or **Cmd+K** there. Select a device and look under **Live reports**. You can see how long ago Aeolus received a live report even when the timeout is off. An admin can choose **Edit timeout**, enter whole seconds and choose **Save timeout**. To disable it, choose **Edit timeout → Turn off timeout**.

For a tank sensor that reports every minute, try `300` seconds. Leave the timeout off for a switch that only reports when it changes. All devices start with the timeout off.

| Status | What it means |
|---|---|
| No report yet | Aeolus has no recorded live report. This includes older installations until a new report arrives. |
| Reporting | The latest live report arrived within the configured timeout. |
| Overdue | The timeout has elapsed. The last reading stays visible. Check the sensor and its connection before relying on that value. |

The dashboard uses the browser clock for the live age. Logic uses the Aeolus host clock. Keep the two clocks in sync, especially on sites without internet access.

A new live report clears **Overdue** even if the value stays the same. Reopening the dashboard, a retained MQTT replay and a local preview leave the clock alone. A device can still have power when a report is late. For Aeolus Remote, check the source time as well. A successful fetch can return an old measurement.

### Metrics History

The one-hour view plots live rates and gauges. Longer ranges plot completed windows. HTTP requests and automation runs are counts per window. Expand a chart to read timestamps, values and sampling coverage. Blank intervals have no plotted observation. A measured zero is a reading.

A partial window is missing observations or counter information. Older rows without coverage metadata show unknown coverage. On restart Aeolus calculates summaries from retained samples before startup cleanup can remove them. Already stored summaries stay unchanged. Expired observations cannot be recovered.

### Editing and device history

The automation pane checks that the project and the displayed rule have the same ID and revision. If another editor changed the rule, the pane refreshes its metadata. Select **Edit** again to open the new revision.

Device history shows the selected 15 minutes, hour, six hours or day up to
the last refresh. The chart keeps that time scale even when readings cover
only part of it. The snapshot count and times describe the retained readings.
The default storage limit is 100 snapshots per device. The pane displays up to
the latest 500 in the interval and flags when earlier readings may be omitted.
Changing devices or intervals clears the previous plot. Hover near a point
to see only values recorded at that time. Clearing a device’s history still
removes its entire history across all intervals.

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

The dashboard keeps up to six custom panels live to limit memory use. Opening a seventh pauses the least recently used display and releases its iframe. This leaves the automation itself unchanged. The display stays paused until you select **Resume panel**, even if another panel closes. Resuming reloads the UI with current data and permissions, so unsaved inputs held only in the iframe are lost. If all six slots are occupied, another display pauses.

**Deployment history.** A script automation's pane has a **History** button. It opens every [retained version](data-and-storage.md#history-retention) of the automation, with its origin, note and pin, and shows which one is active. Reviewing an earlier version shows what restoring it would change and keep: compile problems, running executions, the trigger choice, roles and bindings, the published API, and a line diff of each changed file. From there the operator can restore it with a note. When the active source is not running, the pane says so and links to the history. See [Project deployment history](../architecture/project-deployments.md#d3-as-built).

Restoring source creates a new deployment of the **same** project. Review
the trigger choice and current role bindings. A restore leaves site data,
command history, the published API and the project's [local HTTP permission](automations.md#local-http-for-automation-projects)
in place. A fresh Library install has a different ID and starts without local
HTTP permission. Review access under **Security → Automation networking**.

A mounted UI belongs to one deployment generation, the one its Logic runs. The automation pane loads the module for the `activeGeneration` the automation list reports, and remounts the frame with a fresh error boundary when another generation becomes active. If the generation changes between reading the list and loading the module, the server answers `409` and the pane shows "This automation's UI has changed. Reload to show the current version." until its next refresh.

## Pane registration

Define labels, categories, sizes and default settings in `frontend/src/lib/pane-metadata.ts`. Map the pane type to its component in `frontend/src/lib/pane-registry.ts`. The dashboard store and picker can read defaults without loading renderers.

Connector-specific panes are frontend code and must be registered separately from the backend connector module.

## Design system

Use [BRANDING.md](../BRANDING.md) for the current colour, typography, spacing and motion rules.

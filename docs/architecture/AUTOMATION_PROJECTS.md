# Automation Projects

Aeolus code automations are authored as bounded multi-file **Automation Projects**. This is the normal authoring model, not an optional advanced mode: a simple automation can remain one Logic file, while larger automations can add UI and local modules without becoming separate services.

```text
Automation Project
├── logic/
│   ├── index.ts       # backend entrypoint
│   └── helpers.ts     # optional local module
├── ui/
│   └── index.tsx      # optional React entrypoint
└── shared/
    └── constants.ts   # optional shared source
          ↓
  in-memory esbuild bundle
          ↓
 isolated Logic / opaque-origin UI runtimes
```

### API endpoints and `lib/`

A project can also declare read-only HTTP endpoints for other programs, including another
Aeolus installation ([ADR-0027](../adr/0027-project-apis.md)). That uses two more
conventional folders:

- `api/routes.json` declares the endpoints, as data, never code. `api/handlers.ts` exports
  the handler each route names. A project without `api/routes.json` is unaffected, even if it
  has other files under `api/`.
- `lib/` holds modules that both Logic and API handlers may import.

API handlers may import only from `api/` and `lib/`, never `logic/`, `ui/` or `shared/`.
This is checked across the whole import graph when the project is saved. Existing projects
keep their `shared/` folder as before; move a module to `lib/` only if an API handler needs
it. Importing a module still runs its top-level code, so handlers run in their own sandbox
with read-only access to the automation's state and nothing else.

These folders hold reusable **source code**. Shared Automation State (`shared.get`/`set`) is
unrelated: it is runtime data shared between automations, and API handlers cannot reach it.

Saving validates the draft. An admin publishes a snapshot from the editor’s
**Endpoints** view. Later source edits leave that snapshot in place until a
separate publish or withdrawal. Handlers still read current project state,
so responses can change while published code stays the same. Review
[access and route grants](../reference/project-apis.md) before republishing.

## Authoring model

Give the project a name and select **MQTT Topic**, **Shared State**,
**Schedule**, **Events** or **None**. An enabled project can also receive
manual requests from its own UI. See [Triggers](../reference/automations.md#triggers).

**Logic** opens first. Choose **UI** to add or edit a React panel, and
**Files** to work with local modules. **Insert**, **API** and **Format**
are tools for the current editor. The **Events** view inspects declarations
in `contracts/events.json`. For saved projects outside the public demo, admins
also have **Events → Bindings** for subscriptions and **Endpoints** for
publishing read-only [Project APIs](../reference/project-apis.md).

### Readable orchestration entry points

Treat `logic/index.ts` and `ui/index.tsx` as the project's **composition roots**, not as implementation buckets and not as empty forwarding shims. A reader should be able to open either tab and understand the shape of that side of the automation without first opening Files.

A useful mental model is:

- **Logic answers “How does this automation think?”** Keep trigger routing, the important policy sequence and calls to meaningful domain operations visible. Move device lookup plumbing, command/acknowledgement mechanics, detailed calculations, persistence and demo fixtures into focused modules.
- **UI answers “How does this automation present itself?”** Keep state selection, important operator intents and high-level component composition visible. Move large JSX trees, SVGs, charts, styling, animation maths and reusable hooks/components into focused modules.
- **Files answers “How is all of that implemented?”** Complexity is not hidden; it is organised and named.

For the seeded showcase, entry points will commonly land around 10–50 lines and can be somewhat longer when the orchestration genuinely reads better that way. That is guidance, not a runtime limit or a line-count contest. A clear 60-line control flow is better than a six-line shim that tells the reader nothing. Likewise, a genuinely tiny user automation may remain in one file.

A larger project should read more like this:

```text
water-management/
├── logic/
│   ├── index.ts          # trigger routing + main control flow
│   ├── water-control.ts  # telemetry/policy implementation
│   ├── transfer.ts       # verified transfer commands
│   └── distribution.ts   # downstream policy
└── ui/
    ├── index.tsx                  # state + actions + composition
    ├── WaterManagementDashboard.tsx
    ├── WaterSchematic.tsx
    └── hooks.ts
```

New projects use one canonical scaffold everywhere:

```ts
// logic/index.ts
export default async function run(context: EventContext) {
  log.info(`Event: ${context.topic}`);
  state.set("lastEvent", { topic: context.topic, at: Date.now() });
}
```

`EventContext` and the other sandbox APIs are supplied by Aeolus' public editor type declarations.

## Logic entrypoint and completion

The preferred entrypoint is a default-exported function. The project compiler registers that function with Aeolus' internal completion wrapper, so host-mediated device commands are tracked before the sandbox execution resolves.

Pre-release projects that already contain an explicit `automation({...})` registration are also accepted. This is compatibility for authored source, not a separate editor or storage model. The helper supports `continueOnFailure` for deliberately non-fail-fast action sequences.

## Source model

The API accepts a bounded virtual source tree:

```ts
interface AutomationProject {
  logicEntry?: string;       // defaults to logic/index.ts
  uiEntry?: string | null;   // defaults to ui/index.tsx when present
  files: Array<{
    path: string;
    content: string;
  }>;
}
```

Project paths are relative. A project is limited to 64 source files, 128 KiB per file and 512 KiB total authored source. Supported source extensions are `.ts`, `.tsx`, `.js`, `.jsx` and `.json`.

## Import boundary

Logic and UI may import files inside the same project using relative imports. Imports cannot escape the project root. Arbitrary npm packages, Node built-ins, filesystem access and runtime module loading are not introduced by Automation Projects.

The UI sandbox supplies `react`, `react-dom`, `react/jsx-runtime` and
[`@aeolus/ui`](../reference/automations.md#styling-a-custom-ui). Use the
[component SDK](../reference/custom-ui-sdk.md) for state, requests and direct controls.

## Compilation, persistence and migration

`src/automations/automation-project.ts` validates and bundles the project entirely in memory. The authored tree is persisted in `automation_projects` / `automation_project_files`.

`automation_rules.script_source`, `compiled_js`, `ui_source` and `compiled_ui` remain a runtime projection used by the execution engine and upgrade compatibility. They are not a second authoring source of truth for new code automations.

Migration 016 promotes pre-Project script rows into a project containing `logic/index.ts` and optional `ui/index.tsx`. The read path can also project an unpromoted historical row so an interrupted/partial upgrade does not make old Logic inaccessible. New script create/update flows use Automation Projects.

## Security boundary

Multi-file authoring does not widen runtime privileges. Logic is bundled and executed in a fresh `isolated-vm` context; UI is bundled and loaded into the existing opaque-origin iframe. Relative project imports are resolved at save time and do not become runtime filesystem or package access.

## Public demo

Seeded showcase automations use the same Automation Project model as normal authoring. Every seeded project keeps its visible Logic and UI entry files readable as orchestration/composition roots and moves lower-level domain/visual implementation into named project files. This is a showcase convention enforced by regression tests, not a special runtime mode. Shared demo source is read-only. “Try a New Automation” creates a browser-local Project draft; the public demo does not persist arbitrary visitor source into the shared backend.

## Demo source

Demo manifests under `demo/seed/tabs/` contain metadata and project references. Current authored demo source lives under `demo/seed/projects/<project>/`. Files under `docs/reference/legacy-demo-tabs/` are historical snapshots only and must not be used as current authoring examples.

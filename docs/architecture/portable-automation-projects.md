# Portable Automation Projects (F1)

Status: **checkpoint 1: design reconciliation and package codec.** The codec (`src/project-package/package-codec.ts`) is implemented and tested. Nothing else is built yet: no migration, route, runtime or editor change. Checkpoint 2 below needs approval first.

Roadmap: "Reusable Aeolus applications" ([ROADMAP](../ROADMAP.md)), issue #141, and the backlog item "Export and import individual automations".

## Goal

An author exports a multi-file Automation Project, including its Logic, UI, API source and metadata, as one file. Another installation imports it, sees what it needs, maps its own devices to the package's roles, and enables it explicitly.

Importing never enables an automation, starts a trigger, runs user code, sends a command, publishes MQTT, publishes an API or grants anything.

## Inputs reconciled

- **The blueprint.** `AEOLUS_FIVE_PLATFORM_FEATURES_ENGINEERING_BLUEPRINT_2026-11-23.md` is not in the repository or the workspace, so this document could not be checked against it line by line. The design below follows the brief's nine boundaries, #141, the roadmap and backlog items, and the Feature 05 spec. That spec says a package may name `aeolus-remote` as a dependency but never copies remote keys, grants, endpoints or peer links. Where the blueprint differs, the merged code wins, as agreed.
- **The merged code.** Automation Projects (`src/automations/automation-project.ts`, migrations 015 and 016), automation routes (`src/api/routes/automation.routes.ts`), Project APIs (`src/project-api/`, migrations 021 and 022), the access journal (023) and the sandbox globals (`src/automations/sandbox-types.d.ts`).

## Conflicts with the current implementation

These are real, found in the code; each shapes the design.

1. **Creating an automation enables it and starts its trigger at once.**
   - `POST /api/automations` inserts `enabled = 1` and calls `registerUiRule` straight away; the schema's `enabled` field is accepted and ignored. A cron rule starts its timer; an MQTT or shared-state rule starts matching events.
   - **An import therefore cannot reuse the create route.** Creating and then disabling leaves a live window, so it is not acceptable either.
2. **Any disabled automation can be enabled by `PATCH /:id/toggle` without further checks.**
   - If an imported project were stored as a disabled `automation_rules` row, it could be enabled with its required devices unbound.
   - It would also appear in the engine's tables and in every list and route that handles automations.
3. **Logic names devices by raw id.** `devices.get(id)`, `devices.action(id, …)` and the trigger topic are installation-specific, and the platform has no role or binding concept. Device `capabilities` are free-form strings set by connectors, such as `on/off` or `brightness` (`device-registry.ts` `inferCapabilities`).
   - A project exported today that names `hue-3` names nothing on the destination.
   - **Roles need a small runtime accessor.** Export cannot rewrite source safely.
4. **Authority comes from the importer's role, implicitly.** `authored_unrestricted` is 1 when an admin creates the automation; otherwise the automation is scoped to `owner_tab_id`. Admins cannot create scoped automations today. There is no `created_by` column.
   - Package metadata must therefore never influence authority. The decoder's strict schema rejects every authority-like field.
5. **Project APIs are keyed to the local automation.** `project_apis` is 1:1 with `automation_id`; slugs are local and retired for good; publishing needs an admin-authored automation, a reviewed `contentHash` and a slug; grants and keys belong to the local API id.
   - **No conflict with imported API source.** A project carrying `api/routes.json` compiles, and its status is `no-api` until an admin chooses a slug and publishes. A package carries none of the slug, snapshot, grant or key.
   - A scoped activation can never publish, which is consistent with today's rules.
6. **`contentHash` covers only API sources**, and nothing hashes a whole project. The package therefore carries its own per-file and document checksums. It reuses `hashSources` for the file set, so after import the Endpoints view's `contentHash` of the API files can be compared with what the author exported.
7. **The JSON body limit is 1 MiB for every route** (`src/index.ts`). With JSON escaping, 512 KiB of source can exceed that, and wrapping a package inside another JSON body escapes it twice.
   - The import route will accept the document itself as its body, with its own media type (`application/vnd.aeolus.project-package+json`), parsed as text with a 2 MiB limit. The global JSON parser does not match that type.
8. **Custom UI is trusted code.** The sandboxed iframe is not third-party plugin isolation (`docs/BACKLOG.md`, `docs/WHY_AEOLUS.md`). A package's UI is code from elsewhere, opened by local users.
   - The editor has no live UI preview; UI runs only in a dashboard pane. A library entry is therefore shown as read-only source and never rendered.
   - Enabling an imported automation is a decision to trust its code. The activation screen must say so.
9. **Trigger topics are site-specific.** MQTT topics and shared-state patterns are carried as suggestions and reviewed, or edited, when the automation is created. Cron schedules are portable.
10. **Not carried.** Pane placement (layouts), Data Store collections and automation state defaults are not part of a project. The first slice exports none of them, and the operator places the pane.

## Package format (implemented)

A package is **one JSON document**, `<name>.aeolus-project.json`, not an archive.
- It needs no unpacking: no zip bomb and no path traversal through archive entries.
- It needs no new dependency.
- It diffs in source control.
- It is easy to inspect by hand.

Project sources are text and at most 512 KiB, so JSON is enough.

```json
{
  "format": "aeolus.project-package",
  "formatVersion": 1,
  "package": { "id": "com.example.tank-monitor", "name": "Tank monitor", "version": "1.2.0", "description": "…", "license": "MIT" },
  "project": {
    "logicEntry": "logic/index.ts",
    "uiEntry": "ui/index.tsx",
    "files": [{ "path": "api/handlers.ts", "sha256": "…", "content": "…" }]
  },
  "trigger": { "type": "mqtt", "topic": "sensor/tank/#" },
  "requirements": {
    "roles": [{ "name": "pump", "description": "Fills the tank", "deviceType": "pump", "capabilities": ["on/off"] },
              { "name": "level-sensor", "capabilities": [], "optional": true }],
    "connectors": ["aeolus-remote"]
  },
  "integrity": { "algorithm": "sha256", "files": "…", "document": "…" }
}
```

- **Carried:** source files, entries, the suggested trigger, role and connector requirements, and descriptive metadata.
- **Never carried, and refused if present:**
  - automation id, owner tab, authority flag, enabled flag and revision;
  - API slug, publication, grant, client and key;
  - credentials and connector configuration;
  - device ids, device state, automation state, Data Store data, telemetry, command evidence and audit.

  The schema is strict at every level, so a document with any extra field is refused rather than partly accepted, and a `__proto__` key is refused outright.
- **Deterministic:** the same project and declarations always encode to the same bytes. Files are sorted by path, and the output is pretty-printed with a trailing newline.
- **Checksums:**
  - each file carries its SHA-256;
  - `integrity.files` is `hashSources` over the file set;
  - `integrity.document` is SHA-256 over the canonical JSON (keys sorted at every level) of everything except `integrity`.

  They detect corruption and edits after export. **They are not signatures**: they say nothing about who wrote the code. Signing is out of scope until there is a trust model to sign into.

## Identity model

- **`package.id`** identifies the application across installations. It is lowercase dotted or hyphenated, 3 to 64 characters, such as a reverse-DNS name. **`package.version`** is `MAJOR.MINOR.PATCH`.
- **Kept separate:** the id is never an automation id, API id, slug, connector id or user. Installing the same package twice gives two automations with their own local ids.
- **Library duplicates:** importing the same id, version and digest again returns the existing library entry. Importing the same id and version with a different digest is refused as a conflict: either a version bump or a tampered file. A newer version is a separate library entry.
- **On the source installation**, the package metadata and role declarations are stored per automation (checkpoint 2), so re-exporting keeps the id and the author bumps the version.
- **Considered and not chosen:** keeping the metadata as a project file such as `aeolus-package.json`. It avoids a table on the source side, but declarations would then bypass validation until export, and the bindings table is needed anyway.

## Validation (implemented)

`decodeProjectPackage(text)` is the first thing any untrusted package passes through. It never compiles or runs source, and it reports every problem at the first stage that has any. Problems never quote file content.

1. **Text:** at most 2 MiB, valid JSON, no `__proto__` key, the right `format` and a supported `formatVersion`.
2. **Strict schema.** Limits: name ≤100, description ≤2,000, ≤32 roles of ≤16 capabilities, ≤8 connectors. Role, capability, device-type and connector names have fixed patterns.
3. **Project, with the same rules as saving a project** (`normalizeProjectPath`, now exported):
   - relative paths in canonical form: no `..`, no leading `/`, no backslash or NUL;
   - `.ts .tsx .js .jsx .json` only;
   - no duplicates, listed in sorted order;
   - ≤64 files, ≤128 KiB each, ≤512 KiB in all;
   - the Logic and UI entries exist.
4. **Declarations:**
   - `api/routes.json` parses with the Project API manifest parser, and `api/handlers.ts` exists. This is data only, not compiled.
   - The trigger is consistent: cron needs a valid schedule and no topic; manual has neither; shared-state needs a valid pattern.
   - Role names and capabilities are unique.
5. **Credential shapes:** an Aeolus API key or a PEM private key in any file or description is refused.
6. **Checksums:** per file, the file set, then the document.

`encodeProjectPackage` runs the same decoder on its own output, so it cannot produce a package that would be refused.

Compiling remains a server-side step after decoding. Import compiles with esbuild to report errors, but stores no bundle and runs nothing. Activation compiles again on the destination.

## Binding model (proposed)

- **Roles:** a package declares named roles, each with required capabilities, an optional `deviceType` and `optional`.
- **Binding:** at creation an admin binds each role to a local device. Every required role must be bound.
  - A bound device must exist and report every required capability, and match `deviceType` when one is declared.
  - Optional roles may stay unbound.
  - Candidate devices are offered by those rules; the operator chooses.
- **Storage:** bindings are stored per automation (migration 024), never in automation state. State is writable by the automation and, through `fire` with `stateSet`, by `interact` users, who could otherwise redirect a role to another device.
- **Runtime:** Logic reads bindings through a new read-only sandbox global, `roles.device(name): string | undefined` (with `roles.list()`), then uses the existing `devices.*` calls.
  - A binding grants nothing. Device access is still decided by the automation's authority: unrestricted for admin-authored automations, the tab's exposed devices for scoped ones.
  - Binding a scoped automation to a device outside its tab is refused, so that it does not fail later.
- **Enabling:** an automation with a required role whose device has since been removed cannot be enabled until it is rebound. This is the one guard the existing toggle route needs.
- **Triggers** stay as they are: a reviewed topic, pattern or schedule. A role-based device trigger ("when the level sensor changes") is a possible later addition, not part of F1.

## Authority model (proposed)

The host and the operator decide authority; package metadata never does.
- **First slice:** admins only, and an activated automation is admin-authored (unrestricted), exactly as when an admin creates one today.
- **Scoped activation:** creating from the library into a tab the user may write would follow the existing `requireTabPermission("write")` rule. It is a later step, because today an admin cannot create a scoped automation and that is a permission-model decision.
- **Project APIs** stay unpublished. The Endpoints view shows the imported API as `no-api`; publishing is the normal admin flow (slug, review, publish), and grants and keys are issued locally.

## Import and export API (proposed, checkpoint 2)

| Method | Path | Auth | Does |
|---|---|---|---|
| `GET` | `/api/automations/:id/package` | read on the automation | Export: the project with its stored package metadata, as `application/vnd.aeolus.project-package+json`. Fails if no metadata is set or a credential shape is found |
| `PUT` | `/api/automations/:id/package-metadata` | write on the automation | Set id, name, version, description, licence, roles and connectors |
| `POST` | `/api/project-packages/inspect` | admin | Decode and compile-check a package body; report its summary, problems, connectors missing here and the candidate devices for each role. Stores nothing |
| `POST` | `/api/project-packages/library` | admin | Decode and compile-check, then store an inert library entry: the document, digest, package id and version, importer and time |
| `GET` | `/api/project-packages/library`, `…/:id` | admin | List, and show one entry's summary and read-only source |
| `DELETE` | `/api/project-packages/library/:id` | admin | Remove a library entry. Automations created from it are unaffected |
| `POST` | `/api/project-packages/library/:id/create` (checkpoint 3) | admin | Create a **disabled** automation from the entry with reviewed name, trigger and bindings; store its package metadata and bindings. Enabling is the existing toggle |

Library entries live in their own table, `library_projects`, not in `automation_rules`. Nothing in the engine, the automation list, the toggle route, Project APIs or the dashboard can reach a library entry, so it is inert by construction rather than by a flag every path must respect.

## Out of scope for F1

- A marketplace, registry, cloud catalogue, signing, dynamic npm loading or a new service.
- Package upgrades of an installed automation, and rollback: F2.
- Event contracts: F3. The connector SDK: F4. Federation: F5.
- Layout, Data Store schema and state defaults in packages.
- Non-admin import.

## Checkpoints

1. **Done.** This reconciliation; `src/project-package/package-codec.ts` (format, identity fields, validation and checksums) with `package-codec.test.ts` (43 tests). `normalizeProjectPath` is exported, with no behaviour change.
2. **Next, for approval.** Migration 024:
   - `library_projects`;
   - `automation_package_metadata` (automation id, package id, name, version, description, licence, roles, connectors);
   - `automation_role_bindings` (automation id, role, device id, bound by and when).

   Export and metadata routes, and inspect and library routes with the dedicated media type and the 2 MiB text parser. Tests through the real routes:
   - import stores nothing outside the library tables;
   - no rule is registered, no automation row exists, no API row is created, nothing is published to MQTT or the event bus;
   - a library entry is refused by every automation route;
   - duplicate and conflicting versions are handled;
   - export to import round-trips.

   Docs in `reference/api.md` and `reference/data-and-storage.md`.
3. **Then.** Creating a disabled automation from a library entry:
   - an internal create function shared with `POST /api/automations` that inserts `enabled = 0` and does not register;
   - binding validation against the registry;
   - the `roles` sandbox global and its types;
   - the enable guard for missing bindings;
   - audit.
4. **Then.** Editor and dashboard: Export from the project menu, a Library page with an inspect view, bindings and the trust notice, and Playwright coverage of export, import, binding and enable between the two E2E installations.

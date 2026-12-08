# Portable Automation Projects (F1)

Status: **checkpoint 2: export, package metadata, inspect and the inert Library are implemented.** Checkpoint 1 delivered the codec (`src/project-package/package-codec.ts`). Checkpoint 2 added migration 024, `src/project-package/package-store.ts` and `src/api/routes/project-package.routes.ts`: see "Checkpoint 2 as built". Nothing creates or enables an automation from a package yet; checkpoint 3 needs approval first. The v3 programme (`AEOLUS_FIVE_PLATFORM_FEATURES_V3`, 7 December 2026) is the planning reference.

Roadmap: "Reusable Aeolus applications" ([ROADMAP](../ROADMAP.md)), issue #141, and the backlog item "Export and import individual automations".

## Goal

An author exports a multi-file Automation Project, including its Logic, UI, API source and metadata, as one file. Another installation imports it, sees what it needs, maps its own devices to the package's roles, and enables it explicitly.

Importing never enables an automation, starts a trigger, runs user code, sends a command, publishes MQTT, publishes an API or grants anything.

## Inputs reconciled

- **The blueprint.** The November blueprint was not available when checkpoint 1 was written. Its successor, the v3 programme of 7 December 2026, was reconciled at checkpoint 2; see "Reconciliation with the v3 programme". The design below follows the brief's nine boundaries, #141, the roadmap and backlog items, and the Feature 05 spec. That spec says a package may name `aeolus-remote` as a dependency but never copies remote keys, grants, endpoints or peer links. Where the blueprint differs, the merged code wins, as agreed.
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
   - no duplicates and no two paths that differ only by letter case (they collide on Windows and macOS), listed in sorted order;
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
- **Storage:** bindings are stored per automation (a checkpoint 3 migration), never in automation state. State is writable by the automation and, through `fire` with `stateSet`, by `interact` users, who could otherwise redirect a role to another device.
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

## Import and export API (checkpoint 2 implemented; the create route is checkpoint 3)

| Method | Path | Auth | Does |
|---|---|---|---|
| `GET` | `/api/automations/:id/package` | read on the automation | Export: the project with its stored package metadata, as `application/vnd.aeolus.project-package+json`. Fails if no metadata is set or a credential shape is found |
| `GET`, `PUT` | `/api/automations/:id/package-metadata` | read / write on the automation | Read or set id, name, version, description, licence, roles and connectors. `PUT` takes the project revision as `If-Match` and advances it |
| `POST` | `/api/project-packages/inspect` | admin | Decode and compile-check a package body; report its summary, problems, connectors missing here and the candidate devices for each role. Stores nothing |
| `POST` | `/api/project-packages/library` | admin | Decode and compile-check, then store an inert library entry: the document, digest, package id and version, importer and time |
| `GET` | `/api/project-packages/library`, `…/:id` | admin | List, and show one entry's summary and read-only source |
| `DELETE` | `/api/project-packages/library/:id` | admin | Remove a library entry. Automations created from it are unaffected |
| `POST` | `/api/project-packages/library/:id/create` (checkpoint 3) | admin | Create a **disabled** automation from the entry with reviewed name, trigger and bindings; store its package metadata and bindings. Enabling is the existing toggle |

Library entries live in their own table, `library_projects`, not in `automation_rules`. Nothing in the engine, the automation list, the toggle route, Project APIs or the dashboard can reach a library entry, so it is inert by construction rather than by a flag every path must respect.

## Reconciliation with the v3 programme

The v3 programme (7 December 2026) matches this design on every boundary that checkpoint 2 touches. The differences:

- **ADR-0012 is superseded for the wire format.** ADR-0012 (Proposed, September 2026) describes a `*.aeolus` envelope with a `manifest`, and lets a re-import of the same version replace the library copy. The shipped format is the one above (`.aeolus-project.json`, `format: aeolus.project-package`, `formatVersion: 1`). Same id and version with different content is a conflict, as v3 requires. ADR-0012 now carries a note to that effect. Its other proposals remain open and undecided: declared permissions narrowing an automation's scope by intersection (§5a), egress declarations (§9) and `devices.role()` versus `roles.device()`. They belong to checkpoint 3's review, and checkpoint 3 claims no least-privilege ceiling until one is designed.
- **The role-binding table is deferred to checkpoint 3**, as v3 asks; this document's checkpoint 2 plan had listed it.
- **Letter-case collisions** are now refused, from v3's acceptance matrix.
- **v3 names `ProjectApiPublicationStore` and `RuleRegistry` for F2.** The publication store is `createProjectApiStore` in `src/project-api/publication-store.ts`, and the engine's rule table is `RuleRegistry` in `src/automations/rule-registry.ts`. No conflict; recorded so F2 starts from the right names.

## Checkpoint 2 as built

**Migration 024** (`src/db/migrations/024-project-packages.ts`) adds two tables and changes nothing else:

- `automation_package_metadata`: one row per automation (FK to `automation_rules`, `ON DELETE CASCADE`). It holds the package id, name, version, description, licence, requirements as JSON, and who updated it and when. It is indexed by package id but not unique by it, so several automations may carry one package. Existing automations get no row; no package id is invented for them.
- `library_projects`: the imported document exactly as received, with its digest, package id, version, name, byte size, importer and time. `UNIQUE (package_id, version)`, and checks on the digest length and the 2 MiB size.

On upgrade it adds those two tables and leaves every existing row unchanged; there is no backfill. Rolling back to an older binary is refused by the migration runner (newer schema), as for every migration; the two tables are otherwise harmless to older code.

**Metadata and export.**

- The metadata is part of the authored project. `PUT …/package-metadata` takes the project revision as `If-Match`, refuses a stale one with `409` and advances it, like a source save. An edit of the source and an edit of the metadata therefore conflict with each other, as two source edits do.
- Export reads the source, trigger and metadata in one transaction and returns that revision as the `ETag`. An `If-Match` on export that the project has moved on from is refused. An export can therefore never mix one revision's source with another's metadata.
- Permissions are the existing ones: read on the automation to read or export, write to edit, and a non-admin can never edit an admin-authored automation.
- **Not exportable yet:** form rules (`not-a-project`), and automations with a trigger condition (`has-condition`), because the package format has no field for one. Source that holds an API-key or private-key shape is refused, as the codec refuses it.

**Inspect and the Library** (admin only, closed in the public demo).

- **Uploads** are the document itself as `application/vnd.aeolus.project-package+json`, parsed as text up to 2 MiB by `express.text` on these two routes only. The general JSON parser does not match the type, and its 1 MiB limit is unchanged. Another type is `415`; a larger body is `413` with the fixed body-parser message.
- **Checking.** Every upload is decoded, then compile-checked with the normal project compiler. Compiling bundles the source and never evaluates it, and a test shows that top-level side effects do not run. At most two checks run at once; a third gets `503` `busy`. Compile problems are capped at 20 and 300 characters each.
- **Inspect writes nothing.** It reports the summary, whether each connector is built in and has enabled instances, the candidate local devices for each role (matching `deviceType` and every listed capability, at most 50 each), any Library entry with the same id and version, and notices. The notices say that:
  - checksums are not authorship;
  - the key-shape check cannot prove the source holds no secrets;
  - installed code runs with its automation's authority;
  - a declared API stays unpublished.
- **Importing** stores the received bytes and nothing else. The same id, version and content returns the existing entry (`200`); the same id and version with other content is `409` `version-conflict`. The unique key decides concurrent imports, inside one transaction.
- **Reading** an entry decodes and verifies the stored document again, and checks it still matches its row. A row edited behind the application's back is refused (`stored-package-invalid`), not shown as verified.
- **Deleting** removes the stored document only.
- **Logging and audit.** Import, deletion and export are logged at info with the package id, version, digest and actor, never the document. There is no separate audit table: Library entries carry no authority, and the importer and time are on the row.

**Tests.**

- `src/__integration__/project-package-library.integration.test.ts` (22 tests) runs the real stack: authentication, permission guards, routes and error handler, on a database built by the versioned migrations. It covers the metadata CAS and its interaction with source saves, permissions and the public demo, export content and determinism, and refusals (wrong type, oversize, tampering, authority fields, `__proto__`, invalid JSON, compile errors).
  - **Isolation:** after an import, every table except `library_projects` is unchanged row for row. The engine holds no new rule, nothing is emitted on the event bus, and no automation, API, snapshot, client, key, grant or command row exists. A Library id is `404` on every automation route.
  - **Imports:** duplicate and conflicting versions, a simultaneous conflicting pair, and a burst of six uploads.
  - **Round trip:** export to a second installation.
- Unit tests: `package-store.test.ts` (trigger mapping, CAS failure, tampered rows), `024-project-packages.test.ts` (a fresh database, and an upgrade from 023 with representative content compared row for row), and the codec tests (now 46).
- **Docker upgrade check, outside the repository.** The pre-024 image built on 6 December (schema 23) ran on disposable `aeolus-h5-up024-*` volumes:
  - it published and granted a Project API;
  - the checkpoint-2 image then started on the same volumes;
  - 18 of 18 checks passed: the schema at 24, only the two tables added, no existing row changed, sign-in working, the old key still served, machine access not suspended, no invented metadata, and export and import working with no automation created.

  The backend's own MQTT password hash is regenerated at every start by design, and was excluded from the row comparison. No existing container or volume was touched.

**Risks and limits.**

- The compile check is CPU work on the Pi. It is bounded by the project limits and two concurrent checks, but it runs within the request. Measure it on the Pi at checkpoint 4.
- Library entries are not limited in number. They are admin-only and at most 2 MiB each; a count or size quota can follow if needed.
- Package ids are not reserved. Anyone can export a package with any id, and `package.id` is a label, not an identity proof.
## Out of scope for F1

- A marketplace, registry, cloud catalogue, signing, dynamic npm loading or a new service.
- Package upgrades of an installed automation, and rollback: F2.
- Event contracts: F3. The connector SDK: F4. Federation: F5.
- Layout, Data Store schema and state defaults in packages.
- Non-admin import.

## Checkpoints

1. **Done.** This reconciliation; `src/project-package/package-codec.ts` (format, identity fields, validation and checksums) with `package-codec.test.ts` (43 tests). `normalizeProjectPath` is exported, with no behaviour change.
2. **Done.** Export, package metadata, inspect and the inert Library: see "Checkpoint 2 as built".
3. **Next, for approval.** Creating a disabled automation from a library entry, with migration 025 for `automation_role_bindings`:
   - an internal create function shared with `POST /api/automations` that inserts `enabled = 0` and does not register;
   - binding validation against the registry;
   - the `roles` sandbox global and its types;
   - the enable guard for missing bindings;
   - audit.
4. **Then.** Editor and dashboard: Export from the project menu, a Library page with an inspect view, bindings and the trust notice, and Playwright coverage of export, import, binding and enable between the two E2E installations.

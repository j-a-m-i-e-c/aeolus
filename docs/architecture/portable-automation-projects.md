# Portable Automation Projects (F1)

To export a project and install it elsewhere, follow [Move a project](../how-to/manage-projects.md#move-a-project). The conflicts below describe the starting point before F1. The checkpoints record what shipped.

Status: **accepted at `458406e` (10 December 2026).** Checkpoints 1 and 2 delivered the codec, export, metadata, inspect and the inert Library. Checkpoint 3 added migration 025, `src/project-package/role-bindings.ts`, the install and bindings routes, the `roles` sandbox global and the guard on enabling. Checkpoint 4 added the reviewed revision on enable, the activation review route, the dashboard (Export, the Library, the install form and the activation screen), the two-installation Playwright walkthrough and a package compile measurement: see "Checkpoint 4 as built". Package compilation has since been measured natively on a Raspberry Pi 5 at `458406e` (see "Raspberry Pi validation"). [Project deployment history](project-deployments.md) shipped in F2.

The original brief drew on [issue #141](https://github.com/j-a-m-i-e-c/aeolus/issues/141), the former roadmap entry "Reusable Aeolus applications" and the former backlog item "Export and import individual automations".

## Goal

An author exports a multi-file Automation Project, including its Logic, UI, API source and metadata, as one file. Another installation imports it, sees what it needs, maps its own devices to the package's roles, and enables it explicitly.

Importing never enables an automation, starts a trigger, runs user code, sends a command, publishes MQTT, publishes an API or grants anything.

## Inputs reconciled

- **The blueprint.** The November blueprint was not available when checkpoint 1 was written. Its successor, the v3 programme of 7 December 2026, was reconciled at checkpoint 2; see "Reconciliation with the v3 programme". The design below follows the brief's nine boundaries, #141, the roadmap and backlog items, and the Feature 05 spec. That spec says a package may name `aeolus-remote` as a dependency but never copies remote keys, grants, endpoints or peer links. Where the blueprint differs, the merged code wins, as agreed.
- **The merged code.** Automation Projects (`src/automations/automation-project.ts`, migrations 015 and 016), automation routes (`src/api/routes/automation.routes.ts`), Project APIs (`src/project-api/`, migrations 021 and 022), the access journal (023) and the sandbox globals (`src/automations/sandbox-types.d.ts`).

## Conflicts at the F1 design baseline

These constraints shaped the original design. The checkpoints below explain how the implementation addressed them.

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

## Binding model (implemented in checkpoint 3)

- **Roles:** a package declares named roles, each with required capabilities, an optional `deviceType` and `optional`.
- **Binding:** at installation, or later through the bindings route, each role is bound to a local device. Every required role must be bound before the automation can be enabled; an installation may leave one unbound and stays disabled.
  - A bound device must exist and report every required capability, and match `deviceType` when one is declared.
  - Optional roles may stay unbound.
  - Candidate devices are offered by those rules; the operator chooses.
- **Storage:** bindings are stored per automation (`automation_role_bindings`, migration 025), never in automation state. State is writable by the automation and, through `fire` with `stateSet`, by `interact` users, who could otherwise redirect a role to another device.
- **Runtime:** Logic reads bindings through a read-only sandbox global, `roles.device(name): string | undefined`, then uses the existing `devices.*` calls. No other accessor was added.
  - A binding grants nothing. Device access is still decided by the automation's authority: unrestricted for admin-authored automations, the tab's exposed devices for scoped ones.
  - Binding a scoped automation to a device outside its tab is refused, so that it does not fail later.
- **Enabling:** an automation with a required role that is unbound, or whose device has since been removed or no longer reports the role's type and capabilities, cannot be enabled until it is rebound. The toggle route is the only path that sets `enabled = 1`, so it is where the guard is.
- **Triggers** stay as they are: a reviewed topic, pattern or schedule. A role-based device trigger ("when the level sensor changes") is a possible later addition, not part of F1.

## Authority model

The host and the operator decide authority; package metadata never does.
- **First slice (implemented):** admins only, and an installed automation is admin-authored (unrestricted), exactly as when an admin creates one today.
- **Declared requirements are configuration, not confinement.** The decision at checkpoint 3 was to defer, not reject, ADR-0012's proposal that declarations narrow an automation's authority by intersection (§5a) and its egress and event declarations (§9). An admin-authored automation still reaches MQTT, HTTP, events and every device through `devices.*`, so restricting one device path would not be least privilege. Before Aeolus installs untrusted third-party applications, host-enforced capability restrictions across every execution path must be designed separately. Installed projects are not described as confined by their declared requirements.
- **Scoped activation:** creating from the library into a tab the user may write would follow the existing `requireTabPermission("write")` rule. It is a later step, because today an admin cannot create a scoped automation and that is a permission-model decision.
- **Project APIs** stay unpublished. The Endpoints view shows the imported API as `no-api`; publishing is the normal admin flow (slug, review, publish), and grants and keys are issued locally.

## Import, export and install API (implemented)

| Method | Path | Auth | Does |
|---|---|---|---|
| `GET` | `/api/automations/:id/package` | read on the automation | Export: the project with its stored package metadata, as `application/vnd.aeolus.project-package+json`. Fails if no metadata is set or a credential shape is found |
| `GET`, `PUT` | `/api/automations/:id/package-metadata` | read / write on the automation | Read or set id, name, version, description, licence, roles and connectors. `PUT` takes the project revision as `If-Match` and advances it |
| `POST` | `/api/project-packages/inspect` | admin | Decode and compile-check a package body; report its summary, problems, connectors missing here and the candidate devices for each role. Stores nothing |
| `POST` | `/api/project-packages/library` | admin | Decode and compile-check, then store an inert library entry: the document, digest, package id and version, importer and time |
| `GET` | `/api/project-packages/library`, `…/:id` | admin | List, and show one entry's summary and read-only source |
| `DELETE` | `/api/project-packages/library/:id` | admin | Remove a library entry. Automations created from it are unaffected |
| `POST` | `/api/project-packages/library/:id/install` | admin | Create a **disabled** automation from the entry with a reviewed trigger, optional name and bindings; store its package metadata, provenance and bindings. Enabling is the existing toggle, guarded |
| `GET`, `PUT` | `/api/automations/:id/role-bindings` | read / write on the automation | Show each role's binding and whether it is usable; set or clear bindings against the project revision |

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

- The compile check is CPU work on the Pi. It is bounded by the project limits and two concurrent checks, but it runs within the request. Checkpoint 4 measured it natively and under ARM64 emulation; see "Checkpoint 4 as built".
- Library entries are not limited in number. They are admin-only and at most 2 MiB each; a count or size quota can follow if needed.
- Package ids are not reserved. Anyone can export a package with any id, and `package.id` is a label, not an identity proof.
## Checkpoint 3 as built

**Migration 025** (`src/db/migrations/025-automation-role-bindings.ts`):

- `automation_role_bindings`: `(automation_id, role)` primary key, so one device per role; FK to `automation_rules` with `ON DELETE CASCADE`; device id, who bound it and when. Indexed by device.
- `automation_package_metadata.installed_from_digest`: the Library document digest an automation was installed from, `NULL` for automations authored here. Nullable, checked to be 64 characters when set.
- **Upgrade:** adds a table and a nullable column; every existing row is unchanged (tested from 024 with metadata and Library rows). The column is added only if absent, so a repeated run is harmless. An older binary refuses the newer schema, as for every migration.

**One rule for a usable binding** (`src/project-package/role-bindings.ts`). A role is usable when it is bound, its device is in the registry, and that device matches the role's `deviceType` and reports every declared capability. The same function decides:

- whether a proposed binding is accepted;
- whether an automation can be enabled;
- what `roles.device()` returns on each call.

Nothing ever substitutes another device. Capabilities are free-form strings that connectors report, so a match is configuration evidence, not proof that a command will succeed; Command Evidence remains the record of what happened.

**Installing** (`POST /api/project-packages/library/:libraryId/install`, admin):

1. The Library entry is read and verified again, and the trigger, which the request must supply, is validated with the same rules as `POST /api/automations`.
2. The supplied bindings are checked, then the project is compiled with the shared two-at-a-time limit. Compiling bundles without evaluating.
3. In one transaction, the bindings are checked again (a device removed during the compile is caught), and then the automation, its project, its metadata with provenance and its bindings are inserted. The insert is `insertScriptAutomation`, the same function `POST /api/automations` now uses, called with `enabled: false`.
4. Nothing registers the rule. No Project API record, client, key or grant is created. Only `configuration:invalidated` is emitted, so dashboards refresh their automation lists.

**Installation receipts (migration 031).** For a [keyed request](../reference/api.md#portable-packages-admin-only), look up the admin’s submission before compilation and again in an immediate SQLite transaction after compilation. Check the reviewed digest again there. The first successful writer commits its receipt together with the disabled project, metadata, bindings and deployment. Returning an existing receipt skips registration, reconciliation and notifications. A receipt failure rolls back the whole installation.

The server keeps the original result, including the initial binding IDs, for the life of the automation. Removing the Library entry leaves it intact. Deleting the automation clears the result and automation ID. The actor, Library entry and submission IDs and intent fingerprint remain indefinitely to refuse late requests. There is one row per successful keyed installation. The table contains no package source, raw request body or login credentials.

Schema 30 binaries refuse schema 31. For rollback, restore a verified pre-migration database backup with the [normal recovery procedure](../reference/operations.md#machine-access-after-a-restore). Restoring a backup also rolls back its receipts. Inspect the restored automations before deciding whether to submit again.

The response carries the trust notice, which checkpoint 4 shows before the operator enables the automation:

> Imported projects contain executable automation code. Enabling this project allows it to run using your installation's automation permissions, including controlling physical devices and accessing permitted network and event capabilities. Device bindings configure which hardware the project expects; they do not restrict all other capabilities. Review the source and enable only projects you trust.

**Bindings route** (`PUT /api/automations/:id/role-bindings`):

- **Permission:** write on the automation; `interact` is not enough, and a non-admin can never change an admin-authored automation.
- **Revision:** takes the project revision as `If-Match` and advances it.
- **Scope:** a scoped automation may bind only devices its tab exposes.
- **While enabled,** a required role cannot be cleared. Rebinding to another usable device is allowed.
- **Not writable from anywhere else:** automation state, `fire` with `stateSet`, package metadata (strict schema, no bindings field) and source. A test shows each of these leaves the binding unchanged.

**Every activation path.** Only five places register a rule with the engine:

- **Create** (`POST /api/automations`, which always enables) is unchanged for ordinary automations. Install does not use it.
- **`PUT /:id` and `PUT /:id/project`** re-register only an already-enabled automation. A test shows a disabled installation stays unregistered after both.
- **Toggle** is the only path that sets `enabled = 1`. Enabling an installed package needs the reviewed revision as `If-Match` (`428` without it, `409 revision-changed` if the source, metadata or bindings changed since review); ordinary automations may send it and the dashboard list toggle sends none. Enabling does not advance the revision, and disabling takes none. The revision check and then the guard run before the update in one synchronous transaction: the revision, bindings and requirements are read inside it, and the in-memory registry cannot change between the check and the update. That is atomic within the process, not a transaction over the registry.
- **Startup** ([`loadUiRules`](../../src/automations/stored-rule-registration.ts)) registers only enabled automations, so a disabled installation stays stopped. A restart test shows this.

Other paths, each tested or checked in code:

- `fire` needs a registered rule, so it is `404` while the automation is disabled.
- Named triggers dispatch only to registered rules.
- The Project API serving path requires an enabled, admin-authored automation and an explicitly published snapshot; installing and enabling create neither.

**After enabling,** a device may disappear or change. The automation stays enabled and `roles.device()` returns `undefined` from then on: there is no fallback, no rebinding and no replay. Logic is expected to act only on a defined result, and the authoring types say so. Disabling is never blocked.

Startup does not disable automations whose required device is missing, because connector devices can appear after startup; the runtime lookup fails closed instead.

**`roles.device(name)` in the sandbox:**

- **Resolution:** done on the host for the executing rule id. The script cannot name another automation.
- **Scoped automations** get `undefined` for a device their tab does not expose.
- **Read-only:** the object is frozen.
- **When absent:** it is exposed only when bindings are wired, as in production.
- **Not a permission.** A binding does not change what an automation may command: `devices.action` still goes through the CommandService and the automation's scope, unchanged.

**Tests:**

- `src/__integration__/project-package-install.integration.test.ts` (18 tests), through the real stack on a migrated database. It covers:
  - **Installing:** no registration, no cron timer, no command, nothing on either event bus but `configuration:invalidated`, and no API rows.
  - **Refusals:** a missing trigger, an `enabled` or authority field, invalid bindings, non-admins; and nothing committed on refusal.
  - **The enable guard:** an unbound role, changed capabilities, and a device removed between inspection and enabling.
  - **Enabling against the reviewed revision:** `428` without `If-Match`, `409 revision-changed` after a source or binding change, the revision checked before the bindings, and disabling with any or no revision.
  - **The activation review:** revision, provenance digest, readiness, candidates and the exact trust notice; nothing written; nothing offered to a non-admin; the list's `package` mark and the Library entry's candidates.
  - **Optional roles** left unbound.
  - **Two installations** with independent bindings.
  - **Bindings out of reach** of state, interact and metadata.
  - **No other activation path:** fire, `PUT /:id/project` and `PUT /:id` while disabled.
  - **A restart** with a fresh engine.
  - **The API stays unpublished.**
  - **Ordinary automations:** create, toggle and metadata without roles behave as before.
- `src/__integration__/project-package-roles.integration.test.ts` (5 tests) runs `roles.device()` in a real isolated-vm isolate, covering per-automation resolution, an unbound optional role, undeclared roles and bad arguments. It also covers a device removed or retyped after enabling, where unchecked Logic issues no command to the other pump; a scoped automation; and Logic trying to replace `roles.device`.
- **Unit and migration tests:** `role-bindings.test.ts` (8), `025-automation-role-bindings.test.ts` (3, fresh database and upgrade from 024), and a type-contract assertion for `roles`.

**Limits:**

- Requirements and bindings do not confine an installed automation (above).
- Enabling is logged at info, as other configuration changes are, with no separate audit table.

## Checkpoint 4 as built

**Enabling takes the reviewed revision.** The [`PATCH /api/automations/:id/toggle` route](../../src/api/routes/automation.routes.ts) reads `If-Match` when enabling. It is required (`428` without it) for an automation installed from a package, and optional but checked for every other automation, because the dashboard's list toggle sends none. The [lifecycle service](../../src/api/automations/lifecycle.ts) compares the revision inside the enable transaction before checking bindings. A stale revision returns `409` with `details: { reason: "revision-changed", revision }`. Enabling does not advance the revision. Disabling needs no revision and skips the binding check.

**The activation review** (`GET /api/automations/:id/activation`, read on the automation, writes nothing) returns, from one synchronous read: the current revision, the package identity, the digest the automation was installed from, each role's binding and status with candidate devices chosen by the guard's own rule, readiness, and `trustNotice`, the server's exact text for an installed package. The screen shows the notice from here rather than a copy in the frontend. Candidates for a scoped automation are limited to its tab's devices, and only admins are offered devices for an unrestricted automation. `GET /api/automations` now marks each automation with package metadata as `package: { installed }`, and `GET /api/project-packages/library/:id` adds the same `roles` and `connectors` report as inspect, for the install form.

**Dashboard** (`frontend/src/lib/package-api.ts`, `frontend/src/components/packages/`, `frontend/src/pages/LibraryPage.tsx`; see the [dashboard reference](../reference/dashboard.md#library)):

- **Export:** an action on each script automation in the list. With no metadata it asks for the identity, version, roles and connectors first; saving them advances the revision. The download is for exactly the revision shown (`If-Match`). The file name comes from the document, because a cross-origin dashboard cannot read `Content-Disposition`.
- **Library** (`/library`, admins, not in the public demo): a file is inspected first and stored only on **Add to Library**. Entries open read-only, file by file, and can be removed.
- **Install:** name, the package's trigger as a starting point to review, and a device picker per role from the server's candidates. A required role may be left unbound; the form says that will block enabling.
- **Activation screen:** opened after installing, and from every enable control for an automation with package metadata (the list, the automation pane and the schedule viewer). It shows the trust notice verbatim, the provenance digest, each role's readiness with a picker to rebind, and on request the source of exactly the reviewed revision: it is fetched again when the review's revision changes, and never shown when the server's revision differs. **Enable project** stays disabled until every required role is usable, the bindings are saved and the confirmation is ticked, and it sends the reviewed revision. On `revision-changed` or `bindings-incomplete` nothing is enabled: the screen reloads the review, shows why, clears the confirmation and asks again.

The two wording rules are fixed strings in the components, tested verbatim:

> A binding chooses which local device the project's Logic receives from roles.device(). It does not limit what the project can do: an admin-authored project can still command any device this installation's automations can reach.

> This is the digest of the package document the project was installed from. It records where the project came from. It does not show that the source is unchanged: edits made after installing are not checked against it.

**Tests:**

- Backend: the enable precondition (5 tests) and the activation review (1, plus assertions in 2 existing tests) in `project-package-install.integration.test.ts`; `isInstalledPackage` and `packageKinds` in `role-bindings.test.ts`.
- Frontend: `package-api.test.ts` (11), `ActivationDialog.test.tsx` (18), `ExportPackageDialog.test.tsx` (5), `LibraryPage.test.tsx` (12, which also cover the install form and the package report), 4 in `AutomationsPage.test.tsx` and 1 in `Sidebar.test.tsx`.
- End to end: `e2e/project-package.spec.ts` between the stack's two installations. A authors the project with a `pump` role and a Project API, binds its own pump, publishes the API and exports. B's dashboard inspects (nothing stored), imports, and installs with a changed trigger and the role unbound. The server refuses to enable it (`428` without a revision, `409 bindings-incomplete` while unbound, `fire` `404`). On the activation screen the trust notice matches the server's text, B binds its own pump, the source is changed behind the review and the enable is refused with `revision-changed`, and the second confirmation enables it. A second copy bound to a different pump stays disabled and unregistered across a restart of B, then is enabled from the automation list through the activation screen. Fired, each copy's Logic reports its own pump. Neither copy has a Project API record, snapshot, grant or client on B, and A's slug serves nothing there. B's dashboard then exports a copy: the file has the edited source, no binding, and a different digest from the original.

**Package compilation on ARM64.** `scripts/h6/package-compile-bench.mjs` runs inside a backend image and bundles the codec and compiler from the checkout's source with the image's own esbuild. Each scenario runs in a fresh Node process: decode and verify the package, then compile it as inspect, import and install do, once cold and four times warm. `scripts/h6/pi-validation.mjs` runs it as a step.

Measured on 8 December 2026 on one development host (AMD Ryzen 7 9700X, Docker Desktop): natively as linux/amd64, and as linux/arm64 under QEMU user-mode emulation on the same host. **Neither is a Raspberry Pi.** Times are compile latency (Logic, UI and API, after verification); warm is the median of four repeats. Memory is peak RSS.

| Scenario | Files, source | Compile cold / warm, native | Compile cold / warm, ARM64 emulated | Node / Node and esbuild, native | Node / Node and esbuild, emulated |
|---|---|---|---|---|---|
| Modules loaded, nothing compiled | | | | 68 / 83 MiB | 176 / 255 MiB |
| Small (the E2E project) | 3, 0.7 KiB | 15 / 5 ms | 436 / 46 ms | 74 / 104 MiB | 202 / 295 MiB |
| Typical, with a UI | 16, 39 KiB | 25 / 13 ms | 626 / 98 ms | 78 / 119 MiB | 208 / 312 MiB |
| Near the limits | 64, 434 KiB | 52 / 35 ms | 736 / 167 ms | 94 / 210 MiB | 231 / 373 MiB |
| Two near-limit compiles at once | 64, 434 KiB each | 85 / 40 ms | 1,142 / 250 ms | 95 / 284 MiB | 235 / 427 MiB |

Decoding and verifying took at most 4 ms natively and 32 ms emulated (warm median, near-limit). The cold figure includes starting esbuild's service process, which every server pays once. Most of the memory is esbuild's: natively it grows from 16 MiB idle to 116 MiB for one near-limit compile and 190 MiB for two, while Node grows by about 27 MiB. Under emulation the memory figures include QEMU's translation buffers and overstate a native ARM64 process, and the times are QEMU's, not a Pi's CPU.

**Limits:**

- The measurements above are not from Raspberry Pi hardware; the Pi 5 results are in "Raspberry Pi validation" below. To repeat them, run the command in [Validate Aeolus on a Raspberry Pi](../how-to/validate-on-raspberry-pi.md) or the full validation.
- Memory is sampled every 10 ms. A peak shorter than that can be missed; the esbuild service keeps most of its heap between builds, so its figure is close.
- The activation screen offers at most 50 candidates per role, and says how many more exist.
- A device that returns after the screen reported it missing shows only after the screen is opened again.

## Raspberry Pi validation

The package compile benchmark passed natively on a Raspberry Pi 5 (ARM64) at `458406e`, reported by the maintainer on 10 December 2026:

| Scenario | Warm compile |
|---|---|
| Typical, 16 files with a UI | 19.7 ms |
| Near the size limits, 64 files | 63.2 ms |
| Two near-limit compiles at once | 106.2 ms |

Peak resident memory of the concurrent run's process group was about 248 MiB, and `vcgencmd get_throttled` reported `throttled=0x0`. The emulated figures above overstated both time and memory, as expected.
## Out of scope for F1

- A marketplace, registry, cloud catalogue, signing, dynamic npm loading or a new service.
- Package upgrades of an installed automation, and rollback: F2.
- Event contracts: F3. The connector SDK: F4. Federation: F5.
- Layout, Data Store schema and state defaults in packages.
- Non-admin import.

## Checkpoints

1. **Done.** This reconciliation; `src/project-package/package-codec.ts` (format, identity fields, validation and checksums) with `package-codec.test.ts` (43 tests). `normalizeProjectPath` is exported, with no behaviour change.
2. **Done.** Export, package metadata, inspect and the inert Library: see "Checkpoint 2 as built".
3. **Done.** Installing as a disabled automation, device role bindings and the enable guard: see "Checkpoint 3 as built".
4. **Done, accepted.** Enabling against the reviewed revision, the activation review route, Export, the Library, the install form and the activation screen, the two-installation Playwright walkthrough and the package compile measurement: see "Checkpoint 4 as built".

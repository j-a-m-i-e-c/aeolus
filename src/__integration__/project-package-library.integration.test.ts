// src/__integration__/project-package-library.integration.test.ts — F1 checkpoint 2
// through the real Express stack (authentication, permissions, routes, error handler)
// on real SQLite: package metadata and export on one installation, inspect and the inert
// Library on another, and proof that inspecting or importing reaches nothing that runs.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Database as DatabaseType } from "better-sqlite3";
import { EventEmitter } from "node:events";
import request from "supertest";
import type { Express } from "express";
import Database from "better-sqlite3";
import { createTestApp, createAuthToken, cleanup } from "../__test-helpers__/index.js";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { eventBus } from "../core/event-bus.js";
import type { AutomationEngine } from "../automations/automation-engine.js";
import { decodeProjectPackage, encodeProjectPackage, MAX_PACKAGE_BYTES, type PackageInput } from "../project-package/package-codec.js";
import { PACKAGE_MEDIA_TYPE } from "../api/routes/project-package.routes.js";

vi.mock("../db/database.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../db/database.js")>();
  return { ...original, getDatabase: () => testDb };
});
let testDb: DatabaseType;

vi.mock("../logger.js", () => ({
  default: {
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn(),
    child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() }),
  },
}));

const admin = () => `Bearer ${createAuthToken({ userId: "u-admin", username: "admin", role: "admin" })}`;
const user = () => `Bearer ${createAuthToken({ userId: "u-user", username: "operator", role: "user", groupId: "g-a" })}`;

const ROUTES = JSON.stringify({
  version: 1,
  routes: [{ id: "level", method: "GET", path: "/level", handler: "level", response: { type: "object", properties: { level: { type: "number" } }, required: ["level"], additionalProperties: false } }],
});
const PROJECT = {
  logicEntry: "logic/index.ts",
  uiEntry: "ui/index.tsx",
  files: [
    { path: "logic/index.ts", content: "import { LITRES } from \"../lib/units\";\nexport default async function run() { log.info(LITRES); }\n" },
    { path: "ui/index.tsx", content: "export default function Panel() { return null; }\n" },
    { path: "lib/units.ts", content: "export const LITRES = \"L\";\n" },
    { path: "api/routes.json", content: ROUTES },
    { path: "api/handlers.ts", content: "export function level() { return { level: Number(state.get(\"level\") ?? 0) }; }\n" },
  ],
};
const METADATA = {
  package: { id: "com.example.water", name: "Water management", version: "1.0.0", description: "Keeps the header tank full", license: "MIT" },
  requirements: { roles: [{ name: "pump", description: "Fills the tank", deviceType: "pump", capabilities: ["on/off"] }, { name: "level-sensor", capabilities: [], optional: true }], connectors: ["aeolus-remote"] },
};

/** A package built directly, for the importing side's tests. */
function packageText(overrides: Partial<PackageInput> = {}): string {
  return encodeProjectPackage({ package: METADATA.package, project: PROJECT, trigger: { type: "mqtt", topic: "sensor/tank/#" }, requirements: METADATA.requirements, ...overrides });
}

/** A fresh installation, built by the versioned migrations as production builds it. */
function freshInstallation(): DatabaseType {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db, migrations, { skipCheckpoint: true });
  return db;
}

function seedUsers(db: DatabaseType): void {
  db.prepare("INSERT INTO groups (id, name, created_at) VALUES ('g-a', 'Group A', 1)").run();
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-admin', 'admin', 'x', 'admin', 1)").run();
  db.prepare("INSERT INTO users (id, username, password_hash, role, group_id, created_at) VALUES ('u-user', 'operator', 'x', 'user', 'g-a', 1)").run();
  db.prepare('INSERT INTO tabs (id, name, icon, "order", pinned, created_at) VALUES (\'tab-a\', \'Tab A\', \'layout\', 0, 0, 1)').run();
  db.prepare("INSERT INTO group_tab_assignments (group_id, tab_id, permission) VALUES ('g-a', 'tab-a', 'write')").run();
}

/** Every row of every table, to show that an operation changed nothing outside the Library. */
function snapshot(db: DatabaseType, except: string[] = []): Record<string, unknown[]> {
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>)
    .map((row) => row.name).filter((name) => !except.includes(name));
  return Object.fromEntries(names.map((name) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
}

/** Everything emitted on the process event bus while `work` runs (configuration, device, command, MQTT-bound events). */
async function emittedDuring<T>(work: () => Promise<T>): Promise<{ result: T; events: string[] }> {
  const events: string[] = [];
  const original = eventBus.emit.bind(eventBus);
  const spy = vi.spyOn(eventBus, "emit").mockImplementation((name: string | symbol, ...args: unknown[]) => {
    events.push(String(name));
    return original(name, ...args);
  });
  try {
    return { result: await work(), events };
  } finally {
    spy.mockRestore();
  }
}

const upload = (app: Express, path: string, body: string, auth = admin(), type = PACKAGE_MEDIA_TYPE) =>
  request(app).post(path).set("Authorization", auth).set("Content-Type", type).send(body);

describe("Portable Automation Projects: export, inspect and the inert Library", () => {
  let db: DatabaseType;
  let app: Express;
  let engine: AutomationEngine;

  beforeEach(() => {
    db = freshInstallation();
    testDb = db;
    seedUsers(db);
    app = createTestApp(db, new EventEmitter());
    engine = app.locals.engine as AutomationEngine;
  });
  afterEach(() => cleanup({ databases: [db] }));

  async function createProject(auth = admin(), extra: Record<string, unknown> = {}): Promise<{ id: string; revision: number }> {
    const res = await request(app).post("/api/automations").set("Authorization", auth)
      .send({ name: "Water management", ruleType: "script", triggerType: "mqtt", triggerTopic: "sensor/tank/#", project: PROJECT, ...extra });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return { id: res.body.id as string, revision: res.body.revision as number };
  }
  const putMetadata = (id: string, revision: number | null, body: Record<string, unknown> = METADATA, auth = admin()) => {
    const req = request(app).put(`/api/automations/${id}/package-metadata`).set("Authorization", auth);
    return (revision === null ? req : req.set("If-Match", `"${revision}"`)).send(body);
  };

  describe("package metadata", () => {
    it("is stored against the project revision, which it advances like a source save", async () => {
      const { id, revision } = await createProject();
      expect((await request(app).get(`/api/automations/${id}/package-metadata`).set("Authorization", admin())).status).toBe(404);
      const saved = await putMetadata(id, revision);
      expect(saved.status).toBe(200);
      expect(saved.body).toMatchObject({ automationId: id, revision: revision + 1, package: METADATA.package, requirements: METADATA.requirements, updatedBy: "u-admin" });
      expect(saved.headers.etag).toBe(`"${revision + 1}"`);
      expect((db.prepare("SELECT revision FROM automation_rules WHERE id = ?").get(id) as { revision: number }).revision).toBe(revision + 1);
      const read = await request(app).get(`/api/automations/${id}/package-metadata`).set("Authorization", admin());
      expect(read.body.package).toEqual(METADATA.package);
    });

    it("needs If-Match, and refuses a stale revision; a source save then conflicts with the old revision too", async () => {
      const { id, revision } = await createProject();
      expect((await putMetadata(id, null)).status).toBe(428);
      expect((await putMetadata(id, revision)).status).toBe(200);
      const stale = await putMetadata(id, revision);
      expect(stale.status).toBe(409);
      expect(stale.body.details).toEqual({ reason: "revision-changed" });
      const source = await request(app).put(`/api/automations/${id}/project`).set("Authorization", admin()).set("If-Match", `"${revision}"`).send(PROJECT);
      expect(source.status).toBe(409);
    });

    it("refuses invalid declarations and any authority-shaped field, changing nothing", async () => {
      const { id, revision } = await createProject();
      const before = snapshot(db);
      for (const body of [
        { ...METADATA, enabled: true },
        { ...METADATA, authoredUnrestricted: true },
        { package: METADATA.package, requirements: { ...METADATA.requirements, grants: [] } },
        { ...METADATA, package: { ...METADATA.package, id: "Not An Id" } },
        { ...METADATA, package: { ...METADATA.package, description: `aeo_0123456789abcdef_${"K".repeat(43)}` } },
      ]) {
        const res = await putMetadata(id, revision, body);
        expect(res.status, JSON.stringify(body)).toBe(422);
        expect(JSON.stringify(res.body)).not.toContain("K".repeat(43));
      }
      expect(snapshot(db)).toEqual(before);
    });

    it("keeps the existing authority rules: a non-admin cannot change an admin-authored automation, and form rules have no package", async () => {
      const { id, revision } = await createProject();
      expect((await putMetadata(id, revision, METADATA, user())).status).toBe(403);
      const form = await request(app).post("/api/automations").set("Authorization", admin())
        .send({ name: "Form", ruleType: "form", actionType: "log", actionTarget: "x", triggerType: "none" });
      const formRes = await putMetadata(form.body.id, form.body.revision);
      expect(formRes.status).toBe(409);
      expect(formRes.body.details.reason).toBe("not-a-project");
      expect((await putMetadata("no-such-automation", 1)).status).toBe(404);
    });

    it("lets a non-admin package a scoped automation they may write, and nothing else", async () => {
      const scoped = await createProject(user(), { tabId: "tab-a" });
      expect((await putMetadata(scoped.id, scoped.revision, METADATA, user())).status).toBe(200);
      expect((await request(app).get(`/api/automations/${scoped.id}/package`).set("Authorization", user())).status).toBe(200);
      const adminOwned = await createProject();
      expect((await request(app).get(`/api/automations/${adminOwned.id}/package-metadata`).set("Authorization", user())).status).toBe(403);
    });

    it("is removed with its automation", async () => {
      const { id, revision } = await createProject();
      await putMetadata(id, revision);
      expect((await request(app).delete(`/api/automations/${id}`).set("Authorization", admin()).set("If-Match", `"${revision + 1}"`)).status).toBe(200);
      expect(db.prepare("SELECT COUNT(*) AS n FROM automation_package_metadata").get()).toEqual({ n: 0 });
    });
  });

  it("shows portable declarations across export, inspection and the library", async () => {
    const publishes = [{ name: "tank.low", version: 1 }];
    const subscribes = [{ alias: "pump", event: "pump.on", version: 2 }];
    const events = { publishes, subscribes };
    const content = JSON.stringify({ formatVersion: 1, publishes: [{ ...publishes[0], schema: { type: "number" } }], subscribes });
    const project = { ...PROJECT, files: [...PROJECT.files, { path: "contracts/events.json", content }] };
    const { id, revision } = await createProject(admin(), { project });
    expect((await putMetadata(id, revision, { ...METADATA, requirements: { roles: [], connectors: [] } })).body.events).toEqual(events);
    const read = await request(app).get(`/api/automations/${id}/package-metadata`).set("Authorization", admin());
    expect(read.body.events).toEqual(events);
    const exported = await request(app).get(`/api/automations/${id}/package`).set("Authorization", admin());
    expect(JSON.parse(exported.text)).not.toHaveProperty("events");
    const inspected = await upload(app, "/api/project-packages/inspect", exported.text);
    expect(inspected.body.summary.events).toEqual(events);
    const imported = await upload(app, "/api/project-packages/library", exported.text);
    const detail = await request(app).get(`/api/project-packages/library/${imported.body.entry.id}`).set("Authorization", admin());
    expect(detail.body.summary.events).toEqual(events);
    const installed = await request(app).post(`/api/project-packages/library/${imported.body.entry.id}/install`)
      .set("Authorization", admin()).send({ trigger: { type: "events" } });
    expect(installed.status).toBe(201);
    expect(installed.body.enabled).toBe(false);
    expect(db.prepare("SELECT alias FROM project_event_subscriptions WHERE subscriber_automation_id = ?")
      .all(installed.body.automationId)).toEqual([]);
  });

  describe("export", () => {
    it("exports source, trigger and declarations only, tagged with the revision they came from", async () => {
      const { id, revision } = await createProject();
      await putMetadata(id, revision);
      db.prepare("INSERT INTO automation_state (rule_id, key, value) VALUES (?, 'level', '42')").run(id);
      const res = await request(app).get(`/api/automations/${id}/package`).set("Authorization", admin());
      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toContain(PACKAGE_MEDIA_TYPE);
      expect(res.headers["content-disposition"]).toBe('attachment; filename="com.example.water-1.0.0.aeolus-project.json"');
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers.etag).toBe(`"${revision + 1}"`);
      const decoded = decodeProjectPackage(res.text);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) return;
      expect(decoded.document.trigger).toEqual({ type: "mqtt", topic: "sensor/tank/#" });
      expect(decoded.document.project.files.map((f) => f.path)).toEqual(PROJECT.files.map((f) => f.path).sort());
      for (const absent of [id, "u-admin", "authored", "enabled", "revision", "\"42\""]) expect(res.text).not.toContain(absent);
    });

    it("is deterministic, and refuses an If-Match the project has moved on from", async () => {
      const { id, revision } = await createProject();
      await putMetadata(id, revision);
      const first = await request(app).get(`/api/automations/${id}/package`).set("Authorization", admin());
      const second = await request(app).get(`/api/automations/${id}/package`).set("Authorization", admin()).set("If-Match", `"${revision + 1}"`);
      expect(second.status).toBe(200);
      expect(second.text).toBe(first.text);
      const moved = await request(app).get(`/api/automations/${id}/package`).set("Authorization", admin()).set("If-Match", `"${revision}"`);
      expect(moved.status).toBe(409);
      expect(moved.body.details).toEqual({ reason: "revision-changed" });
    });

    it("refuses without metadata, for a condition, and for source holding a key shape (without echoing it)", async () => {
      const bare = await createProject();
      const noMeta = await request(app).get(`/api/automations/${bare.id}/package`).set("Authorization", admin());
      expect(noMeta.status).toBe(409);
      expect(noMeta.body.details.reason).toBe("no-package-metadata");

      const withCondition = await createProject(admin(), { conditionType: "value_above", conditionValue: "5" });
      await putMetadata(withCondition.id, withCondition.revision);
      expect((await request(app).get(`/api/automations/${withCondition.id}/package`).set("Authorization", admin())).body.details.reason).toBe("has-condition");

      const key = `aeo_0123456789abcdef_${"S".repeat(43)}`;
      const leaky = await createProject(admin(), { project: { ...PROJECT, files: PROJECT.files.map((f) => f.path === "lib/units.ts" ? { ...f, content: `export const LITRES = "L";\nexport const KEY = "${key}";\n` } : f) } });
      await putMetadata(leaky.id, leaky.revision);
      const refused = await request(app).get(`/api/automations/${leaky.id}/package`).set("Authorization", admin());
      expect(refused.status).toBe(422);
      expect(refused.body.details.problems).toEqual([expect.objectContaining({ at: "lib/units.ts" })]);
      expect(refused.text).not.toContain(key);
    });
  });

  describe("inspect", () => {
    it("reports the summary, dependencies, candidate devices and notices, and writes nothing", async () => {
      db.prepare("INSERT INTO devices (id, name, type, capabilities, state, integration, last_seen) VALUES ('pump-b', 'Bore pump', 'pump', '[\"on/off\"]', '{}', 'mqtt', 1), ('lamp', 'Lamp', 'light', '[\"on/off\",\"brightness\"]', '{}', 'mqtt', 1)").run();
      (app.locals.registry as { loadFromDb(): void }).loadFromDb();
      const before = snapshot(db);
      const rules = engine.listRules().length;
      const { result: res, events } = await emittedDuring(() => upload(app, "/api/project-packages/inspect", packageText()));
      expect(res.status).toBe(200);
      expect(res.body.summary).toMatchObject({ id: "com.example.water", version: "1.0.0", declaresApi: true, apiRoutes: ["level"], hasUi: true });
      expect(res.body.compile).toEqual({ ok: true });
      expect(res.body.connectors).toEqual([{ id: "aeolus-remote", known: true, enabledInstances: 0 }]);
      expect(res.body.roles[0]).toMatchObject({ name: "pump", candidateCount: 1, candidates: [{ id: "pump-b", name: "Bore pump" }] });
      expect(res.body.roles[1]).toMatchObject({ name: "level-sensor", candidateCount: 2 });
      expect(res.body.library).toBeNull();
      expect(res.body.notices.join(" ")).toMatch(/do not show who wrote it/);
      expect(res.body.notices.join(" ")).toMatch(/stays unpublished/);
      expect(snapshot(db)).toEqual(before);
      expect(engine.listRules()).toHaveLength(rules);
      expect(events).toEqual([]);
    });

    it("compiles without running anything: top-level side effects and an import cycle are only bundled", async () => {
      const marker = "__aeolusPackageInspectRan";
      const files = [
        { path: "logic/index.ts", content: `import "../lib/a";\n(globalThis as Record<string, unknown>).${marker} = true;\nthrow new Error("top level ran");\nexport default function run() {}\n` },
        { path: "lib/a.ts", content: "import { b } from \"./b\";\nexport const a = () => b();\n" },
        { path: "lib/b.ts", content: "import { a } from \"./a\";\nexport const b = () => a;\n" },
      ];
      const res = await upload(app, "/api/project-packages/inspect", packageText({ project: { files, uiEntry: null }, requirements: { roles: [], connectors: [] } }));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect((globalThis as Record<string, unknown>)[marker]).toBeUndefined();
    });

    it("reports a compile failure as a refusal, bounded, without storing anything", async () => {
      const before = snapshot(db);
      const broken = packageText({ project: { files: [{ path: "logic/index.ts", content: "export default function run( {\n" }], uiEntry: null }, requirements: { roles: [], connectors: [] } });
      for (const path of ["/api/project-packages/inspect", "/api/project-packages/library"]) {
        const res = await upload(app, path, broken);
        expect(res.status).toBe(422);
        expect(res.body.details).toMatchObject({ reason: "package-refused", stage: "compile" });
        expect(res.body.details.problems[0].message.length).toBeLessThanOrEqual(300);
      }
      expect(snapshot(db)).toEqual(before);
    });

    it("refuses the wrong media type, an oversized body, tampering and authority fields before anything else", async () => {
      const before = snapshot(db);
      expect((await upload(app, "/api/project-packages/inspect", packageText(), admin(), "application/json")).status).toBe(415);
      expect((await upload(app, "/api/project-packages/library", packageText(), admin(), "text/plain")).status).toBe(415);
      const oversized = await upload(app, "/api/project-packages/library", " ".repeat(MAX_PACKAGE_BYTES + 16));
      expect(oversized.status).toBe(413);
      expect(oversized.body.error).toBe("The request body is too large");

      const doc = JSON.parse(packageText());
      doc.project.files[0].content += "// changed after export";
      const tampered = await upload(app, "/api/project-packages/library", JSON.stringify(doc));
      expect(tampered.status).toBe(422);
      expect(tampered.body.details).toMatchObject({ stage: "validation", problems: expect.arrayContaining([expect.objectContaining({ at: "api/handlers.ts", message: expect.stringMatching(/Checksum does not match/) })]) });

      const granted = JSON.parse(packageText());
      granted.grants = [{ clientId: "c1", routeId: "level" }];
      granted.enabled = true;
      expect((await upload(app, "/api/project-packages/library", JSON.stringify(granted))).status).toBe(422);
      expect((await upload(app, "/api/project-packages/library", packageText().replace('"format":', '"__proto__": {}, "format":'))).status).toBe(422);
      expect((await upload(app, "/api/project-packages/library", "{ not json")).status).toBe(422);
      expect(snapshot(db)).toEqual(before);
    });

    it("is admin only, and closed in the public demo", async () => {
      for (const [method, path] of [["post", "/api/project-packages/inspect"], ["post", "/api/project-packages/library"], ["get", "/api/project-packages/library"], ["get", "/api/project-packages/library/x"], ["delete", "/api/project-packages/library/x"]] as const) {
        const res = await request(app)[method](path).set("Authorization", user()).set("Content-Type", PACKAGE_MEDIA_TYPE).send(method === "post" ? packageText() : undefined);
        expect(res.status, `${method} ${path}`).toBe(403);
      }
      expect((await request(app).post("/api/project-packages/inspect").set("Content-Type", PACKAGE_MEDIA_TYPE).send(packageText())).status).toBe(401);
      const demo = createTestApp(db, new EventEmitter(), { publicDemo: true });
      expect((await upload(demo, "/api/project-packages/inspect", packageText())).status).toBe(403);
      expect((await request(demo).get("/api/automations/any/package").set("Authorization", admin())).status).toBe(403);
    });
  });

  describe("the Library", () => {
    it("stores the verified document exactly, and nothing anywhere else changes or runs", async () => {
      const text = packageText();
      const before = snapshot(db, ["library_projects"]);
      const rules = engine.listRules().length;
      const { result: res, events } = await emittedDuring(() => upload(app, "/api/project-packages/library", text));
      expect(res.status).toBe(201);
      expect(res.body.created).toBe(true);
      expect(res.body.entry).toMatchObject({ packageId: "com.example.water", version: "1.0.0", name: "Water management", importedBy: "admin", documentBytes: Buffer.byteLength(text) });
      expect(snapshot(db, ["library_projects"])).toEqual(before);
      expect(engine.listRules()).toHaveLength(rules);
      expect(events).toEqual([]);
      for (const table of ["automation_rules", "automation_projects", "project_apis", "project_api_snapshots", "api_clients", "api_credentials", "api_grants", "command_records"]) {
        expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 });
      }
      const stored = db.prepare("SELECT document, digest FROM library_projects").get() as { document: string; digest: string };
      expect(stored.document).toBe(text);
      expect(stored.digest).toBe(JSON.parse(text).integrity.document);
    });

    it("cannot be reached through any automation route", async () => {
      const libraryId = (await upload(app, "/api/project-packages/library", packageText())).body.entry.id as string;
      const auth = admin();
      expect((await request(app).get("/api/automations").set("Authorization", auth)).body).toEqual([]);
      expect((await request(app).get(`/api/automations/${libraryId}`).set("Authorization", auth)).status).toBe(404);
      expect((await request(app).get(`/api/automations/${libraryId}/project`).set("Authorization", auth)).status).toBe(404);
      expect((await request(app).patch(`/api/automations/${libraryId}/toggle`).set("Authorization", auth).send({ enabled: true })).status).toBe(404);
      expect((await request(app).post(`/api/automations/${libraryId}/fire`).set("Authorization", auth).send({})).status).toBe(404);
      expect((await request(app).put(`/api/automations/${libraryId}/project`).set("Authorization", auth).set("If-Match", "\"1\"").send(PROJECT)).status).toBe(404);
      expect((await request(app).get(`/api/automations/${libraryId}/package`).set("Authorization", auth)).status).toBe(404);
      expect(engine.getRule(libraryId)).toBeUndefined();
    });

    it("lists, shows read-only source verified again, and deletes only the stored document", async () => {
      const created = await upload(app, "/api/project-packages/library", packageText());
      const id = created.body.entry.id as string;
      const list = await request(app).get("/api/project-packages/library").set("Authorization", admin());
      expect(list.body).toHaveLength(1);
      expect(list.body[0]).not.toHaveProperty("document");
      const shown = await request(app).get(`/api/project-packages/library/${id}`).set("Authorization", admin());
      expect(shown.status).toBe(200);
      expect(shown.body.project.files.find((f: { path: string }) => f.path === "logic/index.ts").content).toBe(PROJECT.files[0]!.content);
      expect(shown.body.requirements).toEqual(METADATA.requirements);
      expect(shown.body.trigger).toEqual({ type: "mqtt", topic: "sensor/tank/#" });

      // A row changed behind the application's back is refused, not shown as verified.
      db.prepare("UPDATE library_projects SET document = replace(document, 'Keeps the header', 'Drains the header') WHERE id = ?").run(id);
      const edited = await request(app).get(`/api/project-packages/library/${id}`).set("Authorization", admin());
      expect(edited.status).toBe(409);
      expect(edited.body.details.reason).toBe("stored-package-invalid");

      expect((await request(app).delete(`/api/project-packages/library/${id}`).set("Authorization", admin())).status).toBe(204);
      expect((await request(app).delete(`/api/project-packages/library/${id}`).set("Authorization", admin())).status).toBe(404);
      expect((await request(app).get(`/api/project-packages/library/${id}`).set("Authorization", admin())).status).toBe(404);
    });

    it("treats the same version and content as the same entry, and a changed one as a conflict", async () => {
      const first = await upload(app, "/api/project-packages/library", packageText());
      const again = await upload(app, "/api/project-packages/library", packageText());
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ created: false, entry: { id: first.body.entry.id } });

      const inspected = await upload(app, "/api/project-packages/inspect", packageText());
      expect(inspected.body.library).toEqual({ libraryId: first.body.entry.id, sameContent: true });

      const changed = packageText({ project: { ...PROJECT, files: PROJECT.files.map((f) => f.path === "lib/units.ts" ? { ...f, content: "export const LITRES = \"litres\";\n" } : f) } });
      const conflict = await upload(app, "/api/project-packages/library", changed);
      expect(conflict.status).toBe(409);
      expect(conflict.body.details).toEqual({ reason: "version-conflict", libraryId: first.body.entry.id });
      expect((await upload(app, "/api/project-packages/inspect", changed)).body.library).toEqual({ libraryId: first.body.entry.id, sameContent: false });

      const newer = await upload(app, "/api/project-packages/library", packageText({ package: { ...METADATA.package, version: "1.1.0" } }));
      expect(newer.status).toBe(201);
      expect(db.prepare("SELECT COUNT(*) AS n FROM library_projects").get()).toEqual({ n: 2 });
    });

    it("resolves simultaneous imports of one version to one entry, the unique key deciding", async () => {
      const text = packageText();
      const changed = packageText({ package: { ...METADATA.package, description: "Another build of the same version" } });
      const [a, b] = await Promise.all([upload(app, "/api/project-packages/library", text), upload(app, "/api/project-packages/library", changed)]);
      expect([a.status, b.status].sort()).toEqual([201, 409]);
      expect(db.prepare("SELECT COUNT(*) AS n FROM library_projects").get()).toEqual({ n: 1 });
      const winner = (db.prepare("SELECT digest FROM library_projects").get() as { digest: string }).digest;
      expect(winner).toBe(JSON.parse(a.status === 201 ? text : changed).integrity.document);
    });

    it("bounds a burst of uploads: each is stored once, refused as a conflict, or told to retry", async () => {
      const text = packageText();
      const results = await Promise.all(Array.from({ length: 6 }, () => upload(app, "/api/project-packages/library", text)));
      for (const res of results) expect([200, 201, 503]).toContain(res.status);
      expect(results.filter((r) => r.status === 201)).toHaveLength(1);
      for (const res of results.filter((r) => r.status === 503)) expect(res.body.details).toEqual({ reason: "busy" });
      expect(db.prepare("SELECT COUNT(*) AS n FROM library_projects").get()).toEqual({ n: 1 });
    });
  });

  it("round-trips from one installation to another without carrying local identity", async () => {
    const { id, revision } = await createProject();
    await putMetadata(id, revision);
    const exported = await request(app).get(`/api/automations/${id}/package`).set("Authorization", admin());

    // Installation B: its own database and app.
    const dbB = freshInstallation();
    testDb = dbB;
    seedUsers(dbB);
    const appB = createTestApp(dbB, new EventEmitter());
    try {
      const imported = await upload(appB, "/api/project-packages/library", exported.text);
      expect(imported.status).toBe(201);
      const shown = await request(appB).get(`/api/project-packages/library/${imported.body.entry.id}`).set("Authorization", admin());
      expect(shown.body.project.files.map((f: { path: string; content: string }) => ({ path: f.path, content: f.content })))
        .toEqual([...PROJECT.files].sort((a, b) => a.path.localeCompare(b.path)));
      expect(shown.body.project).toMatchObject({ logicEntry: "logic/index.ts", uiEntry: "ui/index.tsx" });
      expect(imported.body.entry.id).not.toBe(id);
      expect(dbB.prepare("SELECT COUNT(*) AS n FROM automation_rules").get()).toEqual({ n: 0 });
      expect((appB.locals.engine as AutomationEngine).listRules()).toHaveLength(0);
    } finally {
      cleanup({ databases: [dbB] });
      testDb = db;
    }
  });

  it("leaves automations without package metadata working exactly as before", async () => {
    const { id, revision } = await createProject();
    const saved = await request(app).put(`/api/automations/${id}/project`).set("Authorization", admin()).set("If-Match", `"${revision}"`).send(PROJECT);
    expect(saved.status).toBe(200);
    expect(saved.body.project.revision).toBe(revision + 1);
    expect((await request(app).patch(`/api/automations/${id}/toggle`).set("Authorization", admin()).send({ enabled: false })).status).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS n FROM automation_package_metadata").get()).toEqual({ n: 0 });
  });
});

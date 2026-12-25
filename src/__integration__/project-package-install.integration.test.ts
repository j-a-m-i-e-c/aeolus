// src/__integration__/project-package-install.integration.test.ts — F1 checkpoint 3
// through the real Express stack on a migrated database: installing a Library entry as a
// disabled automation, device role bindings, and the enable guard on every activation path.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { EventEmitter } from "node:events";
import request from "supertest";
import type { Express } from "express";
import { createTestApp, createAuthToken, cleanup } from "../__test-helpers__/index.js";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { eventBus } from "../core/event-bus.js";
import * as projects from "../automations/automation-project.js";
import { AutomationEngine } from "../automations/automation-engine.js";
import { loadUiRules } from "../api/routes/automation.routes.js";
import type { DeviceRegistry } from "../core/device-registry.js";
import { encodeProjectPackage } from "../project-package/package-codec.js";
import { PACKAGE_MEDIA_TYPE, TRUST_NOTICE } from "../api/routes/project-package.routes.js";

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
const operator = () => `Bearer ${createAuthToken({ userId: "u-op", username: "operator", role: "user", groupId: "g-a" })}`;

const ROUTES = JSON.stringify({
  version: 1,
  routes: [{ id: "level", method: "GET", path: "/level", handler: "level", response: { type: "object", properties: { level: { type: "number" } }, required: ["level"], additionalProperties: false } }],
});
const PACKAGE = encodeProjectPackage({
  package: { id: "com.example.water", name: "Water management", version: "1.0.0" },
  project: {
    uiEntry: null,
    files: [
      { path: "logic/index.ts", content: "export default async function run() {\n  const pump = roles.device(\"pump\");\n  if (pump) await devices.action(pump, \"on\");\n}\n" },
      { path: "api/routes.json", content: ROUTES },
      { path: "api/handlers.ts", content: "export function level() { return { level: 1 }; }\n" },
    ],
  },
  trigger: { type: "cron", cronExpression: "*/5 * * * *" },
  requirements: {
    roles: [
      { name: "pump", description: "Fills the tank", deviceType: "pump", capabilities: ["on/off"] },
      { name: "level-sensor", capabilities: [], optional: true },
    ],
    connectors: [],
  },
});
const CRON = { type: "cron", cronExpression: "*/5 * * * *" };

function freshInstallation(): DatabaseType {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db, migrations, { skipCheckpoint: true });
  db.exec(`
    INSERT INTO groups (id, name, created_at) VALUES ('g-a', 'Operators', 1);
    INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-admin', 'admin', 'x', 'admin', 1);
    INSERT INTO users (id, username, password_hash, role, group_id, created_at) VALUES ('u-op', 'operator', 'x', 'user', 'g-a', 1);
    INSERT INTO tabs (id, name, icon, "order", pinned, created_at) VALUES ('tab-a', 'Site', 'layout', 0, 0, 1);
    INSERT INTO group_tab_assignments (group_id, tab_id, permission) VALUES ('g-a', 'tab-a', 'interact');
    INSERT INTO devices (id, name, type, capabilities, state, integration, last_seen) VALUES
      ('pump-a', 'Bore pump', 'pump', '["on/off"]', '{}', 'mqtt', 1),
      ('pump-b', 'Spare pump', 'pump', '["on/off"]', '{}', 'mqtt', 1),
      ('lamp', 'Lamp', 'light', '["on/off"]', '{}', 'mqtt', 1),
      ('tank', 'Tank level', 'sensor', '[]', '{}', 'mqtt', 1);
  `);
  return db;
}

const count = (db: DatabaseType, table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const NO_API_ROWS = ["project_apis", "project_api_snapshots", "api_clients", "api_credentials", "api_grants"];

describe("Installing a Library package as a disabled automation", () => {
  let db: DatabaseType;
  let app: Express;
  let engine: AutomationEngine;
  let registry: DeviceRegistry;
  let libraryId: string;

  beforeEach(async () => {
    db = freshInstallation();
    testDb = db;
    app = createTestApp(db, new EventEmitter());
    engine = app.locals.engine as AutomationEngine;
    registry = app.locals.registry as DeviceRegistry;
    registry.loadFromDb();
    const imported = await request(app).post("/api/project-packages/library").set("Authorization", admin()).set("Content-Type", PACKAGE_MEDIA_TYPE).send(PACKAGE);
    expect(imported.status).toBe(201);
    libraryId = imported.body.entry.id;
  });
  afterEach(() => cleanup({ databases: [db] }));

  const install = (body: Record<string, unknown> = { trigger: CRON, bindings: { pump: "pump-a" } }, auth = admin()) =>
    request(app).post(`/api/project-packages/library/${libraryId}/install`).set("Authorization", auth).send(body);
  const revisionOf = (id: string) => (db.prepare("SELECT revision FROM automation_rules WHERE id = ?").get(id) as { revision: number }).revision;
  /** Enable with the current revision, as the activation screen does; disable without one. */
  const toggle = (id: string, enabled: boolean, auth = admin(), revision?: number) => {
    const req = request(app).patch(`/api/automations/${id}/toggle`).set("Authorization", auth);
    const rev = revision ?? (enabled && revisionOf(id) ? revisionOf(id) : undefined);
    return (rev !== undefined ? req.set("If-Match", `"${rev}"`) : req).send({ enabled });
  };
  const rule = (id: string) => db.prepare("SELECT enabled, authored_unrestricted, owner_tab_id, revision, trigger_type, cron_expression FROM automation_rules WHERE id = ?").get(id) as Record<string, unknown>;
  const bindingsOf = (id: string) => db.prepare("SELECT role, device_id FROM automation_role_bindings WHERE automation_id = ? ORDER BY role").all(id);

  describe("durable installation submissions", () => {
    const submission = { id: "ab".repeat(16), digest: JSON.parse(PACKAGE).integrity.document as string };
    const body = { submission, name: "New pump", trigger: CRON, bindings: { pump: "pump-a", "level-sensor": "tank" } };
    const status = (auth = admin()) => request(app)
      .get(`/api/project-packages/library/${libraryId}/installations/${submission.id}`).set("Authorization", auth);

    it("rechecks competing submissions after compilation, emitting and reconciling once", async () => {
      const original = projects.compileAutomationProject;
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const compile = vi.spyOn(projects, "compileAutomationProject").mockImplementationOnce(async project => {
        await held;
        return original(project);
      });
      const reconcile = vi.spyOn(app.locals.activation, "reconcile");
      const invalidated = vi.fn();
      eventBus.on("configuration:invalidated", invalidated);
      const slow = install(body).then(response => response);
      try {
        await vi.waitFor(() => expect(compile).toHaveBeenCalledOnce());
        await status().expect(404);
        const winner = await install(body).expect(201);
        release();
        const replay = await slow;
        expect(replay.status).toBe(200);
        expect(replay.body).toEqual(winner.body);
        expect(count(db, "automation_rules")).toBe(1);
        expect(count(db, "project_deployments")).toBe(1);
        expect(count(db, "library_install_receipts")).toBe(1);
        expect(invalidated).toHaveBeenCalledOnce();
        expect(reconcile).toHaveBeenCalledOnce();
        expect(engine.listRules()).toEqual([]);
      } finally {
        release();
        await slow;
        compile.mockRestore();
        reconcile.mockRestore();
        eventBus.off("configuration:invalidated", invalidated);
      }
    });

    it("returns the original receipt despite later changes, refuses changed intent and keeps deleted targets retired", async () => {
      const first = await install(body).expect(201);
      const id = first.body.automationId;
      await toggle(id, true).expect(200);
      expect((await status().expect(200)).body).toEqual({ automationId: id, enabled: true, name: body.name });
      registry.remove("pump-a");
      const reordered = { ...body, bindings: { "level-sensor": "tank", pump: "pump-a" } };
      expect((await install(reordered).expect(200)).body).toEqual(first.body);
      expect(rule(id).enabled).toBe(1);
      for (const change of [
        { name: "Different" }, { trigger: { type: "none" } }, { bindings: { pump: "pump-b" } },
        { submission: { ...submission, digest: "00".repeat(32) } },
      ]) await install({ ...body, ...change }).expect(409);
      expect(count(db, "automation_rules")).toBe(1);
      await request(app).delete(`/api/automations/${id}`).set("Authorization", admin()).set("If-Match", '"1"').expect(200);
      await status().expect(410);
      await install(body).expect(410);
      expect(db.prepare("SELECT automation_id, result FROM library_install_receipts").get()).toEqual({ automation_id: null, result: null });
      expect(count(db, "automation_rules")).toBe(0);
    });

    it("isolates admins and allows a deliberate second copy using a fresh ID", async () => {
      db.exec("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-two', 'two', 'x', 'admin', 1)");
      const other = `Bearer ${createAuthToken({ userId: "u-two", username: "two", role: "admin" })}`;
      const first = await install(body).expect(201);
      await status(operator()).expect(403);
      await status(other).expect(404);
      const second = await install(body, other).expect(201);
      const copy = await install({ ...body, submission: { ...submission, id: "10".repeat(16) } }).expect(201);
      expect(new Set([first, second, copy].map(res => res.body.automationId)).size).toBe(3);
      expect((await status(other)).body.automationId).toBe(second.body.automationId);
      expect(engine.listRules()).toEqual([]);
    });

    it("rejects invalid IDs and stale packages, and never commits a keyed install without its receipt", async () => {
      await install({ ...body, submission: { ...submission, id: "bad" } }).expect(400);
      await install({ ...body, submission: { ...submission, digest: "00".repeat(32) } }).expect(409);
      db.exec(`CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON library_install_receipts
        BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END`);
      await install(body).expect(500);
      for (const table of ["automation_rules", "automation_projects", "automation_project_files", "project_deployments",
        "automation_package_metadata", "automation_role_bindings", "library_install_receipts"]) expect(count(db, table), table).toBe(0);
      db.exec("DROP TRIGGER fail_receipt");
      const first = await install(body).expect(201);
      await request(app).delete(`/api/project-packages/library/${libraryId}`).set("Authorization", admin()).expect(204);
      expect((await install(body).expect(200)).body).toEqual(first.body);
    });
  });

  describe.each(["author", "install"])("%s a script automation", route => {
    const submit = (topic: string) => route === "install"
      ? install({ trigger: { type: "shared-state", topic }, bindings: { pump: "pump-a" } })
      : request(app).post("/api/automations").set("Authorization", admin()).send({
          name: "Water", ruleType: "script", triggerType: "shared-state", triggerTopic: topic,
          project: { files: [{ path: "logic/index.ts", content: "export default function run() {}" }] },
        });

    it("validates the reviewed trigger before writing any rule", async () => {
      const refused = await submit("water/tank/#").expect(400);
      expect(refused.body.error).toContain("at most two segments");
      expect(count(db, "automation_rules")).toBe(0);
    });

    it("rolls back the entire creation on failed deployment capture and preserves activation policy on success", async () => {
      const topic = "  water/#  ";
      db.exec(`CREATE TEMP TRIGGER reject_capture BEFORE INSERT ON project_deployments
        BEGIN SELECT RAISE(ABORT, 'simulated history write failure'); END`);
      await submit(topic).expect(500);
      for (const table of ["automation_rules", "automation_projects", "automation_project_files",
        "automation_package_metadata", "automation_role_bindings", "project_deployments"]) {
        expect(count(db, table), table).toBe(0);
      }
      expect(engine.listRules()).toEqual([]);

      db.exec("DROP TRIGGER reject_capture");
      const installed = route === "install";
      const created = await submit(topic).expect(installed ? 201 : 200);
      const id = (installed ? created.body.automationId : created.body.id) as string;
      expect(db.prepare("SELECT trigger_type, trigger_topic, cron_expression, enabled FROM automation_rules WHERE id = ?").get(id))
        .toEqual({ trigger_type: "shared-state", trigger_topic: "water/#", cron_expression: null, enabled: installed ? 0 : 1 });
      expect(engine.listRules().map(rule => rule.id)).toEqual(installed ? [] : [id]);
    });
  });

  it("creates a disabled automation: nothing registered, no timer, command, publication or API", async () => {
    const events: string[] = [];
    const engineEvents: string[] = [];
    const engineBus = (engine as unknown as { eventBus: EventEmitter }).eventBus;
    const spy = vi.spyOn(eventBus, "emit").mockImplementation(function (this: EventEmitter, name: string | symbol) { events.push(String(name)); return true; });
    const engineSpy = vi.spyOn(engineBus, "emit").mockImplementation((name: string | symbol) => { engineEvents.push(String(name)); return true; });
    let res;
    try {
      res = await install();
    } finally {
      spy.mockRestore();
      engineSpy.mockRestore();
    }
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body.automationId as string;
    expect(res.body).toMatchObject({ revision: 1, enabled: false, installedFrom: { libraryId, packageId: "com.example.water", version: "1.0.0" }, activation: { ready: true, problems: [] } });
    expect(res.body.notices[0]).toBe(TRUST_NOTICE);
    expect(res.body.notices.join(" ")).toMatch(/stays unpublished/);
    expect(rule(id)).toMatchObject({ enabled: 0, authored_unrestricted: 1, owner_tab_id: null, revision: 1, trigger_type: "cron", cron_expression: "*/5 * * * *" });
    expect(engine.listRules()).toEqual([]);
    expect(engine.getRule(id)).toBeUndefined();
    expect(events).toEqual(["configuration:invalidated"]);
    expect(engineEvents).toEqual([]);
    expect(count(db, "command_records")).toBe(0);
    for (const table of NO_API_ROWS) expect(count(db, table), table).toBe(0);
    expect(bindingsOf(id)).toEqual([{ role: "pump", device_id: "pump-a" }]);
    const meta = await request(app).get(`/api/automations/${id}/package-metadata`).set("Authorization", admin());
    expect(meta.body).toMatchObject({ package: { id: "com.example.water", version: "1.0.0" }, installedFromDigest: JSON.parse(PACKAGE).integrity.document });
    const project = await request(app).get(`/api/automations/${id}/project`).set("Authorization", admin());
    expect(project.body.files.map((f: { path: string }) => f.path)).toEqual(["api/handlers.ts", "api/routes.json", "logic/index.ts"]);
  });

  it("requires a reviewed trigger, valid bindings and an admin, and commits nothing on refusal", async () => {
    const before = count(db, "automation_rules");
    expect((await install({ bindings: { pump: "pump-a" } })).status).toBe(400);
    expect((await install({ trigger: { type: "cron", cronExpression: "bad" } })).status).toBe(400);
    expect((await install({ trigger: CRON, enabled: true })).status).toBe(400);
    expect((await install({ trigger: CRON, authoredUnrestricted: false })).status).toBe(400);
    for (const [bindings, message] of [
      [{ pump: "missing" }, "No such device"],
      [{ pump: "lamp" }, "The device is a light, not a pump"],
      [{ valve: "pump-a" }, "The package declares no such role"],
    ] as const) {
      const res = await install({ trigger: CRON, bindings });
      expect(res.status).toBe(422);
      expect(res.body.details).toMatchObject({ reason: "invalid-bindings", problems: [expect.objectContaining({ message })] });
    }
    expect((await install(undefined, operator())).status).toBe(403);
    expect((await request(app).post("/api/project-packages/library/nope/install").set("Authorization", admin()).send({ trigger: CRON })).status).toBe(404);
    expect(count(db, "automation_rules")).toBe(before);
    expect(count(db, "automation_package_metadata")).toBe(0);
  });

  it("refuses to enable while a required role is unbound or its device is no longer usable", async () => {
    const res = await install({ trigger: CRON });
    const id = res.body.automationId as string;
    expect(res.body.activation).toEqual({ ready: false, problems: [{ role: "pump", message: "This required role is not bound to a device" }] });
    const refused = await toggle(id, true);
    expect(refused.status).toBe(409);
    expect(refused.body.details).toEqual({ reason: "bindings-incomplete", problems: [{ role: "pump", message: "This required role is not bound to a device" }] });
    expect(rule(id).enabled).toBe(0);
    expect(engine.getRule(id)).toBeUndefined();

    const bound = await request(app).put(`/api/automations/${id}/role-bindings`).set("Authorization", admin()).set("If-Match", "\"1\"").send({ bindings: { pump: "pump-a" } });
    expect(bound.status).toBe(200);
    expect(bound.body).toMatchObject({ revision: 2, activation: { ready: true } });

    // The device changes after binding: no longer a pump with on/off.
    db.prepare("UPDATE devices SET capabilities = '[]' WHERE id = 'pump-a'").run();
    registry.loadFromDb();
    expect((await toggle(id, true)).body.details.problems).toEqual([{ role: "pump", message: "The device does not report on/off" }]);
    expect(engine.getRule(id)).toBeUndefined();
  });

  it("rejects a device that disappears between inspection and enabling, without choosing another", async () => {
    const inspected = await request(app).post("/api/project-packages/inspect").set("Authorization", admin()).set("Content-Type", PACKAGE_MEDIA_TYPE).send(PACKAGE);
    expect(inspected.body.roles[0].candidates.map((c: { id: string }) => c.id)).toEqual(["pump-a", "pump-b"]);
    const id = (await install()).body.automationId as string;
    registry.remove("pump-a");
    const refused = await toggle(id, true);
    expect(refused.status).toBe(409);
    expect(refused.body.details.problems).toEqual([{ role: "pump", message: "The bound device no longer exists" }]);
    expect(bindingsOf(id)).toEqual([{ role: "pump", device_id: "pump-a" }]);
    expect(rule(id).enabled).toBe(0);
    const view = await request(app).get(`/api/automations/${id}/role-bindings`).set("Authorization", admin());
    expect(view.body.bindings[0]).toMatchObject({ role: "pump", deviceId: "pump-a", status: "missing-device" });
    // A device removed before installing is refused at install.
    expect((await install()).status).toBe(422);
  });

  it("enables once required roles are usable, with an optional role left unbound, and publishes nothing", async () => {
    const id = (await install()).body.automationId as string;
    const view = await request(app).get(`/api/automations/${id}/role-bindings`).set("Authorization", admin());
    expect(view.body.bindings[1]).toMatchObject({ role: "level-sensor", optional: true, deviceId: null, status: "unbound" });
    expect(view.body.activation).toEqual({ ready: true, problems: [] });
    expect((await toggle(id, true)).status).toBe(200);
    expect(rule(id).enabled).toBe(1);
    expect(engine.getRule(id)).toBeDefined();
    for (const table of NO_API_ROWS) expect(count(db, table), table).toBe(0);
    // A required role cannot be cleared while it runs.
    const clear = await request(app).put(`/api/automations/${id}/role-bindings`).set("Authorization", admin()).set("If-Match", "\"1\"").send({ bindings: { pump: null } });
    expect(clear.status).toBe(422);
    expect(clear.body.details.problems[0].message).toMatch(/cannot be cleared while the automation is enabled/);
    // Disabling is never blocked by bindings.
    registry.remove("pump-a");
    expect((await toggle(id, false)).status).toBe(200);
    expect(engine.getRule(id)).toBeUndefined();
  });

  describe("enabling against the reviewed revision", () => {
    it("needs If-Match for an installed package, and refuses a stale one with revision-changed", async () => {
      const id = (await install()).body.automationId as string;
      const missing = await request(app).patch(`/api/automations/${id}/toggle`).set("Authorization", admin()).send({ enabled: true });
      expect(missing.status).toBe(428);
      expect((await toggle(id, true, admin(), 7)).body.details).toEqual({ reason: "revision-changed", revision: 1 });
      expect(rule(id).enabled).toBe(0);
      expect((await toggle(id, true, admin(), 1)).status).toBe(200);
      expect(engine.getRule(id)).toBeDefined();
    });

    it("refuses activation after the source changed between review and enabling", async () => {
      const id = (await install()).body.automationId as string;
      const reviewed = revisionOf(id);
      const project = (await request(app).get(`/api/automations/${id}/project`).set("Authorization", admin())).body;
      const edited = project.files.map((f: { path: string; content: string }) => f.path === "logic/index.ts" ? { ...f, content: `${f.content}// edited after review\n` } : f);
      expect((await request(app).put(`/api/automations/${id}/project`).set("Authorization", admin()).set("If-Match", `"${reviewed}"`).send({ files: edited, logicEntry: project.logicEntry, uiEntry: project.uiEntry })).status).toBe(200);
      const stale = await toggle(id, true, admin(), reviewed);
      expect(stale.status).toBe(409);
      expect(stale.body.details).toEqual({ reason: "revision-changed", revision: reviewed + 1 });
      expect(rule(id).enabled).toBe(0);
      expect(engine.getRule(id)).toBeUndefined();
    });

    it("refuses activation after the bindings changed between review and enabling", async () => {
      const id = (await install()).body.automationId as string;
      const reviewed = revisionOf(id);
      expect((await request(app).put(`/api/automations/${id}/role-bindings`).set("Authorization", admin()).set("If-Match", `"${reviewed}"`).send({ bindings: { pump: "pump-b" } })).status).toBe(200);
      expect((await toggle(id, true, admin(), reviewed)).body.details.reason).toBe("revision-changed");
      expect(rule(id).enabled).toBe(0);
      // Reviewing again and enabling the current revision works.
      expect((await toggle(id, true, admin(), reviewed + 1)).status).toBe(200);
    });

    it("checks the revision before the bindings, so a stale review never learns readiness", async () => {
      const id = (await install({ trigger: CRON })).body.automationId as string;
      expect((await toggle(id, true, admin(), 5)).body.details.reason).toBe("revision-changed");
      expect((await toggle(id, true, admin(), 1)).body.details.reason).toBe("bindings-incomplete");
    });

    it("never needs or checks a revision to disable, and enabling does not advance it", async () => {
      const id = (await install()).body.automationId as string;
      expect((await toggle(id, true, admin(), 1)).status).toBe(200);
      expect(revisionOf(id)).toBe(1);
      expect((await request(app).patch(`/api/automations/${id}/toggle`).set("Authorization", admin()).set("If-Match", "\"99\"").send({ enabled: false })).status).toBe(200);
      expect(rule(id).enabled).toBe(0);
    });

    it("offers an activation review: revision, provenance, readiness, candidates and the exact trust notice", async () => {
      const id = (await install({ trigger: CRON })).body.automationId as string;
      const review = await request(app).get(`/api/automations/${id}/activation`).set("Authorization", admin());
      expect(review.status).toBe(200);
      expect(review.headers.etag).toBe('"1"');
      const digest = (db.prepare("SELECT digest FROM library_projects WHERE id = ?").get(libraryId) as { digest: string }).digest;
      expect(review.body).toMatchObject({
        automationId: id, name: "Water management", enabled: false, revision: 1,
        package: { id: "com.example.water", version: "1.0.0" }, installedFrom: { digest },
        activation: { ready: false, problems: [{ role: "pump" }] }, trustNotice: TRUST_NOTICE,
      });
      const [pump, level] = review.body.bindings as Array<{ role: string; status: string; candidates: Array<{ id: string }>; candidateCount: number }>;
      expect(pump).toMatchObject({ role: "pump", status: "unbound", candidateCount: 2 });
      expect(pump!.candidates.map((c) => c.id).sort()).toEqual(["pump-a", "pump-b"]);
      // A role with no type or capabilities can be filled by any present device.
      expect(level).toMatchObject({ role: "level-sensor", candidateCount: 4 });
      // Reading it writes nothing and offers nothing to someone who cannot bind.
      expect(revisionOf(id)).toBe(1);
      expect((await request(app).get(`/api/automations/${id}/activation`).set("Authorization", operator())).status).not.toBe(200);
      expect((await toggle(id, true, admin(), review.body.revision)).body.details.reason).toBe("bindings-incomplete");
      // The list marks it as an installed package, so the dashboard routes enabling to review.
      const listed = (await request(app).get("/api/automations").set("Authorization", admin())).body as Array<{ id: string; package: unknown }>;
      expect(listed.find((entry) => entry.id === id)!.package).toEqual({ installed: true });
      // The Library entry offers the same candidates for installing again.
      const entry = await request(app).get(`/api/project-packages/library/${libraryId}`).set("Authorization", admin());
      expect((entry.body.roles as Array<{ name: string; candidateCount: number }>).map((r) => [r.name, r.candidateCount])).toEqual([["pump", 2], ["level-sensor", 4]]);
    });
  });

  it("gives two installations of one package their own ids and bindings", async () => {
    const first = (await install()).body.automationId as string;
    const second = (await install({ trigger: CRON, name: "Water management (shed)", bindings: { pump: "pump-b", "level-sensor": "tank" } })).body.automationId as string;
    expect(first).not.toBe(second);
    expect(bindingsOf(first)).toEqual([{ role: "pump", device_id: "pump-a" }]);
    expect(bindingsOf(second)).toEqual([{ role: "level-sensor", device_id: "tank" }, { role: "pump", device_id: "pump-b" }]);
    await request(app).put(`/api/automations/${first}/role-bindings`).set("Authorization", admin()).set("If-Match", "\"1\"").send({ bindings: { "level-sensor": "tank" } });
    expect(bindingsOf(second)).toEqual([{ role: "level-sensor", device_id: "tank" }, { role: "pump", device_id: "pump-b" }]);
    expect((db.prepare("SELECT name FROM automation_rules WHERE id = ?").get(second) as { name: string }).name).toBe("Water management (shed)");
  });

  it("keeps bindings out of reach of automation state, interact and package metadata", async () => {
    const id = (await install()).body.automationId as string;
    db.prepare("INSERT INTO automation_tab_assignments (automation_id, tab_id) VALUES (?, 'tab-a')").run(id);
    expect((await toggle(id, true)).status).toBe(200);
    const asOperator = operator();
    expect((await request(app).put(`/api/automations/${id}/state`).set("Authorization", asOperator).send({ key: "pump", value: "pump-b" })).status).toBe(200);
    expect((await request(app).put(`/api/automations/${id}/state`).set("Authorization", asOperator).send({ key: "roles", value: { pump: "pump-b" } })).status).toBe(200);
    await request(app).post(`/api/automations/${id}/fire`).set("Authorization", asOperator).send({ stateSet: { key: "pump", value: "pump-b" } });
    expect((await request(app).put(`/api/automations/${id}/role-bindings`).set("Authorization", asOperator).set("If-Match", "\"1\"").send({ bindings: { pump: "pump-b" } })).status).toBe(403);
    expect((await request(app).put(`/api/automations/${id}/package-metadata`).set("Authorization", asOperator).set("If-Match", "\"1\"").send({})).status).toBe(403);
    expect((await toggle(id, false, asOperator)).status).toBe(403);
    expect(bindingsOf(id)).toEqual([{ role: "pump", device_id: "pump-a" }]);
    expect((app.locals.roleBindings as { resolve(a: string, r: string): string | undefined }).resolve(id, "pump")).toBe("pump-a");
    // Package metadata is not a back door either: it has no bindings field.
    const metadataWithBindings = await request(app).put(`/api/automations/${id}/package-metadata`).set("Authorization", admin()).set("If-Match", "\"1\"")
      .send({ package: { id: "com.example.water", name: "Water", version: "1.0.1" }, requirements: { roles: [{ name: "pump", capabilities: [] }], connectors: [] }, bindings: { pump: "pump-b" } });
    expect(metadataWithBindings.status).toBe(422);
    expect(bindingsOf(id)).toEqual([{ role: "pump", device_id: "pump-a" }]);
  });

  it("cannot be activated by any other route while disabled", async () => {
    const id = (await install({ trigger: CRON })).body.automationId as string;
    const auth = admin();
    expect((await request(app).post(`/api/automations/${id}/fire`).set("Authorization", auth).send({})).status).toBe(404);
    const project = (await request(app).get(`/api/automations/${id}/project`).set("Authorization", auth)).body;
    expect((await request(app).put(`/api/automations/${id}/project`).set("Authorization", auth).set("If-Match", "\"1\"").send({ files: project.files, logicEntry: project.logicEntry, uiEntry: project.uiEntry })).status).toBe(200);
    expect((await request(app).put(`/api/automations/${id}`).set("Authorization", auth).set("If-Match", "\"2\"").send({ name: "Renamed", triggerType: "none" })).status).toBe(200);
    expect(rule(id).enabled).toBe(0);
    expect(engine.getRule(id)).toBeUndefined();
    expect(engine.listRules()).toEqual([]);
  });

  it("does not activate an incomplete installation on restart", async () => {
    const incomplete = (await install({ trigger: CRON })).body.automationId as string;
    const complete = (await install()).body.automationId as string;
    expect((await toggle(complete, true)).status).toBe(200);
    // A restart: a new engine loads the rules from the same database, as src/index.ts does.
    const restarted = new AutomationEngine(new EventEmitter(), { commandService: app.locals.commandService } as never);
    loadUiRules(restarted, db, registry, app.locals.commandService, app.locals.conditionRegistry);
    expect(restarted.listRules().map((r) => r.id)).toEqual([complete]);
    expect(restarted.getRule(incomplete)).toBeUndefined();
    for (const id of [complete]) restarted.unregister(id);
  });

  it("leaves the Project API unpublished, with no slug, client, key or grant, through install and enable", async () => {
    const id = (await install()).body.automationId as string;
    await toggle(id, true);
    for (const table of NO_API_ROWS) expect(count(db, table), table).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM project_api_audit").get()).toEqual({ n: 0 });
  });

  describe("existing automations", () => {
    const createPlain = async () => (await request(app).post("/api/automations").set("Authorization", admin())
      .send({ name: "Plain", ruleType: "script", triggerType: "none", project: { files: [{ path: "logic/index.ts", content: "export default function run() {}" }] } })).body as { id: string; revision: number };

    it("are still created enabled and registered, and toggle as before, with or without If-Match", async () => {
      const { id, revision } = await createPlain();
      expect(rule(id).enabled).toBe(1);
      expect(engine.getRule(id)).toBeDefined();
      const plainToggle = (enabled: boolean) => request(app).patch(`/api/automations/${id}/toggle`).set("Authorization", admin()).send({ enabled });
      expect((await plainToggle(false)).status).toBe(200);
      expect((await plainToggle(true)).status).toBe(200);
      expect((await toggle(id, true, admin(), revision + 3)).body.details.reason).toBe("revision-changed");
      expect(engine.getRule(id)).toBeDefined();
      expect(rule(id).revision).toBe(revision);
      expect((await request(app).get(`/api/automations/${id}/role-bindings`).set("Authorization", admin())).status).toBe(404);
      expect((await request(app).get(`/api/automations/${id}/activation`).set("Authorization", admin())).status).toBe(404);
      const bind = await request(app).put(`/api/automations/${id}/role-bindings`).set("Authorization", admin()).set("If-Match", `"${revision}"`).send({ bindings: { pump: "pump-a" } });
      expect(bind.status).toBe(409);
      expect(bind.body.details.reason).toBe("no-package-metadata");
    });

    it("with package metadata but no roles, toggle exactly as before", async () => {
      const { id, revision } = await createPlain();
      await request(app).put(`/api/automations/${id}/package-metadata`).set("Authorization", admin()).set("If-Match", `"${revision}"`)
        .send({ package: { id: "com.example.plain", name: "Plain", version: "1.0.0" }, requirements: { roles: [], connectors: [] } });
      expect((await toggle(id, false)).status).toBe(200);
      expect((await toggle(id, true)).status).toBe(200);
      // Authored here, so there is no provenance and no imported-code notice.
      const review = await request(app).get(`/api/automations/${id}/activation`).set("Authorization", admin());
      expect(review.body).toMatchObject({ installedFrom: null, trustNotice: null, bindings: [], activation: { ready: true } });
      const listed = (await request(app).get("/api/automations").set("Authorization", admin())).body as Array<{ id: string; package: unknown }>;
      expect(listed.find((entry) => entry.id === id)!.package).toEqual({ installed: false });
    });
  });
});

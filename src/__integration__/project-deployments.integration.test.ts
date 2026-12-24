// src/__integration__/project-deployments.integration.test.ts — F2-D1 through the real
// Express stack on a migrated database: every deployable save records a deployment in
// its own transaction and nothing else does; history stays coherent with what is
// stored; a full history refuses the save atomically; reading follows source-read
// permission; preview is pure.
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
import type { AutomationEngine } from "../automations/automation-engine.js";
import type { DeviceRegistry } from "../core/device-registry.js";
import type { DeploymentLimits, DeploymentStore } from "../project-deployments/deployment-store.js";
import { encodeDeployment } from "../project-deployments/deployment-content.js";
import { compileAutomationProject, readAutomationProject } from "../automations/automation-project.js";
import { createProjectApiStore } from "../project-api/publication-store.js";
import { encodeProjectPackage } from "../project-package/package-codec.js";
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
const operator = () => `Bearer ${createAuthToken({ userId: "u-op", username: "operator", role: "user", groupId: "g-a" })}`;

const ROUTES = JSON.stringify({ version: 1, routes: [{ id: "level", method: "GET", path: "/level", handler: "level", response: { type: "object" } }] });
const logic = (marker: string) => ({ path: "logic/index.ts", content: `export default async function run() { return "${marker}"; }\n` });
const api = (version: number) => [
  { path: "api/routes.json", content: ROUTES },
  { path: "api/handlers.ts", content: `export function level() { return { version: ${version} }; }\n` },
];
const METADATA = {
  package: { id: "com.example.water", name: "Water", version: "1.0.0" },
  requirements: { roles: [{ name: "pump", deviceType: "pump", capabilities: ["on/off"] }], connectors: [] },
};

function freshInstallation(): DatabaseType {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db, migrations, { skipCheckpoint: true });
  db.exec(`
    INSERT INTO groups (id, name, created_at) VALUES ('g-a', 'Operators', 1);
    INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-admin', 'admin', 'x', 'admin', 1);
    INSERT INTO users (id, username, password_hash, role, group_id, created_at) VALUES ('u-op', 'operator', 'x', 'user', 'g-a', 1);
    INSERT INTO devices (id, name, type, capabilities, state, integration, last_seen) VALUES
      ('pump-a', 'Bore pump', 'pump', '["on/off"]', '{}', 'mqtt', 1);
  `);
  return db;
}
const count = (db: DatabaseType, table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("F2-D1 deployment history", () => {
  let db: DatabaseType;
  let app: Express;
  let engine: AutomationEngine;
  let deployments: DeploymentStore;

  function start(limits?: Partial<DeploymentLimits>, publicDemo = false) {
    db = freshInstallation();
    testDb = db;
    app = createTestApp(db, new EventEmitter(), { deploymentLimits: limits, publicDemo });
    engine = app.locals.engine as AutomationEngine;
    deployments = app.locals.deployments as DeploymentStore;
    (app.locals.registry as DeviceRegistry).loadFromDb();
  }
  afterEach(() => cleanup({ engines: [engine], databases: [db] }));

  const revisionOf = (id: string) => (db.prepare("SELECT revision FROM automation_rules WHERE id = ?").get(id) as { revision: number }).revision;
  const create = async (files: Array<{ path: string; content: string }>, trigger: Record<string, unknown> = { triggerType: "mqtt", triggerTopic: "sensor/tank" }) => {
    const res = await request(app).post("/api/automations").set("Authorization", admin()).send({ name: "Water", ruleType: "script", ...trigger, project: { files } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.id as string;
  };
  const putProject = (id: string, files: Array<{ path: string; content: string }>, revision = revisionOf(id)) =>
    request(app).put(`/api/automations/${id}/project`).set("Authorization", admin()).set("If-Match", `"${revision}"`).send({ files });
  const putRule = (id: string, body: Record<string, unknown>) =>
    request(app).put(`/api/automations/${id}`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send(body);
  const history = (id: string) => deployments.list(id, { limit: 100 });
  const origins = (id: string) => history(id).map((d) => `${d.generation}:${d.origin}`).reverse();
  /** The newest deployment is exactly what is stored, and no later than the revision. */
  const expectCoherent = (id: string) => {
    const newest = deployments.newest(id)!;
    expect(newest.fingerprint, "newest deployment matches what is stored").toBe(deployments.currentContent(id)!.fingerprint);
    expect(newest.authoringRevision).toBeLessThanOrEqual(revisionOf(id));
  };

  describe("capture", () => {
    beforeEach(() => start());

    it.each(["project", "rule"])("rolls back a %s save if deployment capture fails", async route => {
      const id = await create([logic("original")]);
      const readRule = () => db.prepare("SELECT * FROM automation_rules WHERE id = ?").get(id);
      const rule = readRule();
      const original = readAutomationProject(db, id);
      const files = [logic("updated")];
      const save = () => route === "project"
        ? putProject(id, files)
        : putRule(id, { name: "Changed", triggerTopic: "sensor/updated", project: { files } });

      db.exec(`CREATE TEMP TRIGGER reject_capture BEFORE INSERT ON project_deployments
        BEGIN SELECT RAISE(ABORT, 'simulated history write failure'); END`);
      await save().expect(500);
      expect(readRule()).toEqual(rule);
      expect(readAutomationProject(db, id)).toEqual(original);
      expect(origins(id)).toEqual(["1:created"]);
      expectCoherent(id);

      db.exec("DROP TRIGGER reject_capture");
      await save().expect(200);
      expect(revisionOf(id)).toBe(2);
      expect(origins(id)).toEqual(["1:created", "2:source"]);
      expectCoherent(id);
    });

    it("records every deployable save in its own transaction, and nothing for renames, bindings, enablement or refusals", async () => {
      const id = await create([logic("v1")]);
      expect(origins(id)).toEqual(["1:created"]);
      expect(history(id)[0]).toMatchObject({ authoringRevision: 1, createdBy: "u-admin", current: true });
      expectCoherent(id);

      expect((await putProject(id, [logic("v2")])).status).toBe(200);
      expect(origins(id)).toEqual(["1:created", "2:source"]);
      expect(history(id)[0]!.authoringRevision).toBe(revisionOf(id));
      expectCoherent(id);

      // Saving unchanged source and renaming advance the revision but change no deployable content.
      expect((await putProject(id, [logic("v2")])).status).toBe(200);
      expect((await putRule(id, { name: "Renamed", triggerType: "mqtt", triggerTopic: "sensor/tank" })).status).toBe(200);
      expect(origins(id)).toEqual(["1:created", "2:source"]);
      expect(revisionOf(id)).toBe(4);
      expectCoherent(id);

      // A trigger change is deployable.
      expect((await putRule(id, { name: "Renamed", triggerType: "cron", cronExpression: "*/5 * * * *" })).status).toBe(200);
      expect(origins(id)).toEqual(["1:created", "2:source", "3:source"]);
      expect(deployments.get(id, 3)!.content.trigger).toMatchObject({ type: "cron", cronExpression: "*/5 * * * *" });
      expectCoherent(id);

      // Package metadata is deployable even though no compiled code changes.
      const compiledBefore = (db.prepare("SELECT compiled_js FROM automation_rules WHERE id = ?").get(id) as { compiled_js: string }).compiled_js;
      expect((await request(app).put(`/api/automations/${id}/package-metadata`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send(METADATA)).status).toBe(200);
      expect(origins(id)).toEqual(["1:created", "2:source", "3:source", "4:metadata"]);
      expect(deployments.get(id, 4)!.content.declarations).toEqual(METADATA);
      expect((db.prepare("SELECT compiled_js FROM automation_rules WHERE id = ?").get(id) as { compiled_js: string }).compiled_js).toBe(compiledBefore);
      expectCoherent(id);

      // Bindings and enablement are local and runtime: no deployment, and no device id in history.
      expect((await request(app).put(`/api/automations/${id}/role-bindings`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({ bindings: { pump: "pump-a" } })).status).toBe(200);
      expect((await request(app).patch(`/api/automations/${id}/toggle`).set("Authorization", admin()).send({ enabled: false })).status).toBe(200);
      expect((await request(app).patch(`/api/automations/${id}/toggle`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({ enabled: true })).status).toBe(200);
      expect(origins(id)).toHaveLength(4);
      expect(db.prepare("SELECT COUNT(*) AS n FROM project_deployments WHERE content LIKE '%pump-a%'").get()).toEqual({ n: 0 });
      expectCoherent(id);

      // A stale or failing save records nothing.
      expect((await putProject(id, [logic("stale")], 1)).status).toBe(409);
      expect((await putProject(id, [{ path: "logic/index.ts", content: "export default function run( {" }])).status).toBe(400);
      expect(origins(id)).toHaveLength(4);
      expectCoherent(id);

      // History goes with the automation.
      expect((await request(app).delete(`/api/automations/${id}`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`)).status).toBe(200);
      expect(count(db, "project_deployments")).toBe(0);
    });

    it("records an installation as its first deployment, with the original provenance and no bindings", async () => {
      const text = encodeProjectPackage({ package: METADATA.package, project: { files: [logic("installed")] }, trigger: { type: "none" }, requirements: METADATA.requirements });
      const imported = await request(app).post("/api/project-packages/library").set("Authorization", admin()).set("Content-Type", PACKAGE_MEDIA_TYPE).send(text);
      const installed = await request(app).post(`/api/project-packages/library/${imported.body.entry.id}/install`).set("Authorization", admin()).send({ trigger: { type: "none" }, bindings: { pump: "pump-a" } });
      expect(installed.status, JSON.stringify(installed.body)).toBe(201);
      const id = installed.body.automationId as string;
      expect(history(id)).toEqual([expect.objectContaining({ generation: 1, origin: "installed", provenanceDigest: imported.body.entry.digest, authoringRevision: 1 })]);
      expect(deployments.get(id, 1)!.content.declarations).toEqual(METADATA);
      expect(JSON.stringify(deployments.get(id, 1)!.content)).not.toContain("pump-a");
      expectCoherent(id);

      // Later source and metadata edits keep the original provenance.
      expect((await putProject(id, [logic("edited after install")])).status).toBe(200);
      const bumped = { ...METADATA, package: { ...METADATA.package, version: "1.1.0" } };
      expect((await request(app).put(`/api/automations/${id}/package-metadata`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send(bumped)).status).toBe(200);
      const digest = imported.body.entry.digest as string;
      expect(history(id).map((d) => [d.generation, d.origin, d.provenanceDigest])).toEqual([[3, "metadata", digest], [2, "source", digest], [1, "installed", digest]]);
      // It records where the automation came from, not that the edited source matches it.
      expect(history(id).map((d) => d.fingerprint)).not.toContain(digest);
      expect(new Set(history(id).map((d) => d.fingerprint)).size).toBe(3);
      expectCoherent(id);
    });

    it("keeps no history for form rules", async () => {
      db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at, action_type, action_target, action_params) VALUES ('form', 'Lamp', 't', 'form', 1, 1, 'toggle', 'light/x', '{}')").run();
      const res = await request(app).get("/api/automations/form/deployments").set("Authorization", admin());
      expect(res.body).toMatchObject({ supported: false, deployments: [] });
      const preview = await request(app).post("/api/automations/form/deployments/preview").set("Authorization", admin()).send({ fromGeneration: 1 });
      expect(preview.status).toBe(409);
      expect(preview.body.details.reason).toBe("not-a-project");
    });
  });

  describe("quota", () => {
    it("refuses a save when protected history fills the installation, changing nothing, and succeeds once a pin is removed", async () => {
      start({ installationBytes: 30_000, pinReserveBytes: 0 });
      const a = await create([logic("a1"), { path: "lib/pad.ts", content: `export const pad = "${"a".repeat(10_000)}";\n` }]);
      expect((await request(app).post(`/api/automations/${a}/deployments/1/pin`).set("Authorization", admin()).send({ pinned: true })).status).toBe(200);
      const b = await create([logic("b1")]);
      const before = {
        deployments: db.prepare("SELECT * FROM project_deployments ORDER BY id").all(),
        rule: db.prepare("SELECT * FROM automation_rules WHERE id = ?").get(a),
        files: readAutomationProject(db, a),
        compiled: engine.getRule(a)!.compiled_js,
      };
      const events: string[] = [];
      const spy = vi.spyOn(eventBus, "emit").mockImplementation((name: string | symbol) => { events.push(String(name)); return true; });
      let refused;
      try {
        refused = await putProject(a, [logic("a2"), { path: "lib/pad.ts", content: `export const pad = "${"b".repeat(20_000)}";\n` }]);
      } finally {
        spy.mockRestore();
      }
      expect(refused.status).toBe(409);
      expect(refused.body.details).toMatchObject({ reason: "history-full", limit: "installation-bytes" });
      expect(refused.body.error).toMatch(/Unpin/);
      expect(events).toEqual([]);
      expect(db.prepare("SELECT * FROM project_deployments ORDER BY id").all()).toEqual(before.deployments);
      expect(db.prepare("SELECT * FROM automation_rules WHERE id = ?").get(a)).toEqual(before.rule);
      expect(readAutomationProject(db, a)).toEqual(before.files);
      expect(engine.getRule(a)!.compiled_js).toBe(before.compiled);

      expect((await request(app).post(`/api/automations/${a}/deployments/1/pin`).set("Authorization", admin()).send({ pinned: false })).status).toBe(200);
      expect((await putProject(a, [logic("a2"), { path: "lib/pad.ts", content: `export const pad = "${"b".repeat(20_000)}";\n` }])).status).toBe(200);
      expect(origins(a)).toEqual(["2:source"]);
      expect(origins(b)).toEqual(["1:created"]);
      expectCoherent(a);
    });

    it("refuses a pin that would leave no room for the next save, without advancing the revision", async () => {
      start({ perAutomationCount: 2 });
      const id = await create([logic("v1")]);
      await putProject(id, [logic("v2")]);
      const revision = revisionOf(id);
      const pin = (generation: number, pinned = true) => request(app).post(`/api/automations/${id}/deployments/${generation}/pin`).set("Authorization", admin()).send({ pinned });
      expect((await pin(1)).body.deployment).toMatchObject({ generation: 1, pinned: true });
      const refused = await pin(2);
      expect(refused.status).toBe(409);
      expect(refused.body.details.reason).toBe("pin-limit");
      expect(revisionOf(id)).toBe(revision);
      // The next save still fits, by pruning the unpinned generation.
      expect((await putProject(id, [logic("v3")])).status).toBe(200);
      expect(origins(id)).toEqual(["1:created", "3:source"]);
      expect((await pin(9)).status).toBe(404);
      expect((await request(app).post(`/api/automations/${id}/deployments/x/pin`).set("Authorization", admin()).send({ pinned: true })).status).toBe(400);
      expect((await request(app).post(`/api/automations/${id}/deployments/1/pin`).set("Authorization", admin()).send({ pinned: "yes" })).status).toBe(400);
    });
  });

  describe("reading and preview", () => {
    beforeEach(() => start());

    it("lists and reads history with source-read permission only, never cached", async () => {
      const id = await create([logic("v1")]);
      await putProject(id, [logic("v2"), { path: "lib/secret.ts", content: "export const token = \"literal-from-the-author\";\n" }]);
      const list = await request(app).get(`/api/automations/${id}/deployments?limit=1`).set("Authorization", admin());
      expect(list.status).toBe(200);
      expect(list.headers["cache-control"]).toBe("no-store");
      expect(list.body).toMatchObject({ supported: true, revision: revisionOf(id), deployments: [{ generation: 2, current: true }], usage: { count: 2 } });
      expect(JSON.stringify(list.body)).not.toContain("literal-from-the-author");
      const older = await request(app).get(`/api/automations/${id}/deployments?before=2`).set("Authorization", admin());
      expect(older.body.deployments.map((d: { generation: number }) => d.generation)).toEqual([1]);
      const read = await request(app).get(`/api/automations/${id}/deployments/2`).set("Authorization", admin());
      expect(read.headers["cache-control"]).toBe("no-store");
      expect(read.body.content.project.files).toContainEqual({ path: "lib/secret.ts", content: "export const token = \"literal-from-the-author\";\n" });

      for (const path of [`/api/automations/${id}/deployments`, `/api/automations/${id}/deployments/1`]) {
        expect((await request(app).get(path).set("Authorization", operator())).status, path).toBe(403);
      }
      expect((await request(app).post(`/api/automations/${id}/deployments/1/pin`).set("Authorization", operator()).send({ pinned: true })).status).toBe(403);
      expect((await request(app).post(`/api/automations/${id}/deployments/preview`).set("Authorization", operator()).send({ fromGeneration: 1 })).status).toBe(403);
      expect((await request(app).get(`/api/automations/${id}/deployments/9`).set("Authorization", admin())).status).toBe(404);
      expect((await request(app).get(`/api/automations/${id}/deployments/0`).set("Authorization", admin())).status).toBe(400);
      expect((await request(app).get(`/api/automations/${id}/deployments?limit=0`).set("Authorization", admin())).status).toBe(400);
      expect((await request(app).get(`/api/automations/${id}/deployments?before=x`).set("Authorization", admin())).status).toBe(400);
      expect((await request(app).get("/api/automations/missing/deployments").set("Authorization", admin())).status).toBe(404);
    });

    it("previews a historical version purely: file diff, the trigger and condition pair, and identity with the current version", async () => {
      const id = await create([logic("v1"), { path: "lib/old.ts", content: "export const old = 1;\n" }]);
      await putProject(id, [logic("v2"), { path: "lib/new.ts", content: "export const added = 2;\n" }]);
      await putRule(id, { name: "Water", triggerType: "cron", cronExpression: "0 * * * *" });
      const stored = () => ({
        rules: db.prepare("SELECT * FROM automation_rules").all(),
        files: db.prepare("SELECT * FROM automation_project_files ORDER BY path").all(),
        deployments: db.prepare("SELECT * FROM project_deployments ORDER BY id").all(),
        registered: engine.listRules().map((r) => r.compiled_js),
      });
      const before = stored();
      const events: string[] = [];
      const spy = vi.spyOn(eventBus, "emit").mockImplementation((name: string | symbol) => { events.push(String(name)); return true; });
      let preview;
      let historical;
      let current;
      try {
        preview = await request(app).post(`/api/automations/${id}/deployments/preview`).set("Authorization", admin()).send({ fromGeneration: 1 });
        historical = await request(app).post(`/api/automations/${id}/deployments/preview`).set("Authorization", admin()).send({ fromGeneration: 1, trigger: "historical" });
        current = await request(app).post(`/api/automations/${id}/deployments/preview`).set("Authorization", admin()).send({ fromGeneration: 3 });
      } finally {
        spy.mockRestore();
      }
      expect(events).toEqual([]);
      expect(stored()).toEqual(before);

      expect(preview.status, JSON.stringify(preview.body)).toBe(200);
      expect(preview.body).toMatchObject({
        basedOnRevision: revisionOf(id), fromGeneration: 1, currentGeneration: 3, identicalToCurrent: false, compile: { ok: true },
        trigger: {
          selected: "current", differs: true,
          current: { trigger: { type: "cron", cronExpression: "0 * * * *" }, condition: null },
          historical: { trigger: { type: "mqtt", topic: "sensor/tank" }, condition: null },
        },
        declarations: { current: null, restored: null, rolesAdded: [], rolesRemoved: [] },
        api: { declares: false, published: false },
      });
      expect(preview.body.files).toEqual([
        { path: "lib/new.ts", change: "removed", currentBytes: 24, restoredBytes: null },
        { path: "lib/old.ts", change: "added", currentBytes: null, restoredBytes: 22 },
        { path: "logic/index.ts", change: "changed", currentBytes: Buffer.byteLength(logic("v2").content), restoredBytes: Buffer.byteLength(logic("v1").content) },
      ]);
      // Taking the historical pair reproduces generation 1 exactly.
      expect(historical.body.candidateFingerprint).toBe(deployments.get(id, 1)!.fingerprint);
      expect(current.body.identicalToCurrent).toBe(true);
      expect(current.body.files.every((f: { change: string }) => f.change === "unchanged")).toBe(true);

      expect((await request(app).post(`/api/automations/${id}/deployments/preview`).set("Authorization", admin()).send({ fromGeneration: 9 })).status).toBe(404);
      expect((await request(app).post(`/api/automations/${id}/deployments/preview`).set("Authorization", admin()).send({ fromGeneration: 1, trigger: "both" })).status).toBe(400);
    });

    it("reports a historical version that no longer compiles, without failing the preview", async () => {
      const id = await create([logic("v1")]);
      const broken = encodeDeployment({ ...deployments.get(id, 1)!.content, project: { logicEntry: "logic/index.ts", uiEntry: null, files: [{ path: "logic/index.ts", content: "export default function run( {" }] } });
      db.prepare(`INSERT INTO project_deployments (id, automation_id, generation, origin, authoring_revision, fingerprint, content, content_bytes, created_by, created_at)
        VALUES ('old', ?, 5, 'source', 1, ?, ?, ?, 'u-admin', 1)`).run(id, broken.fingerprint, broken.json, broken.bytes);
      const preview = await request(app).post(`/api/automations/${id}/deployments/preview`).set("Authorization", admin()).send({ fromGeneration: 5 });
      expect(preview.status).toBe(200);
      expect(preview.body.compile.ok).toBe(false);
      expect(preview.body.compile.problems.length).toBeGreaterThan(0);
    });

    it("previews roles against current bindings, and the API against the published snapshot, without publishing", async () => {
      const id = await create([logic("v1"), ...api(1)]);
      const publications = createProjectApiStore(db);
      const ctx = { actor: { userId: "u-admin", username: "admin" }, requestId: "d1" };
      publications.setSlug(id, "water", ctx);
      const stored = readAutomationProject(db, id)!;
      const compiled = await compileAutomationProject({ files: stored.files });
      const snapshot = publications.publish(id, compiled.api!, stored.revision, compiled.api!.contentHash, ctx);
      await request(app).put(`/api/automations/${id}/package-metadata`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send(METADATA);
      await request(app).put(`/api/automations/${id}/role-bindings`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({ bindings: { pump: "pump-a" } });
      await putProject(id, [logic("v1"), ...api(2)]);
      expect(origins(id)).toEqual(["1:created", "2:metadata", "3:source"]);
      const preview = (generation: number) => request(app).post(`/api/automations/${id}/deployments/preview`).set("Authorization", admin()).send({ fromGeneration: generation });

      const first = (await preview(1)).body;
      expect(first.declarations).toMatchObject({ current: METADATA.package, restored: null, rolesAdded: [], rolesRemoved: ["pump"] });
      expect(first.bindings).toEqual([]);
      expect(first.api).toMatchObject({ declares: true, routes: ["level"], published: true, matchesPublished: true, republishRequired: false });

      const withRole = (await preview(2)).body;
      expect(withRole.bindings).toEqual([expect.objectContaining({ role: "pump", deviceId: "pump-a", status: "bound" })]);
      expect(withRole.activation).toEqual({ ready: true, problems: [] });

      const latest = (await preview(3)).body;
      expect(latest.api).toMatchObject({ matchesPublished: false, republishRequired: true });

      // Nothing moved the approval.
      expect(publications.get(id)!.publishedSnapshotId).toBe(snapshot.id);
      expect(count(db, "project_api_snapshots")).toBe(1);
    });
  });

  it("is refused in the public demo", async () => {
    start(undefined, true);
    db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at) VALUES ('a1', 'A', '', 'script', 1, 1)").run();
    expect((await request(app).get("/api/automations/a1/deployments").set("Authorization", admin())).status).toBe(403);
  });
});

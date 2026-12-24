// src/__integration__/f2-d3-restore.integration.test.ts — F2-D3 restore through the real
// Express stack on a migrated database.
//
//   forward      a restore is a new generation with the old source and declarations,
//                advancing the revision; the current trigger and condition stay unless
//                the historical pair is chosen;
//   untouched    every table a restore must not change is byte-for-byte the same: state,
//                Shared State, Data Store, evidence, published API snapshots, clients,
//                keys, grants and machine access;
//   bindings     current bindings are kept; only undeclared roles lose theirs; an enabled
//                restore that cannot fill a required role is refused; no device is chosen;
//   refusals     a stale revision, an identical version, a version that no longer
//                compiles, full history, permission and the public demo change nothing,
//                and the current version keeps running;
//   concurrency  two restores from one preview, or a restore and a save: exactly one wins.
import { describe, it, expect, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { EventEmitter } from "node:events";
import request from "supertest";
import type { Express } from "express";
import { createTestApp, createAuthToken, cleanup, createTestDataStore } from "../__test-helpers__/index.js";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import type { AutomationEngine } from "../automations/automation-engine.js";
import type { AutomationStateStore } from "../automations/automation-state-store.js";
import type { DeviceRegistry } from "../core/device-registry.js";
import type { DeploymentLimits, DeploymentStore } from "../project-deployments/deployment-store.js";
import type { ActivationService } from "../project-deployments/activation-service.js";
import { encodeDeployment } from "../project-deployments/deployment-content.js";
import { compileAutomationProject, readAutomationProject } from "../automations/automation-project.js";
import { createProjectApiStore } from "../project-api/publication-store.js";
import { createApiAccessStore } from "../project-api/access-store.js";
import { SharedStateStore } from "../shared-state/shared-state-store.js";
import type { DataStore } from "../data-store/data-store.js";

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
const AUDIT = { actor: { userId: "u-admin", username: "admin" }, requestId: "d3" };
const logic = (marker: string) => ({ path: "logic/index.ts", content: `export default async function run() { return "${marker}"; }\n` });
const ROUTES = JSON.stringify({ version: 1, routes: [{ id: "level", method: "GET", path: "/level", handler: "level", response: { type: "object" } }] });
const api = (version: number) => [
  { path: "api/routes.json", content: ROUTES },
  { path: "api/handlers.ts", content: `export function level() { return { version: ${version} }; }\n` },
];
const role = (name: string, deviceType: string, optional = false) => ({ name, deviceType, capabilities: ["on/off"], ...(optional ? { optional } : {}) });
const metadata = (roles: Array<ReturnType<typeof role>>) => ({
  package: { id: "com.example.water", name: "Water", version: "1.0.0" },
  requirements: { roles, connectors: [] },
});
/** Tables a restore may write. Every other table must be byte-for-byte unchanged. */
const RESTORE_WRITES = new Set(["automation_rules", "automation_projects", "automation_project_files", "project_deployments", "automation_package_metadata", "automation_role_bindings"]);

function freshInstallation(): DatabaseType {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db, migrations, { skipCheckpoint: true });
  db.exec(`
    INSERT INTO groups (id, name, created_at) VALUES ('g-a', 'Operators', 1);
    INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-admin', 'admin', 'x', 'admin', 1);
    INSERT INTO users (id, username, password_hash, role, group_id, created_at) VALUES ('u-op', 'operator', 'x', 'user', 'g-a', 1);
    INSERT INTO devices (id, name, type, capabilities, state, integration, last_seen) VALUES
      ('pump-a', 'Bore pump', 'pump', '["on/off"]', '{}', 'mqtt', 1),
      ('pump-b', 'Spare pump', 'pump', '["on/off"]', '{}', 'mqtt', 1),
      ('valve-a', 'Main valve', 'valve', '["on/off"]', '{}', 'mqtt', 1);
  `);
  return db;
}

describe("F2-D3 restore through the routes", () => {
  let db: DatabaseType;
  let app: Express;
  let engine: AutomationEngine;
  let deployments: DeploymentStore;
  let activation: ActivationService;
  const dataStores: DataStore[] = [];

  function start(options: { limits?: Partial<DeploymentLimits>; publicDemo?: boolean } = {}) {
    db = freshInstallation();
    testDb = db;
    app = createTestApp(db, new EventEmitter(), { deploymentLimits: options.limits, publicDemo: options.publicDemo });
    engine = app.locals.engine as AutomationEngine;
    deployments = app.locals.deployments as DeploymentStore;
    activation = app.locals.activation as ActivationService;
    (app.locals.registry as DeviceRegistry).loadFromDb();
  }
  afterEach(() => cleanup({ engines: [engine], dataStores: dataStores.splice(0), databases: [db] }));

  const revisionOf = (id: string) => (db.prepare("SELECT revision FROM automation_rules WHERE id = ?").get(id) as { revision: number }).revision;
  const create = async (files: Array<{ path: string; content: string }>, trigger: Record<string, unknown> = { triggerType: "mqtt", triggerTopic: "sensor/tank" }) => {
    const res = await request(app).post("/api/automations").set("Authorization", admin()).send({ name: "Water", ruleType: "script", ...trigger, project: { files } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.id as string;
  };
  const putProject = (id: string, files: Array<{ path: string; content: string }>) =>
    request(app).put(`/api/automations/${id}/project`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({ files });
  const putRule = (id: string, body: Record<string, unknown>) =>
    request(app).put(`/api/automations/${id}`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send(body);
  const putMetadata = (id: string, body: Record<string, unknown>) =>
    request(app).put(`/api/automations/${id}/package-metadata`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send(body);
  const bind = (id: string, bindings: Record<string, string | null>) =>
    request(app).put(`/api/automations/${id}/role-bindings`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({ bindings });
  const preview = (id: string, fromGeneration: number, trigger?: "current" | "historical") =>
    request(app).post(`/api/automations/${id}/deployments/preview`).set("Authorization", admin()).send({ fromGeneration, ...(trigger ? { trigger } : {}) });
  const restore = (id: string, generation: number, revision: number | null, body: Record<string, unknown> = {}, auth = admin()) => {
    const call = request(app).post(`/api/automations/${id}/deployments/${generation}/restore`).set("Authorization", auth);
    return (revision === null ? call : call.set("If-Match", `"${revision}"`)).send(body);
  };
  const logicOf = (id: string) => readAutomationProject(db, id)!.files.find((f) => f.path === "logic/index.ts")!.content;
  const tables = () => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").pluck().all() as string[];
  /** Every table a restore must not touch, row for row. */
  const untouched = () => Object.fromEntries(tables().filter((t) => !RESTORE_WRITES.has(t)).map((t) => [t, db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all()]));
  const historyRows = () => db.prepare("SELECT * FROM project_deployments ORDER BY automation_id, generation").all();
  const authority = (id: string) => db.prepare("SELECT authored_unrestricted, owner_tab_id, enabled, name FROM automation_rules WHERE id = ?").get(id);

  it("restores an earlier version as a new forward deployment, keeping the current trigger, and changes nothing else", async () => {
    start();
    const id = await create([logic("v1")]);
    expect((await putProject(id, [logic("v2")])).status).toBe(200);
    expect((await putRule(id, { name: "Water", triggerType: "cron", cronExpression: "*/5 * * * *" })).status).toBe(200);
    // Runtime records that a restore must leave alone.
    (app.locals.stateStore as AutomationStateStore).set(id, "level", 42);
    new SharedStateStore(db, new EventEmitter()).set("site", "tank", { level: 42 });
    const dataStore = createTestDataStore(db, new EventEmitter());
    dataStores.push(dataStore);
    dataStore.write("readings", { level: 42 });
    db.prepare(`INSERT INTO execution_history (id, rule_id, rule_name, rule_type, trigger_topic, success, duration_ms, actions, timestamp, deployment_generation)
      VALUES ('e1', ?, 'Water', 'script', 'sensor/tank', 1, 3, '[]', 10, 2)`).run(id);
    db.prepare(`INSERT INTO command_records (command_id, source_kind, rule_id, target_device_id, action_type, effective_tier, lifecycle_state, requested_at, deployment_generation)
      VALUES ('c1', 'automation', ?, 'pump-a', 'device_action', 'dispatch', 'DISPATCHED', 10, 2)`).run(id);

    const previewed = await preview(id, 1);
    expect(previewed.body).toMatchObject({ fromGeneration: 1, currentGeneration: 3, running: 0, restoring: false, runtime: { state: "running", generation: 3 } });
    const before = { others: untouched(), history: historyRows(), authority: authority(id) };

    const restored = await restore(id, 1, previewed.body.basedOnRevision, { note: "v2 broke the schedule" });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body).toMatchObject({
      revision: previewed.body.basedOnRevision + 1,
      deployment: { generation: 4, origin: "restored", restoredFromGeneration: 1, note: "v2 broke the schedule", current: true, createdBy: "u-admin" },
      runtime: { state: "running", generation: 4 },
    });
    // The response is a summary: no source.
    expect(JSON.stringify(restored.body)).not.toContain("export default");

    expect(logicOf(id)).toBe(logic("v1").content);
    expect(deployments.newest(id)!.fingerprint).toBe(previewed.body.candidateFingerprint);
    expect(deployments.get(id, 4)!.content.trigger).toMatchObject({ type: "cron", cronExpression: "*/5 * * * *" });
    expect(engine.getRule(id)?.deploymentGeneration).toBe(4);
    expect(engine.hasCronTimer(id)).toBe(true);
    expect(revisionOf(id)).toBe(previewed.body.basedOnRevision + 1);

    // History only grew; nothing else moved.
    expect(historyRows().slice(0, 3)).toEqual(before.history);
    expect(untouched()).toEqual(before.others);
    expect(authority(id)).toEqual(before.authority);

    // The historical pair is an explicit choice, and reproduces generation 1 exactly.
    const historical = await preview(id, 1, "historical");
    expect(historical.body.candidateFingerprint).toBe(deployments.get(id, 1)!.fingerprint);
    const again = await restore(id, 1, historical.body.basedOnRevision, { trigger: "historical" });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(deployments.newest(id)).toMatchObject({ generation: 5, fingerprint: deployments.get(id, 1)!.fingerprint });
    expect(engine.hasCronTimer(id)).toBe(false);
    expect(engine.getRule(id)).toMatchObject({ topic: "sensor/tank", deploymentGeneration: 5 });
    const listed = await request(app).get(`/api/automations/${id}/deployments`).set("Authorization", admin());
    expect(listed.body.deployments.map((d: { generation: number; origin: string; current: boolean }) => [d.generation, d.origin, d.current])).toEqual([
      [5, "restored", true], [4, "restored", false], [3, "source", false], [2, "source", false], [1, "created", false],
    ]);
  });

  it("requires the previewed revision, and refuses a stale one without changing anything", async () => {
    start();
    const id = await create([logic("v1")]);
    await putProject(id, [logic("v2")]);
    const previewed = await preview(id, 1);
    expect((await restore(id, 1, null)).status).toBe(428);
    expect((await restore(id, 1, previewed.body.basedOnRevision + 7)).body.details).toMatchObject({ reason: "revision-changed", revision: previewed.body.basedOnRevision });

    // A save after the preview makes the preview stale.
    await putProject(id, [logic("v3")]);
    const before = historyRows();
    const stale = await restore(id, 1, previewed.body.basedOnRevision);
    expect(stale.status).toBe(409);
    expect(stale.body.details).toMatchObject({ reason: "revision-changed", revision: revisionOf(id) });
    expect(historyRows()).toEqual(before);
    expect(logicOf(id)).toBe(logic("v3").content);
    expect(activation.status(id)).toMatchObject({ state: "running", generation: 3 });
  });

  it("refuses what it cannot restore, and the current version keeps running unchanged", async () => {
    start();
    const id = await create([logic("v1")]);
    await putProject(id, [logic("v2")]);
    const broken = encodeDeployment({ ...deployments.get(id, 1)!.content, project: { logicEntry: "logic/index.ts", uiEntry: null, files: [{ path: "logic/index.ts", content: "export default function run( {" }] } });
    db.prepare(`INSERT INTO project_deployments (id, automation_id, generation, origin, authoring_revision, fingerprint, content, content_bytes, created_by, created_at)
      VALUES ('old', ?, 9, 'source', 1, ?, ?, ?, 'u-admin', 1)`).run(id, broken.fingerprint, broken.json, broken.bytes);
    const revision = revisionOf(id);
    const before = { history: historyRows(), logic: logicOf(id) };
    const unchanged = () => {
      expect(historyRows()).toEqual(before.history);
      expect(logicOf(id)).toBe(before.logic);
      expect(revisionOf(id)).toBe(revision);
      expect(engine.getRule(id)?.deploymentGeneration).toBe(2);
      expect(activation.restoring(id)).toBe(false);
    };

    const current = await restore(id, 2, revision);
    expect([current.status, current.body.details?.reason]).toEqual([409, "already-current"]);
    const failed = await restore(id, 9, revision);
    expect(failed.status).toBe(422);
    expect(failed.body.details).toMatchObject({ reason: "compile-failed", runtime: { state: "running", generation: 2 } });
    expect(failed.body.details.problems.length).toBeGreaterThan(0);
    expect((await restore(id, 8, revision)).status).toBe(404);
    expect((await request(app).post(`/api/automations/${id}/deployments/x/restore`).set("Authorization", admin()).set("If-Match", `"${revision}"`).send({})).status).toBe(400);
    for (const body of [{ note: "x".repeat(501) }, { drainTimeoutMs: 120_001 }, { trigger: "both" }, { restoreBindings: true }]) {
      expect((await restore(id, 1, revision, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await restore(id, 1, revision, {}, operator())).status).toBe(403);
    expect((await restore("missing", 1, revision)).status).toBe(404);
    unchanged();

    db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at, action_type, action_target, action_params) VALUES ('form', 'Lamp', 't', 'form', 1, 1, 'toggle', 'light/x', '{}')").run();
    expect((await restore("form", 1, 1)).body.details).toMatchObject({ reason: "not-a-project" });
  });

  it("refuses over quota without changing anything, and runs the current version again", async () => {
    // Sized so the installation holds two copies of the padded version and nothing more.
    start({ limits: { installationBytes: 25_000, pinReserveBytes: 0 } });
    const pad = { path: "lib/pad.ts", content: `export const pad = "${"a".repeat(12_000)}";\n` };
    const id = await create([logic("v1"), pad]);
    expect((await request(app).post(`/api/automations/${id}/deployments/1/pin`).set("Authorization", admin()).send({ pinned: true })).status).toBe(200);
    await putProject(id, [logic("v2")]);
    await create([logic("other")]);
    const before = { history: historyRows(), logic: logicOf(id) };
    const refused = await restore(id, 1, revisionOf(id));
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.details).toMatchObject({ reason: "history-full", limit: "installation-bytes", runtime: { state: "running", generation: 2 } });
    expect(historyRows()).toEqual(before.history);
    expect(logicOf(id)).toBe(before.logic);
    expect(engine.getRule(id)?.deploymentGeneration).toBe(2);
  });

  it("keeps current bindings, removes only those of undeclared roles, and never chooses a device", async () => {
    start();
    const id = await create([logic("v1")]);
    expect((await putMetadata(id, metadata([role("pump", "pump")]))).status).toBe(200);                                   // generation 2
    expect((await bind(id, { pump: "pump-a" })).status).toBe(200);
    expect((await putMetadata(id, metadata([role("pump", "pump"), role("valve", "valve", true)]))).status).toBe(200);   // generation 3
    expect((await bind(id, { valve: "valve-a" })).status).toBe(200);
    const bindings = () => Object.fromEntries((db.prepare("SELECT role, device_id FROM automation_role_bindings WHERE automation_id = ? ORDER BY role").all(id) as Array<{ role: string; device_id: string }>).map((r) => [r.role, r.device_id]));

    const toTwo = await restore(id, 2, revisionOf(id));
    expect(toTwo.status, JSON.stringify(toTwo.body)).toBe(200);
    expect(bindings()).toEqual({ pump: "pump-a" });
    expect(deployments.get(id, 4)!.content.declarations).toEqual(metadata([role("pump", "pump")]));
    expect(JSON.stringify(deployments.get(id, 4)!.content)).not.toContain("pump-a");

    // The valve role comes back unbound; it is optional, so an enabled restore may proceed.
    expect((await restore(id, 3, revisionOf(id))).status).toBe(200);
    expect(bindings()).toEqual({ pump: "pump-a" });

    // The bound pump disappears. An enabled restore needing it is refused; another pump is never chosen.
    db.prepare("DELETE FROM devices WHERE id = 'pump-a'").run();
    (app.locals.registry as DeviceRegistry).remove("pump-a");
    const before = historyRows();
    const refused = await restore(id, 2, revisionOf(id));
    expect(refused.status).toBe(409);
    expect(refused.body.details).toMatchObject({ reason: "bindings-incomplete", problems: [expect.objectContaining({ role: "pump" })], runtime: { state: "running", generation: 5 } });
    expect(historyRows()).toEqual(before);

    const disabled = await restore(id, 2, revisionOf(id), { disable: true });
    expect(disabled.status, JSON.stringify(disabled.body)).toBe(200);
    expect(disabled.body.runtime).toMatchObject({ state: "stopped", generation: 6 });
    expect(authority(id)).toMatchObject({ enabled: 0 });
    expect(engine.getRule(id)).toBeUndefined();
    expect(bindings()).toEqual({ pump: "pump-a" });
  });

  it("leaves a published API, its snapshot, grants and keys exactly as they were", async () => {
    start();
    const id = await create([logic("v1"), ...api(1)]);
    const publications = createProjectApiStore(db);
    publications.setSlug(id, "water", AUDIT);
    const stored = readAutomationProject(db, id)!;
    const compiled = await compileAutomationProject({ files: stored.files });
    const snapshot = publications.publish(id, compiled.api!, stored.revision, compiled.api!.contentHash, AUDIT);
    const access = createApiAccessStore(db);
    const client = access.createClient("Site B", AUDIT);
    const kept = access.issueKey(client.id, null, AUDIT);
    const revoked = access.issueKey(client.id, null, AUDIT);
    access.revokeKey(client.id, revoked.credential.id, AUDIT);
    access.grant(client.id, id, "level", AUDIT);
    access.revokeGrant(client.id, id, "level", AUDIT);
    await putProject(id, [logic("v2"), ...api(2)]);

    const previewed = await preview(id, 1);
    expect(previewed.body.api).toMatchObject({ published: true, matchesPublished: true, republishRequired: false });
    const before = untouched();
    expect((await restore(id, 1, previewed.body.basedOnRevision)).status).toBe(200);

    expect(untouched()).toEqual(before);
    expect(publications.get(id)!.publishedSnapshotId).toBe(snapshot.id);
    expect(db.prepare("SELECT COUNT(*) FROM project_api_snapshots").pluck().get()).toBe(1);
    expect(db.prepare("SELECT COUNT(*) FROM api_grants WHERE revoked_at IS NULL").pluck().get()).toBe(0);
    expect(access.authenticate(`Bearer ${revoked.key}`).ok).toBe(false);
    expect(access.authenticate(`Bearer ${kept.key}`).ok).toBe(true);
    expect(publications.resolve("water").ok).toBe(true);
  });

  it("lets exactly one of two restores from the same preview commit, and one of a restore and a save", async () => {
    start();
    const id = await create([logic("v1")]);
    await putProject(id, [logic("v2")]);
    await putProject(id, [logic("v3")]);
    const revision = (await preview(id, 1)).body.basedOnRevision as number;
    const [a, b] = await Promise.all([restore(id, 1, revision), restore(id, 2, revision)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const loser = a.status === 409 ? a : b;
    expect(["restore-in-progress", "revision-changed"]).toContain(loser.body.details.reason);
    expect(deployments.list(id).map((d) => d.generation)).toEqual([4, 3, 2, 1]);

    const next = revisionOf(id);
    const [restored, saved] = await Promise.all([
      restore(id, 3, next),
      request(app).put(`/api/automations/${id}/project`).set("Authorization", admin()).set("If-Match", `"${next}"`).send({ files: [logic("edited")] }),
    ]);
    expect([restored.status, saved.status].sort()).toEqual([200, 409]);
    expect(deployments.list(id).map((d) => d.generation)).toEqual([5, 4, 3, 2, 1]);
    // Whichever won is what is stored and running; the loser was told.
    expect(logicOf(id)).toBe(restored.status === 200 ? logic("v3").content : logic("edited").content);
    expect(engine.getRule(id)?.deploymentGeneration).toBe(5);
    expect(activation.restoring(id)).toBe(false);
  });

  it("follows the edit rule: write on the automation, and never an admin-authored one for a non-admin", async () => {
    start();
    const adminAuthored = await create([logic("a1")]);
    await putProject(adminAuthored, [logic("a2")]);
    // An automation a non-admin authored, exposed to the operator's group with write.
    const scoped = await create([logic("s1")]);
    await putProject(scoped, [logic("s2")]);
    db.exec(`
      INSERT INTO tabs (id, name, "order", created_at) VALUES ('t1', 'Pumps', 1, 1);
      INSERT INTO group_tab_assignments (group_id, tab_id, permission) VALUES ('g-a', 't1', 'write');
    `);
    for (const id of [adminAuthored, scoped]) db.prepare("INSERT INTO automation_tab_assignments (automation_id, tab_id) VALUES (?, 't1')").run(id);
    db.prepare("UPDATE automation_rules SET authored_unrestricted = 0, owner_tab_id = 't1' WHERE id = ?").run(scoped);

    expect((await restore(adminAuthored, 1, revisionOf(adminAuthored), {}, operator())).status).toBe(403);
    const allowed = await restore(scoped, 1, revisionOf(scoped), {}, operator());
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    expect(allowed.body.deployment).toMatchObject({ createdBy: "u-op", origin: "restored" });
    // A restore never widens authority.
    expect(authority(scoped)).toMatchObject({ authored_unrestricted: 0, owner_tab_id: "t1" });

    // Read is not enough.
    db.prepare("UPDATE group_tab_assignments SET permission = 'read'").run();
    expect((await restore(scoped, 2, revisionOf(scoped), {}, operator())).status).toBe(403);
  });

  it("is refused in the public demo", async () => {
    start({ publicDemo: true });
    db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at) VALUES ('a1', 'A', '', 'script', 1, 1)").run();
    expect((await restore("a1", 1, 1)).status).toBe(403);
  });
});

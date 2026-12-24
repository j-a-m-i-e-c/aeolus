// src/__integration__/f3-e2-c2-approvals.integration.test.ts — F3-E2-C2 behind the real routes,
// with a real H3a journal on disk (application-events §6.2–§6.4, §6a):
//
//   API           discovery, bind, approve, withdraw and listing; admin only, not in the
//                 public demo, revision preconditions; every allowed and refused transition;
//                 a stale expectedDigest is 409 and changes nothing; invalidations only on
//                 success.
//   saves         producer and consumer saves end exactly the approvals they no longer
//                 match, journaled with the save as one intent; a description-only edit
//                 ends none.
//   F2 restore    to a matching and to a nonmatching contract; never revives an approval.
//   journal       a failed intent refuses the save or restore with 503, changing nothing.
//   rollback      both database-rollback scenarios, replayed from the journal.
//   startup       reconciliation of a deployment that bypassed re-evaluation; deferred when
//                 the journal is unwritable; a crash between intent and commit; recovery.
//   packages      export and import carry no approval and create none.
//   concurrency   concurrent or stale requests never bypass the state machine.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { EventEmitter } from "node:events";
import request from "supertest";
import type { Express } from "express";
import { createTestApp, createAuthToken, cleanup } from "../__test-helpers__/index.js";
import { TEST_JWT_SECRET } from "../__test-helpers__/app-factory.js";
import jwt from "jsonwebtoken";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { createKeyringExclusive, generateKeyring, keyById, loadKeyring, newKeyId, replaceKeyringAtomic, type Keyring } from "../secrets/keyring.js";
import { journalDir, readJournal, type VerifiedJournal } from "../access/journal.js";
import { installMachineAccess, MachineAccessService, SimulatedCrash, unjournaledMachineAccessForTests, type AccessPoint } from "../access/service.js";
import { eventBus, CONFIGURATION_INVALIDATED } from "../core/event-bus.js";
import type { AutomationEngine } from "../automations/automation-engine.js";
import type { ActivationService } from "../project-deployments/activation-service.js";
import { reconcileEventSubscriptions } from "../event-subscriptions/re-evaluation.js";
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

type File = { path: string; content: string };
/** A token issued now, to the millisecond: a detected restore refuses every token issued before it (H3b). */
const admin = () => {
  const now = Date.now();
  return `Bearer ${jwt.sign({ userId: "u-admin", username: "admin", role: "admin", groupId: null, iat: Math.floor(now / 1000), iatMs: now }, TEST_JWT_SECRET, { expiresIn: "15m" })}`;
};
const user = () => `Bearer ${createAuthToken({ userId: "u-user", username: "user", role: "user" })}`;
const LOGIC: File = { path: "logic/index.ts", content: "export default async function run() {}\n" };
const SCHEMA = { type: "object", properties: { level: { type: "number" } }, required: ["level"] };
const producerFiles = (options: { version?: number; description?: string; schema?: object; publish?: boolean } = {}): File[] => [LOGIC, {
  path: "contracts/events.json",
  content: JSON.stringify({
    formatVersion: 1,
    publishes: options.publish === false ? [] : [{ name: "tank.low", version: options.version ?? 1, ...(options.description ? { description: options.description } : {}), schema: options.schema ?? SCHEMA }],
  }),
}];
const consumerFiles = (options: { version?: number; alias?: string | null; event?: string } = {}): File[] => [LOGIC, {
  path: "contracts/events.json",
  content: JSON.stringify({ formatVersion: 1, subscribes: options.alias === null ? [] : [{ alias: options.alias ?? "tank", event: options.event ?? "tank.low", version: options.version ?? 1 }] }),
}];

interface Site { root: string; dbPath: string; secretsDir: string; keyringFile: string; db: DatabaseType }
let site: Site;
let app: Express;
let service: MachineAccessService;
const engines: AutomationEngine[] = [];
const invalidations: Array<Record<string, unknown>> = [];
const onInvalidation = (data: Record<string, unknown>) => { if (data.resource === "event-subscription") invalidations.push(data); };

function openDb(file: string): DatabaseType {
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  return db;
}
function start(options: { fault?: (point: AccessPoint) => void } = {}): MachineAccessService {
  service = new MachineAccessService(site.db, { secretsDir: site.secretsDir, keyringFile: site.keyringFile, keyring: loadKeyring(site.keyringFile), ...options }).start();
  installMachineAccess(service);
  return service;
}
/** Compose the app over the current database, after machine access started, as src/index.ts does. */
function boot(): void {
  testDb = site.db;
  app = createTestApp(site.db, new EventEmitter());
  engines.push(app.locals.engine as AutomationEngine);
}
function reopen(): void {
  site.db.close();
  site.db = openDb(site.dbPath);
}
/** A process restart: verify and replay the journal, reconcile, then compose. */
function restart(options: { fault?: (point: AccessPoint) => void } = {}): MachineAccessService {
  reopen();
  const started = start(options);
  reconcileEventSubscriptions(site.db);
  boot();
  return started;
}
function copyDatabase(name: string): string {
  const file = path.join(site.root, `${name}.db`);
  site.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  return file;
}
function restoreDatabase(copy: string): MachineAccessService {
  site.db.close();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(site.dbPath + suffix, { force: true });
  fs.copyFileSync(copy, site.dbPath);
  site.db = openDb(site.dbPath);
  const started = start();
  reconcileEventSubscriptions(site.db);
  boot();
  return started;
}
const crashAt = (point: AccessPoint) => (reached: AccessPoint) => { if (reached === point) throw new SimulatedCrash(`simulated crash at ${point}`); };
const failIntent = (reached: AccessPoint) => { if (reached === "segment-temp-written") throw new Error("ENOSPC: no space left on device"); };
/** Retire the active H2 key: the next intent opens a new segment, where failIntent strikes. */
function rotateRootKey(): void {
  const ring = loadKeyring(site.keyringFile);
  const now = Date.now();
  const next: Keyring = {
    ...ring,
    keys: [
      ...ring.keys.map((key) => (key.status === "active" ? { ...key, status: "retired" as const, retiredAt: now } : key)),
      { id: `${newKeyId(now)}${randomBytes(2).toString("hex")}`, key: randomBytes(32).toString("base64"), status: "active", createdAt: now, activatedAt: now, retiredAt: null },
    ],
  };
  replaceKeyringAtomic(site.keyringFile, next);
}
function journal(): VerifiedJournal {
  const ring = loadKeyring(site.keyringFile);
  const read = readJournal(journalDir(site.secretsDir), (id) => keyById(ring, id), ring.installationId);
  if (read.status !== "ok") throw new Error(`expected a trusted journal, got ${JSON.stringify(read)}`);
  return read.journal;
}

// ─── Routes ─────────────────────────────────────────────────────────────────

const revisionOf = (id: string) => (site.db.prepare("SELECT revision FROM automation_rules WHERE id = ?").get(id) as { revision: number }).revision;
async function create(name: string, files: File[]): Promise<string> {
  const res = await request(app).post("/api/automations").set("Authorization", admin()).send({ name, ruleType: "script", triggerType: "none", project: { files } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.id as string;
}
const save = (id: string, files: File[]) =>
  request(app).put(`/api/automations/${id}/project`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({ files });
async function saved(id: string, files: File[]): Promise<void> {
  const res = await save(id, files);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
const restore = (id: string, generation: number) =>
  request(app).post(`/api/automations/${id}/deployments/${generation}/restore`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({});
const base = (consumer: string, alias = "tank") => `/api/automations/${consumer}/event-subscriptions/${alias}`;
const listing = (consumer: string) => request(app).get(`/api/automations/${consumer}/event-subscriptions`).set("Authorization", admin());
const producers = (event = "tank.low", version = 1) => request(app).get(`/api/event-producers?event=${event}&version=${version}`).set("Authorization", admin());
const bindNew = (consumer: string, producer: string, alias = "tank") =>
  request(app).put(`${base(consumer, alias)}/binding`).set("Authorization", admin()).set("If-None-Match", "*").send({ producerAutomationId: producer });
const rebind = (consumer: string, producer: string, revision: number, alias = "tank") =>
  request(app).put(`${base(consumer, alias)}/binding`).set("Authorization", admin()).set("If-Match", `"${revision}"`).send({ producerAutomationId: producer });
const approveRes = (consumer: string, revision: number, expectedDigest: string, alias = "tank") =>
  request(app).post(`${base(consumer, alias)}/approve`).set("Authorization", admin()).set("If-Match", `"${revision}"`).send({ expectedDigest });
const withdrawRes = (consumer: string, revision: number, alias = "tank") =>
  request(app).post(`${base(consumer, alias)}/withdraw`).set("Authorization", admin()).set("If-Match", `"${revision}"`).send({});
async function digestOf(producer: string, event = "tank.low", version = 1): Promise<string> {
  const res = await producers(event, version);
  return (res.body.producers as Array<{ automationId: string; digest: string }>).find((p) => p.automationId === producer)!.digest;
}

/** A producer and a consumer, the consumer's alias approved against the producer's active digest. */
async function approvedPair(): Promise<{ producer: string; consumer: string; subscription: { id: string; revision: number; approvalId: string } }> {
  const producer = await create("Producer", producerFiles());
  const consumer = await create("Consumer", consumerFiles());
  const bound = await bindNew(consumer, producer);
  expect(bound.status, JSON.stringify(bound.body)).toBe(200);
  const approved = await approveRes(consumer, bound.body.subscription.revision, await digestOf(producer));
  expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  return { producer, consumer, subscription: { id: approved.body.subscription.id, revision: approved.body.subscription.revision, approvalId: rowOf(approved.body.subscription.id).approval_id! } };
}

const rowOf = (id: string) => site.db.prepare("SELECT * FROM project_event_subscriptions WHERE id = ?").get(id) as
  { status: string; status_reason: string | null; approval_id: string | null; approved_digest: string | null; producer_automation_id: string | null; revision: number; event_version: number };
const decisions = (id: string) => site.db.prepare("SELECT kind, reason, journal_seq, ended_approval_id FROM project_event_subscription_decisions WHERE subscription_id = ? ORDER BY seq").all(id) as
  Array<{ kind: string; reason: string | null; journal_seq: number | null; ended_approval_id: string | null }>;
const generationOf = (id: string) => (site.db.prepare("SELECT d.generation FROM automation_rules r JOIN project_deployments d ON d.id = r.active_deployment_id WHERE r.id = ?").get(id) as { generation: number }).generation;
const contractsFile = (id: string) => site.db.prepare("SELECT content FROM automation_project_files WHERE automation_id = ? AND path = 'contracts/events.json'").pluck().get(id) as string;

beforeEach(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-f3e2c2-"));
  const dbPath = path.join(root, "data", "aeolus.db");
  const secretsDir = path.join(root, "secrets");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(secretsDir);
  const keyringFile = path.join(secretsDir, "keyring.json");
  createKeyringExclusive(keyringFile, generateKeyring());
  const db = openDb(dbPath);
  runMigrations(db, migrations, { skipCheckpoint: true });
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-admin', 'admin', 'x', 'admin', 1), ('u-user', 'user', 'x', 'user', 1)").run();
  site = { root, dbPath, secretsDir, keyringFile, db };
  start();
  boot();
  invalidations.length = 0;
  eventBus.on(CONFIGURATION_INVALIDATED, onInvalidation);
});
afterEach(() => {
  eventBus.off(CONFIGURATION_INVALIDATED, onInvalidation);
  installMachineAccess(unjournaledMachineAccessForTests);
  cleanup({ engines: engines.splice(0), databases: [] });
  try { site.db.close(); } catch { /* closed */ }
  fs.rmSync(site.root, { recursive: true, force: true });
});

// ─── The API and the state machine ──────────────────────────────────────────

describe("the subscription API", () => {
  it("lists declared aliases and discovers producers with their active digest", async () => {
    const producer = await create("Producer", producerFiles());
    const consumer = await create("Consumer", consumerFiles());
    await create("Other version", producerFiles({ version: 2 }));
    const found = await producers();
    expect(found.status).toBe(200);
    expect(found.body.producers).toEqual([expect.objectContaining({ automationId: producer, event: "tank.low", version: 1, digest: expect.stringMatching(/^[0-9a-f]{64}$/) })]);
    const listed = await listing(consumer);
    expect(listed.body).toMatchObject({ automationId: consumer, contractsReadable: true, aliases: [{ alias: "tank", event: "tank.low", version: 1, subscription: null }], undeclared: [] });
  });

  it("is admin only and refused in the public demo", async () => {
    const consumer = await create("Consumer", consumerFiles());
    expect((await request(app).get(`/api/automations/${consumer}/event-subscriptions`).set("Authorization", user())).status).toBe(403);
    expect((await request(app).get("/api/event-producers?event=tank.low&version=1")).status).toBe(401);
    const demo = createTestApp(site.db, new EventEmitter(), { publicDemo: true });
    engines.push(demo.locals.engine as AutomationEngine);
    expect((await request(demo).get(`/api/automations/${consumer}/event-subscriptions`).set("Authorization", admin())).status).toBe(403);
    expect((await request(demo).put(`${base(consumer)}/binding`).set("Authorization", admin()).set("If-None-Match", "*").send({ producerAutomationId: "x" })).status).toBe(403);
  });

  it("walks every allowed transition, with one invalidation for each success", async () => {
    const { producer, consumer, subscription } = await approvedPair();
    expect(invalidations.map((i) => i.automationId)).toEqual([consumer, consumer]);
    expect(rowOf(subscription.id)).toMatchObject({ status: "approved", approved_digest: await digestOf(producer) });
    // approved → withdrawn (journaled)
    const withdrawn = await withdrawRes(consumer, subscription.revision);
    expect(withdrawn.body.subscription).toMatchObject({ status: "withdrawn", reason: "admin", approvedDigest: null });
    expect(journal().entries.at(-1)).toMatchObject({ op: "event.subscriptions.reduce", targets: { cause: "admin", reductions: [{ approvalId: subscription.approvalId, to: "withdrawn" }] } });
    // withdrawn → pending (rebind) → approved, with a new approval id
    const rebound = await rebind(consumer, producer, withdrawn.body.subscription.revision);
    expect(rebound.body.subscription).toMatchObject({ status: "pending", reason: "rebound" });
    const again = await approveRes(consumer, rebound.body.subscription.revision, await digestOf(producer));
    expect(again.status).toBe(200);
    expect(rowOf(subscription.id).approval_id).not.toBe(subscription.approvalId);
    // approved → pending (rebind, journaled) to another producer
    const second = await create("Second producer", producerFiles());
    const moved = await rebind(consumer, second, again.body.subscription.revision);
    expect(moved.body.subscription).toMatchObject({ status: "pending", producerAutomationId: second });
    expect(journal().entries.at(-1)).toMatchObject({ targets: { reductions: [{ to: "pending", reason: "rebound" }] } });
    // pending → withdrawn (not journaled)
    const entries = journal().entries.length;
    expect((await withdrawRes(consumer, moved.body.subscription.revision)).body.subscription.status).toBe("withdrawn");
    expect(journal().entries).toHaveLength(entries);
    expect(invalidations).toHaveLength(7);
  });

  it("refuses every other transition, changing nothing and invalidating nothing", async () => {
    const { producer, consumer, subscription } = await approvedPair();
    const digest = await digestOf(producer);
    invalidations.length = 0;
    const before = rowOf(subscription.id);
    const expectRefused = async (res: request.Response, status: number, reason?: string) => {
      expect(res.status, JSON.stringify(res.body)).toBe(status);
      if (reason) expect(res.body.details?.reason).toBe(reason);
      expect(rowOf(subscription.id)).toEqual(before);
    };
    await expectRefused(await approveRes(consumer, subscription.revision, digest), 409, "already-approved");
    await expectRefused(await approveRes(consumer, subscription.revision + 1, digest), 409, "revision-changed");
    await expectRefused(await withdrawRes(consumer, subscription.revision - 1), 409, "revision-changed");
    await expectRefused(await bindNew(consumer, producer), 409, "revision-changed");
    await expectRefused(await request(app).put(`${base(consumer)}/binding`).set("Authorization", admin()).send({ producerAutomationId: producer }), 428);
    await expectRefused(await request(app).post(`${base(consumer)}/approve`).set("Authorization", admin()).send({ expectedDigest: digest }), 428);
    await expectRefused(await rebind(consumer, consumer, subscription.revision), 409, "self-subscription");
    await expectRefused(await rebind(consumer, "no-such-automation", subscription.revision), 409, "producer-missing");
    await expectRefused(await approveRes(consumer, subscription.revision, "zz"), 400);
    expect((await bindNew(consumer, producer, "undeclared")).body.details?.reason).toBe("alias-not-declared");
    expect(invalidations).toEqual([]);
    // A withdrawn subscription needs a rebind before approval.
    const withdrawn = await withdrawRes(consumer, subscription.revision);
    const refused = await approveRes(consumer, withdrawn.body.subscription.revision, digest);
    expect(refused.status).toBe(409);
    expect(refused.body.details.reason).toBe("needs-rebind");
    expect(rowOf(subscription.id).status).toBe("withdrawn");
    // Not even direct SQL can approve it (migration 030).
    expect(() => site.db.prepare("UPDATE project_event_subscriptions SET status = 'approved' WHERE id = ?").run(subscription.id)).toThrow(/bound again|CHECK|approval/);
  });

  it("a stale expectedDigest is 409 contract-changed and changes no authority", async () => {
    const producer = await create("Producer", producerFiles());
    const consumer = await create("Consumer", consumerFiles());
    const reviewed = await digestOf(producer);
    const bound = await bindNew(consumer, producer);
    // The producer's contract changes after the admin reviewed it.
    await saved(producer, producerFiles({ schema: { type: "object", properties: { level: { type: "number", minimum: 0 } } } }));
    const refused = await approveRes(consumer, bound.body.subscription.revision, reviewed);
    expect(refused.status).toBe(409);
    expect(refused.body.details).toMatchObject({ reason: "contract-changed", digest: await digestOf(producer) });
    expect(rowOf(bound.body.subscription.id)).toMatchObject({ status: "pending", approval_id: null });
    expect(decisions(bound.body.subscription.id).map((d) => d.kind)).toEqual(["bind"]);
  });

  it("refuses approval when the producer no longer publishes the event, or the alias declaration changed", async () => {
    const producer = await create("Producer", producerFiles());
    const consumer = await create("Consumer", consumerFiles());
    const digest = await digestOf(producer);
    const bound = await bindNew(consumer, producer);
    await saved(producer, producerFiles({ publish: false }));
    expect((await approveRes(consumer, revision(bound.body.subscription.id), digest)).body.details.reason).toBe("producer-not-declaring");
    const consumer2 = await create("Consumer 2", consumerFiles());
    const producer2 = await create("Producer 2", producerFiles());
    const bound2 = await bindNew(consumer2, producer2);
    await saved(consumer2, consumerFiles({ version: 2 }));
    expect((await approveRes(consumer2, revision(bound2.body.subscription.id), await digestOf(producer2))).body.details.reason).toBe("declaration-changed");
  });
});

const revision = (id: string) => rowOf(id).revision;

// ─── Deployment-aware re-evaluation ─────────────────────────────────────────

describe("producer and consumer saves", () => {
  it("a description-only edit is a new deployment and keeps the approval", async () => {
    const { producer, subscription } = await approvedPair();
    const generation = generationOf(producer);
    const entries = journal().entries.length;
    await saved(producer, producerFiles({ description: "Reworded only" }));
    expect(generationOf(producer)).toBe(generation + 1);
    expect(rowOf(subscription.id)).toMatchObject({ status: "approved", approval_id: subscription.approvalId });
    expect(journal().entries).toHaveLength(entries);
  });

  it.each([
    ["a schema change", producerFiles({ schema: { type: "object" } }), "stale", "producer-contract-changed"],
    ["a version change", producerFiles({ version: 2 }), "stale", "producer-contract-changed"],
    ["no longer publishing", producerFiles({ publish: false }), "unavailable", "producer-not-declaring"],
  ] as const)("a producer save with %s ends the approval in the save's own intent", async (_what, files, status, reason) => {
    const { producer, subscription } = await approvedPair();
    const generation = generationOf(producer);
    await saved(producer, [...files]);
    expect(generationOf(producer)).toBe(generation + 1);
    expect(rowOf(subscription.id)).toMatchObject({ status, status_reason: reason, approval_id: null });
    const entry = journal().entries.at(-1)!;
    expect(entry).toMatchObject({ op: "event.subscriptions.reduce", status: "committed", targets: { cause: "save", reductions: [{ subscriptionId: subscription.id, approvalId: subscription.approvalId, to: status, reason }] } });
    expect(decisions(subscription.id).at(-1)).toMatchObject({ journal_seq: entry.seq, ended_approval_id: subscription.approvalId });
  });

  it.each([
    ["removing the alias", consumerFiles({ alias: null }), "unavailable", "alias-removed"],
    ["changing its version", consumerFiles({ version: 2 }), "stale", "consumer-declaration-changed"],
    ["changing its event", consumerFiles({ event: "tank.high" }), "stale", "consumer-declaration-changed"],
  ] as const)("a consumer save %s ends the approval in the save's own intent", async (_what, files, status, reason) => {
    const { consumer, subscription } = await approvedPair();
    await saved(consumer, [...files]);
    expect(rowOf(subscription.id)).toMatchObject({ status, status_reason: reason, approval_id: null });
    expect(journal().entries.at(-1)).toMatchObject({ targets: { cause: "save", reductions: [{ subscriptionId: subscription.id, to: status }] } });
  });

  it("an unapproved row whose producer stops publishing becomes unavailable without a journal intent", async () => {
    const producer = await create("Producer", producerFiles());
    const consumer = await create("Consumer", consumerFiles());
    const bound = await bindNew(consumer, producer);
    const entries = journal().entries.length;
    await saved(producer, producerFiles({ publish: false }));
    expect(rowOf(bound.body.subscription.id)).toMatchObject({ status: "unavailable", status_reason: "producer-not-declaring" });
    expect(journal().entries).toHaveLength(entries);
  });

  it("rejects an empty rule projection before recording any change to event approvals", async () => {
    const { producer, subscription } = await approvedPair();
    const entries = journal().entries.length;
    const revision = revisionOf(producer);
    await request(app).put(`/api/automations/${producer}`).set("Authorization", admin())
      .set("If-Match", `"${revision}"`)
      .send({ name: "Producer", triggerType: "none", project: { files: [{ ...LOGIC, content: "" }] } })
      .expect(400);
    expect(revisionOf(producer)).toBe(revision);
    expect(rowOf(subscription.id)).toMatchObject({ status: "approved", approval_id: subscription.approvalId });
    expect(journal().entries).toHaveLength(entries);
  });

  it("PUT /:id with a new project re-evaluates like a project save", async () => {
    const { producer, subscription } = await approvedPair();
    const res = await request(app).put(`/api/automations/${producer}`).set("Authorization", admin()).set("If-Match", `"${revisionOf(producer)}"`)
      .send({ name: "Producer", triggerType: "none", project: { files: producerFiles({ version: 2 }) } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(rowOf(subscription.id)).toMatchObject({ status: "stale", status_reason: "producer-contract-changed" });
    expect(journal().entries.at(-1)).toMatchObject({ targets: { cause: "save" } });
  });

  it("a rename or trigger change without a project keeps the approval", async () => {
    const { producer, subscription } = await approvedPair();
    const res = await request(app).put(`/api/automations/${producer}`).set("Authorization", admin()).set("If-Match", `"${revisionOf(producer)}"`).send({ name: "Renamed", triggerType: "none" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(rowOf(subscription.id).status).toBe("approved");
  });
});

describe("F2 restore", () => {
  it("to a matching contract keeps the approval; to a nonmatching one ends it", async () => {
    const { producer, subscription } = await approvedPair();
    await saved(producer, producerFiles({ description: "v2, same contract" }));
    // Generation 1 has the approved digest: the approval stands.
    expect((await restore(producer, 1)).status).toBe(200);
    expect(rowOf(subscription.id)).toMatchObject({ status: "approved", approval_id: subscription.approvalId });
    // A version with another contract, then restoring a nonmatching generation, ends it.
    await saved(producer, producerFiles({ version: 2 }));
    expect(rowOf(subscription.id).status).toBe("stale");
    const res = await restore(producer, generationOf(producer) - 1);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });

  it("restoring the approved digest after the approval went stale never revives it", async () => {
    const { producer, subscription } = await approvedPair();
    await saved(producer, producerFiles({ version: 2 }));
    expect(rowOf(subscription.id)).toMatchObject({ status: "stale", approval_id: null });
    const res = await restore(producer, 1);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(rowOf(subscription.id)).toMatchObject({ status: "stale", approval_id: null });
    // Only a new approval, of the digest active now, enters approved.
    const again = await approveRes((await listingConsumer(subscription.id)), revision(subscription.id), await digestOf(producer));
    expect(again.status).toBe(200);
    expect(rowOf(subscription.id).approval_id).not.toBe(subscription.approvalId);
  });

  it("a restore to a nonmatching contract while approved ends it in the restore's own intent", async () => {
    const producer = await create("Producer", producerFiles({ version: 2 }));
    await saved(producer, producerFiles({ version: 1 }));
    const consumer = await create("Consumer", consumerFiles());
    const bound = await bindNew(consumer, producer);
    const approved = await approveRes(consumer, bound.body.subscription.revision, await digestOf(producer));
    const res = await restore(producer, 1);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(rowOf(approved.body.subscription.id)).toMatchObject({ status: "stale", status_reason: "producer-contract-changed" });
    expect(journal().entries.at(-1)).toMatchObject({ targets: { cause: "restore" } });
  });
});

const listingConsumer = async (subscriptionId: string) =>
  site.db.prepare("SELECT subscriber_automation_id FROM project_event_subscriptions WHERE id = ?").pluck().get(subscriptionId) as string;

// ─── Journal failures ───────────────────────────────────────────────────────

describe("a journal failure", () => {
  it("refuses a producer save that would end an approval with 503, changing nothing", async () => {
    const { producer, subscription } = await approvedPair();
    const before = { files: contractsFile(producer), revision: revisionOf(producer), generation: generationOf(producer), row: rowOf(subscription.id) };
    rotateRootKey();
    start({ fault: failIntent });
    const res = await save(producer, producerFiles({ version: 2 }));
    expect(res.status).toBe(503);
    expect({ files: contractsFile(producer), revision: revisionOf(producer), generation: generationOf(producer), row: rowOf(subscription.id) }).toEqual(before);
    expect(service.status()).toMatchObject({ suspended: true, reason: "journal-unwritable" });
    expect(invalidations).toHaveLength(2);
    // A save that ends no approval is unaffected by the journal.
    const other = await create("Unrelated", [LOGIC]);
    expect((await save(other, [LOGIC, { path: "logic/extra.ts", content: "export const x = 1;\n" }])).status).toBe(200);
  });

  it("refuses an F2 restore that would end an approval with 503, changing nothing", async () => {
    const producer = await create("Producer", producerFiles({ version: 2 }));
    await saved(producer, producerFiles({ version: 1 }));
    const consumer = await create("Consumer", consumerFiles());
    const bound = await bindNew(consumer, producer);
    const approved = await approveRes(consumer, bound.body.subscription.revision, await digestOf(producer));
    const id = approved.body.subscription.id as string;
    const before = { files: contractsFile(producer), revision: revisionOf(producer), generation: generationOf(producer), row: rowOf(id) };
    rotateRootKey();
    start({ fault: failIntent });
    expect((await restore(producer, 1)).status).toBe(503);
    expect({ files: contractsFile(producer), revision: revisionOf(producer), generation: generationOf(producer), row: rowOf(id) }).toEqual(before);
  });

  it("refuses a withdrawal with 503, and after a restart with a writable journal nothing was reduced", async () => {
    const { consumer, subscription } = await approvedPair();
    rotateRootKey();
    start({ fault: failIntent });
    expect((await withdrawRes(consumer, subscription.revision)).status).toBe(503);
    expect(rowOf(subscription.id)).toMatchObject({ status: "approved", approval_id: subscription.approvalId });
    expect(invalidations).toHaveLength(2);
    const restarted = restart();
    expect(restarted.suspended()).toBe(false);
    expect(rowOf(subscription.id)).toMatchObject({ status: "approved", approval_id: subscription.approvalId });
    expect((await withdrawRes(consumer, subscription.revision)).status).toBe(200);
  });
});

// ─── Database rollback ──────────────────────────────────────────────────────

describe("a restored database", () => {
  it("a withdrawal made after the copy is replayed: the approval stays ended", async () => {
    const { consumer, subscription } = await approvedPair();
    const backup = copyDatabase("before-withdrawal");
    await withdrawRes(consumer, subscription.revision);
    const restored = restoreDatabase(backup);
    expect(restored.status()).toMatchObject({ suspended: true, reason: "restore-detected" });
    expect(rowOf(subscription.id)).toMatchObject({ status: "withdrawn", approval_id: null });
  });

  it("a producer contract change made after the copy is replayed: the approval stays ended though the copy runs the approved digest", async () => {
    const { producer, subscription } = await approvedPair();
    const approvedContract = contractsFile(producer);
    const backup = copyDatabase("before-change");
    await saved(producer, producerFiles({ version: 2 }));
    restoreDatabase(backup);
    expect(contractsFile(producer)).toBe(approvedContract);
    expect(rowOf(subscription.id)).toMatchObject({ status: "stale", status_reason: "producer-contract-changed", approval_id: null });
  });
});

// ─── Startup, crashes and recovery ──────────────────────────────────────────

describe("startup reconciliation", () => {
  /** A deployment written without the routes (a direct edit, or an older binary). */
  function bypassingDeploy(producer: string, files: File[]): void {
    const activation = app.locals.activation as ActivationService;
    site.db.transaction(() => {
      site.db.prepare("UPDATE automation_project_files SET content = ? WHERE automation_id = ? AND path = 'contracts/events.json'").run(files[1]!.content, producer);
      activation.commit(producer, { origin: "source", actor: "direct" });
    })();
  }

  it("ends an approval that no longer matches the active deployment, as one startup intent, before registration", async () => {
    const { producer, subscription } = await approvedPair();
    bypassingDeploy(producer, producerFiles({ version: 2 }));
    expect(rowOf(subscription.id).status).toBe("approved");
    restart();
    expect(rowOf(subscription.id)).toMatchObject({ status: "stale", status_reason: "producer-contract-changed" });
    expect(journal().entries.at(-1)).toMatchObject({ op: "event.subscriptions.reduce", targets: { cause: "startup", by: "system:startup" } });
    // Starting again finds nothing more to do.
    const entries = journal().entries.length;
    restart();
    expect(journal().entries).toHaveLength(entries);
  });

  it("applies nothing while the journal cannot record it, and machine access stays suspended", async () => {
    const { producer, subscription } = await approvedPair();
    bypassingDeploy(producer, producerFiles({ version: 2 }));
    rotateRootKey();
    reopen();
    start({ fault: failIntent });
    expect(reconcileEventSubscriptions(site.db)).toMatchObject({ ended: 0, deferred: true });
    expect(rowOf(subscription.id)).toMatchObject({ status: "approved", approval_id: subscription.approvalId });
    expect(service.suspended()).toBe(true);
    // The next start with a writable journal ends it.
    restart();
    expect(rowOf(subscription.id).status).toBe("stale");
  });

  it("a crash after the intent of a save completes the reduction at the next start, though the save rolled back", async () => {
    const { producer, subscription } = await approvedPair();
    const approvedContract = contractsFile(producer);
    start({ fault: crashAt("after-intent") });
    const res = await save(producer, producerFiles({ version: 2 }));
    expect(res.status).toBe(500);
    restart();
    // Errs toward less authority (§6a): the approval ended, the producer still runs the old contract.
    expect(contractsFile(producer)).toBe(approvedContract);
    expect(rowOf(subscription.id)).toMatchObject({ status: "stale", approval_id: null });
    expect(journal().entries.at(-1)).toMatchObject({ status: "committed" });
  });

  it("recovery after a detected restore withdraws every approval; a new approval then works", async () => {
    const { producer, consumer, subscription } = await approvedPair();
    const backup = copyDatabase("before");
    const other = await create("Consumer 2", consumerFiles());
    const bound = await bindNew(other, producer);
    await approveRes(other, bound.body.subscription.revision, await digestOf(producer));
    await withdrawRes(other, revision(bound.body.subscription.id));
    const restored = restoreDatabase(backup);
    expect(restored.status().reason).toBe("restore-detected");
    // Tokens issued before the restore were ended with dashboard authority (H3b).
    await new Promise((resolve) => setTimeout(resolve, 2));
    // Approvals are refused while suspended (E2-4).
    expect((await rebind(consumer, producer, revision(subscription.id))).status).toBe(200);
    expect((await approveRes(consumer, revision(subscription.id), await digestOf(producer))).status).toBe(503);
    restored.recover({ actor: { actor: { userId: "u-admin", username: "admin" }, requestId: "test" } });
    expect(site.db.prepare("SELECT COUNT(*) FROM project_event_subscriptions WHERE status = 'approved'").pluck().get()).toBe(0);
    expect((await approveRes(consumer, revision(subscription.id), await digestOf(producer))).status).toBe(200);
  });
});

// ─── Packages ───────────────────────────────────────────────────────────────

describe("packages", () => {
  it("an export carries declarations only, and an install creates no subscription", async () => {
    const { consumer, subscription } = await approvedPair();
    const metadata = { package: { id: "com.example.consumer", name: "Consumer", version: "1.0.0" }, requirements: { roles: [], connectors: [] } };
    const meta = await request(app).put(`/api/automations/${consumer}/package-metadata`).set("Authorization", admin()).set("If-Match", `"${revisionOf(consumer)}"`).send(metadata);
    expect(meta.status, JSON.stringify(meta.body)).toBe(200);
    // A metadata save does not change the contracts: the approval stands.
    expect(rowOf(subscription.id).status).toBe("approved");
    const exported = await request(app).get(`/api/automations/${consumer}/package`).set("Authorization", admin());
    expect(exported.status).toBe(200);
    for (const secret of [subscription.id, subscription.approvalId, rowOf(subscription.id).approved_digest!, rowOf(subscription.id).producer_automation_id!]) {
      expect(exported.text).not.toContain(secret);
    }
    const text = encodeProjectPackage({ package: { ...metadata.package, id: "com.example.copy" }, project: { files: consumerFiles() }, trigger: { type: "none" }, requirements: metadata.requirements });
    const imported = await request(app).post("/api/project-packages/library").set("Authorization", admin()).set("Content-Type", PACKAGE_MEDIA_TYPE).send(text);
    const installed = await request(app).post(`/api/project-packages/library/${imported.body.entry.id}/install`).set("Authorization", admin()).send({ trigger: { type: "none" } });
    expect(installed.status, JSON.stringify(installed.body)).toBe(201);
    expect(site.db.prepare("SELECT COUNT(*) FROM project_event_subscriptions WHERE subscriber_automation_id = ?").pluck().get(installed.body.automationId)).toBe(0);
    expect((await listing(installed.body.automationId)).body.aliases).toEqual([{ alias: "tank", event: "tank.low", version: 1, subscription: null }]);
  });
});

// ─── Concurrency ────────────────────────────────────────────────────────────

describe("concurrent and stale requests", () => {
  it("two approvals with the same revision: exactly one succeeds", async () => {
    const producer = await create("Producer", producerFiles());
    const consumer = await create("Consumer", consumerFiles());
    const bound = await bindNew(consumer, producer);
    const digest = await digestOf(producer);
    const results = await Promise.all([1, 2, 3].map(() => approveRes(consumer, bound.body.subscription.revision, digest)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(decisions(bound.body.subscription.id).filter((d) => d.kind === "approve")).toHaveLength(1);
  });

  it("two first bindings of one alias: exactly one succeeds", async () => {
    const producer = await create("Producer", producerFiles());
    const consumer = await create("Consumer", consumerFiles());
    const results = await Promise.all([bindNew(consumer, producer), bindNew(consumer, producer)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it("a withdrawal racing a re-approval cannot leave the old approval in force", async () => {
    const { producer, consumer, subscription } = await approvedPair();
    const digest = await digestOf(producer);
    const [withdrawn, approvedAgain] = await Promise.all([withdrawRes(consumer, subscription.revision), approveRes(consumer, subscription.revision, digest)]);
    expect(withdrawn.status).toBe(200);
    expect(approvedAgain.status).toBe(409);
    expect(rowOf(subscription.id)).toMatchObject({ status: "withdrawn", approval_id: null });
  });

  it("a producer save racing an approval of the old digest: the approval is refused or ended, never in force on the new contract", async () => {
    const producer = await create("Producer", producerFiles());
    const consumer = await create("Consumer", consumerFiles());
    const bound = await bindNew(consumer, producer);
    const oldDigest = await digestOf(producer);
    await Promise.all([save(producer, producerFiles({ version: 2 })), approveRes(consumer, bound.body.subscription.revision, oldDigest)]);
    const row = rowOf(bound.body.subscription.id);
    if (row.status === "approved") expect(row.approved_digest).toBe(await digestOf(producer, "tank.low", 2));
    else expect(["pending", "stale", "unavailable"]).toContain(row.status);
    expect(row.approved_digest === oldDigest).toBe(false);
  });
});

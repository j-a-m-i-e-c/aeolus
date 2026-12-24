// src/__integration__/f2-d2-activation-crash.integration.test.ts — F2-D2 crash points. A
// create, a source save and a metadata save, each run through the real routes in a child
// process killed with SIGKILL inside the save's transaction or between its commit and the
// engine's reconcile; then a fresh composition starts against whatever is on disk.
//
// Whatever the kill point, the restarted installation is coherent: the pointer names a
// deployment that is exactly what is stored, startup runs that generation, and a save is
// either wholly there or wholly absent.
//
// Disposable installations in temporary directories only.
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestApp, createAuthToken } from "../__test-helpers__/index.js";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import type { AutomationEngine } from "../automations/automation-engine.js";
import type { DeploymentStore } from "../project-deployments/deployment-store.js";
import type { ActivationService, RuntimeStatus } from "../project-deployments/activation-service.js";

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

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "__test-helpers__", "f2-d2-crash-child.ts");
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TIMEOUT = 120_000;
type Point = "after-drain" | "in-transaction" | "before-reconcile";

let root = "";
let dbPath = "";
let water = "";

function open(): DatabaseType {
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  return db;
}

function child(operation: string, target: string, point?: Point) {
  const result = spawnSync(process.execPath, ["--no-node-snapshot", "--import", "tsx", CHILD, operation, dbPath, target, ...(point ? [point] : [])], {
    cwd: REPO, encoding: "utf8", timeout: 60_000, env: { ...process.env, LOG_LEVEL: "silent", DB_PATH: dbPath },
  });
  return { killed: result.signal === "SIGKILL", stdout: result.stdout, stderr: result.stderr, status: result.status };
}

function killAt(operation: string, target: string, point: Point): void {
  const result = child(operation, target, point);
  expect(result.stderr).toContain(`killed at ${point}`);
  expect(result.killed).toBe(true);
  expect(result.stdout).not.toContain("completed");
}

interface Observed {
  counts: { running: number; notRunning: number; stopped: number };
  automations: Record<string, {
    generations: number[];
    origins: string[];
    pointer: number | null;
    coherent: boolean;
    status: RuntimeStatus | null;
    registered: number | undefined;
    logic: string | undefined;
  }>;
}

/** Start a fresh composition against what is on disk, run startup, and report each automation. */
function restart(): Observed {
  const db = open();
  testDb = db;
  const app = createTestApp(db, new EventEmitter());
  const engine = app.locals.engine as AutomationEngine;
  const deployments = app.locals.deployments as DeploymentStore;
  const activation = app.locals.activation as ActivationService;
  try {
    const counts = activation.startup();
    const ids = db.prepare("SELECT id FROM automation_rules ORDER BY created_at, id").pluck().all() as string[];
    const automations: Observed["automations"] = {};
    for (const id of ids) {
      const history = deployments.list(id).reverse();
      const pointer = db.prepare("SELECT d.generation FROM automation_rules r JOIN project_deployments d ON d.id = r.active_deployment_id WHERE r.id = ?").pluck().get(id) as number | undefined;
      const active = history.find((d) => d.generation === pointer);
      automations[id] = {
        generations: history.map((d) => d.generation),
        origins: history.map((d) => d.origin),
        pointer: pointer ?? null,
        coherent: active !== undefined && active.fingerprint === deployments.currentContent(id)!.fingerprint,
        status: activation.status(id),
        registered: engine.getRule(id)?.deploymentGeneration,
        logic: db.prepare("SELECT content FROM automation_project_files WHERE automation_id = ? AND path = 'logic/index.ts'").pluck().get(id) as string | undefined,
      };
    }
    return { counts, automations };
  } finally {
    engine.dispose();
    db.close();
  }
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-f2-d2-crash-"));
  dbPath = path.join(root, "data", "aeolus.db");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = open();
  runMigrations(db, migrations, { skipCheckpoint: true });
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-admin', 'admin', 'x', 'admin', 1)").run();
  testDb = db;
  const app = createTestApp(db, new EventEmitter());
  const created = await request(app).post("/api/automations")
    .set("Authorization", `Bearer ${createAuthToken({ userId: "u-admin", username: "admin", role: "admin" })}`)
    .send({ name: "Water", ruleType: "script", triggerType: "mqtt", triggerTopic: "sensor/tank", project: { files: [{ path: "logic/index.ts", content: "export default async function run() { return \"v1\"; }\n" }] } });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  water = created.body.id as string;
  (app.locals.engine as AutomationEngine).dispose();
  db.close();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** The save never happened: generation 1 is active, stored and running. */
function expectUnchanged(observed: Observed) {
  expect(observed.automations[water]).toMatchObject({
    generations: [1], pointer: 1, coherent: true, registered: 1,
    status: { state: "running", generation: 1 },
    logic: expect.stringContaining("v1"),
  });
}

describe("F2-D2 activation across a crash", () => {
  it("a source save killed inside its transaction leaves the previous deployment active, stored and running", () => {
    killAt("save", water, "in-transaction");
    const observed = restart();
    expect(observed.counts).toEqual({ running: 1, notRunning: 0, stopped: 0 });
    expectUnchanged(observed);
  }, TIMEOUT);

  it("a source save killed after its commit runs the new deployment at restart", () => {
    killAt("save", water, "before-reconcile");
    const observed = restart();
    expect(observed.counts).toEqual({ running: 1, notRunning: 0, stopped: 0 });
    expect(observed.automations[water]).toMatchObject({
      generations: [1, 2], origins: ["created", "source"], pointer: 2, coherent: true, registered: 2,
      status: { state: "running", generation: 2 },
      logic: expect.stringContaining("v2"),
    });
  }, TIMEOUT);

  it("a source save that completes is the same at restart as one killed after its commit", () => {
    const result = child("save", water);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("completed");
    expect(JSON.parse(result.stdout.split("\n")[0]!).runtime).toMatchObject({ state: "running", generation: 2 });
    expect(restart().automations[water]).toMatchObject({ generations: [1, 2], pointer: 2, coherent: true, registered: 2 });
  }, TIMEOUT);

  it("a metadata save is all or nothing across a crash", () => {
    killAt("metadata", water, "in-transaction");
    const first = restart();
    expectUnchanged(first);
    const db = open();
    expect(db.prepare("SELECT COUNT(*) FROM automation_package_metadata WHERE automation_id = ?").pluck().get(water)).toBe(0);
    db.close();

    killAt("metadata", water, "before-reconcile");
    expect(restart().automations[water]).toMatchObject({
      generations: [1, 2], origins: ["created", "metadata"], pointer: 2, coherent: true, registered: 2,
      status: { state: "running", generation: 2 },
    });
  }, TIMEOUT);

  it("a restore killed while it holds the drained automation, or inside its transaction, leaves the current version running at restart", () => {
    expect(child("save", water).stdout).toContain("completed");
    for (const point of ["after-drain", "in-transaction"] as const) {
      killAt("restore", water, point);
      const observed = restart();
      expect(observed.counts, point).toEqual({ running: 1, notRunning: 0, stopped: 0 });
      expect(observed.automations[water], point).toMatchObject({
        generations: [1, 2], pointer: 2, coherent: true, registered: 2,
        // Nothing is left paused: the restore's hold does not outlive the process.
        status: { state: "running", generation: 2 },
        logic: expect.stringContaining("v2"),
      });
    }
  }, TIMEOUT);

  it("a restore killed after its commit runs the restored version at restart", () => {
    expect(child("save", water).stdout).toContain("completed");
    killAt("restore", water, "before-reconcile");
    const observed = restart();
    expect(observed.automations[water]).toMatchObject({
      generations: [1, 2, 3], origins: ["created", "source", "restored"], pointer: 3, coherent: true, registered: 3,
      status: { state: "running", generation: 3 },
      logic: expect.stringContaining("v1"),
    });
  }, TIMEOUT);

  it("a create killed inside its transaction leaves no automation; killed after its commit, it runs at restart", () => {
    killAt("create", "-", "in-transaction");
    const first = restart();
    expect(Object.keys(first.automations)).toEqual([water]);
    expect(first.counts).toEqual({ running: 1, notRunning: 0, stopped: 0 });

    killAt("create", "-", "before-reconcile");
    const second = restart();
    const created = Object.keys(second.automations).find((id) => id !== water)!;
    expect(created).toBeDefined();
    expect(second.counts).toEqual({ running: 2, notRunning: 0, stopped: 0 });
    expect(second.automations[created]).toMatchObject({
      generations: [1], origins: ["created"], pointer: 1, coherent: true, registered: 1,
      status: { state: "running", generation: 1 },
    });
  }, TIMEOUT);
});

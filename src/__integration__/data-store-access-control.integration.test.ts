// src/__integration__/data-store-access-control.integration.test.ts
// Integration tests for Data Store access control: management, mutations, and
// buckets are admin-only; non-admin collection reads are filtered by the
// collection→tab ownership model. Exercises the full Express stack with a real
// in-memory SQLite database and the real authorization middleware.
//
// Feature: data-store-access-control

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Database as DatabaseType } from "better-sqlite3";
import { EventEmitter } from "node:events";
import request from "supertest";
import * as csv from "../api/routes/collection-csv.js";
import type { Express } from "express";
import {
  createTestDatabase,
  createTestApp,
  createAuthToken,
  cleanup,
} from "../__test-helpers__/index.js";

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

const NOW = Date.now();

/**
 * Topology:
 *  - group g-a; user u-user (role user) in g-a with WRITE on tab-a
 *  - tab-a (reachable by g-a), tab-b (not reachable)
 *  - collection "temps" surfaced by tab-a; collection "secret" surfaced by tab-b
 *  So u-user can read "temps" but not "secret" (and not any unsurfaced collection).
 */
function seed(db: DatabaseType): void {
  db.prepare("INSERT INTO groups (id, name, created_at) VALUES (?, ?, ?)").run("g-a", "Group A", NOW);
  db.prepare(
    "INSERT INTO users (id, username, password_hash, role, group_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("u-user", "normaluser", "x", "user", "g-a", NOW);

  const insertTab = db.prepare(
    'INSERT INTO tabs (id, name, icon, "order", pinned, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  insertTab.run("tab-a", "Tab A", "layout", 0, 0, NOW);
  insertTab.run("tab-b", "Tab B", "layout", 1, 0, NOW);

  db.prepare(
    "INSERT INTO group_tab_assignments (group_id, tab_id, permission) VALUES (?, ?, ?)",
  ).run("g-a", "tab-a", "write");

  const insertAssignment = db.prepare(
    "INSERT INTO collection_tab_assignments (collection_name, tab_id) VALUES (?, ?)",
  );
  insertAssignment.run("temps", "tab-a");
  insertAssignment.run("secret", "tab-b");
}

const userToken = () => createAuthToken({ userId: "u-user", username: "normaluser", role: "user", groupId: "g-a" });
const adminToken = () => createAuthToken({ userId: "u-admin", role: "admin" });

describe("Data Store access control (integration)", () => {
  let db: DatabaseType;
  let eventBus: EventEmitter;
  let app: Express;

  beforeEach(async () => {
    db = createTestDatabase();
    testDb = db;
    seed(db);
    eventBus = new EventEmitter();
    app = createTestApp(db, eventBus);

    // Enable the Data Store and create the two collections as admin.
    await request(app).post("/api/data-store/enable").set("Authorization", `Bearer ${adminToken()}`).send({ maxStorageMb: 100, maxRecordsPerCollection: 10000, maxCollections: 50 });
    await request(app).post("/api/data-store/collections").set("Authorization", `Bearer ${adminToken()}`).send({ name: "temps" });
    await request(app).post("/api/data-store/collections").set("Authorization", `Bearer ${adminToken()}`).send({ name: "secret" });
  });

  afterEach(() => {
    cleanup({ databases: [db] });
  });

  describe("Management, mutations, and buckets are admin-only (R1, R2)", () => {
    const adminOnly: Array<[string, string, unknown?]> = [
      ["post", "/api/data-store/collections", { name: "new-one" }],
      ["patch", "/api/data-store/collections/temps", { description: "x" }],
      ["delete", "/api/data-store/collections/temps"],
      ["post", "/api/data-store/collections/temps/records", { payload: { v: 1 } }],
      ["get", "/api/data-store/buckets"],
      ["get", "/api/data-store/buckets/some-bucket"],
      ["put", "/api/data-store/buckets/some-bucket/some-key", { value: 1 }],
      ["delete", "/api/data-store/buckets/some-bucket/some-key"],
      ["get", "/api/data-store/config"],
      ["put", "/api/data-store/config", { maxStorageMb: 50 }],
      ["get", "/api/data-store/stats"],
      ["get", "/api/data-store/stats/history-json"],
      ["post", "/api/data-store/enable", {}],
      ["post", "/api/data-store/disable"],
    ];

    it.each(adminOnly)("rejects a non-admin: %s %s → 403", async (method, path, body) => {
      const req = (request(app) as any)[method](path).set("Authorization", `Bearer ${userToken()}`);
      const res = body !== undefined ? await req.send(body) : await req;
      expect(res.status).toBe(403);
    });

    it("returns just the measured totals to an administrator across all collections", async () => {
      const admin = request.agent(app).set("Authorization", `Bearer ${adminToken()}`);
      const payload = { temperature: "22 °C" };
      for (const name of ["temps", "secret"]) {
        await admin.post(`/api/data-store/collections/${name}/records`).send({ payload }).expect(201);
      }
      const res = await admin.get("/api/data-store/stats/history-json").expect(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body).toEqual({
        asOf: expect.any(Number), rows: 2, payloadBytes: 2 * Buffer.byteLength(JSON.stringify(payload)), tagBytes: 4,
      });
    });

    it("allows an admin to write a record and manage buckets", async () => {
      const write = await request(app)
        .post("/api/data-store/collections/temps/records")
        .set("Authorization", `Bearer ${adminToken()}`)
        .send({ payload: { temperature: 21 } });
      expect(write.status).toBe(201);

      const bucket = await request(app)
        .put("/api/data-store/buckets/prefs/theme")
        .set("Authorization", `Bearer ${adminToken()}`)
        .send({ value: "dark" });
      expect(bucket.status).toBe(200);
    });
  });

  describe("Optimistic concurrency for storage administrators", () => {
    const root = "/api/data-store";
    const collections = root + "/collections";
    const temps = collections + "/temps";
    const config = root + "/config";
    const admin = () => request.agent(app).set("Authorization", `Bearer ${adminToken()}`);

    async function readCollection() {
      const result = await admin().get(collections).expect(200);
      const row = (result.body as { name: string; revision: number; generation: number; createdAt: number }[])
        .find(entry => entry.name === "temps")!;
      expect(row.revision).toBeGreaterThan(0);
      return row;
    }

    it("protects same-name replacement data even if both generations have the same timestamp", async () => {
      const old = await readCollection();
      const frozen = vi.spyOn(Date, "now").mockReturnValue(old.createdAt);
      try {
        await admin().delete(temps).expect(200);
        await admin().post(collections).send({ name: "temps" }).expect(201);
      } finally {
        frozen.mockRestore();
      }
      await admin().post(temps + "/records").send({ payload: { temperature: 24 } }).expect(201);
      const current = await readCollection();
      expect(current.createdAt).toBe(old.createdAt);
      expect(current.generation).toBeGreaterThan(old.generation);
      expect(current.revision).toBeGreaterThan(old.revision);
      const first = admin();
      const stale = String(old.revision);
      await first.patch(temps).set("If-Match", stale).send({ retentionDays: 1 }).expect(409);
      await first.delete(temps).set("If-Match", stale).expect(409);
      expect(await readCollection()).toEqual(current);
      const records = await first.get(temps + "/records").expect(200);
      expect(records.body.records).toMatchObject([{ payload: { temperature: 24 } }]);
    });

    it("rejects conflicting edits while allowing an unrelated record or collection to change", async () => {
      const { revision, generation } = await readCollection();
      await admin().post(temps + "/records").send({ payload: { temperature: 21 } }).expect(201);
      await admin().patch(collections + "/secret").send({ description: "private" }).expect(200);
      expect((await readCollection()).revision).toBe(revision);
      const first = admin().patch(temps).set("If-Match", `"${revision}"`).send({ retentionDays: 30 });
      const second = admin().patch(temps).set("If-Match", String(revision)).send({ retentionDays: 1 });
      const results = await Promise.all([first, second]);
      expect(results.map(r => r.status).sort()).toEqual([200, 409]);
      const winner = await readCollection();
      expect(winner).toMatchObject({ retentionDays: results[0].status === 200 ? 30 : 1 });
      expect(winner.revision).toBeGreaterThan(revision);
      expect(winner.generation).toBe(generation);
      await admin().delete(temps).set("If-Match", String(winner.revision)).expect(200);
      await admin().delete(temps).set("If-Match", String(winner.revision)).expect(409);
      await admin().delete(temps).expect(404);
    });

    it("treats malformed preconditions as errors and keeps admin checks first", async () => {
      await admin().delete(temps).set("If-Match", "abc").expect(400);
      await admin().delete(temps).set("If-Match", "").expect(428);
      await admin().put(config).set("If-Match", "0").send({ maxCollections: 40 }).expect(400);
      await request(app).delete(temps).set("Authorization", `Bearer ${userToken()}`)
        .set("If-Match", "abc").expect(403);
      const visible = await request(app).get(collections).set("Authorization", `Bearer ${userToken()}`).expect(200);
      expect(visible.body[0]).not.toHaveProperty("revision");
      expect(visible.body[0]).not.toHaveProperty("generation");
    });

    it("ignores client revision fields and advances the server revision on legacy writes", async () => {
      const before = await readCollection();
      await admin().patch(temps).send({ description: "renewed", revision: 1000 }).expect(200);
      const current = await readCollection();
      expect(current.revision).toBeGreaterThan(before.revision);
      expect(current.revision).not.toBe(1000);
      await admin().delete(temps).set("If-Match", String(before.revision)).expect(409);
      const settings = (await admin().get(config).expect(200)).body;
      await admin().put(config).send({ maxCollections: 48, revision: 999, enabled: false }).expect(200);
      const updated = (await admin().get(config).expect(200)).body;
      expect(updated).toEqual({ ...settings, revision: settings.revision + 1, maxCollections: 48 });
    });

    it("serialises configuration edits and lifecycle changes including writes by legacy clients", async () => {
      const old = (await admin().get(config).expect(200)).body;
      expect(old.revision).toBeGreaterThan(0);
      const revision = String(old.revision);
      const first = admin().put(config).set("If-Match", revision).send({ maxCollections: 37 });
      const second = admin().put(config).set("If-Match", revision).send({ maxCollections: 38 });
      const results = await Promise.all([first, second]);
      expect(results.map(r => r.status).sort()).toEqual([200, 409]);
      const winner = (await admin().get(config).expect(200)).body;
      expect(winner.maxCollections).toBe(results[0].status === 200 ? 37 : 38);
      expect(winner.revision).toBeGreaterThan(old.revision);
      await admin().post(root + "/disable").set("If-Match", revision).expect(409);
      await admin().post(root + "/enable").set("If-Match", revision).send(old).expect(409);
      expect((await admin().get(config)).body).toEqual(winner);

      await admin().post(root + "/disable").expect(200);
      const off = (await admin().get(config)).body;
      expect(off.enabled).toBe(false);
      expect(off.revision).toBeGreaterThan(winner.revision);
      await admin().post(root + "/enable").set("If-Match", String(off.revision)).send(winner).expect(200);
      await admin().put(config).set("If-Match", String(off.revision)).send({ maxCollections: 40 }).expect(409);
    });
  });

  describe("Non-admin collection reads are filtered (R3, R4)", () => {
    it("lists only collections surfaced by a tab the non-admin can reach", async () => {
      const res = await request(app)
        .get("/api/data-store/collections")
        .set("Authorization", `Bearer ${userToken()}`);
      expect(res.status).toBe(200);
      const names = (res.body as Array<{ name: string }>).map((c) => c.name);
      expect(names).toEqual(["temps"]); // "secret" is on tab-b (unreachable)
    });

    it("returns every collection to an admin", async () => {
      const res = await request(app)
        .get("/api/data-store/collections")
        .set("Authorization", `Bearer ${adminToken()}`);
      const names = (res.body as Array<{ name: string }>).map((c) => c.name).sort();
      expect(names).toEqual(["secret", "temps"]);
    });

    it("allows a non-admin to read records/export of an accessible collection", async () => {
      const records = await request(app)
        .get("/api/data-store/collections/temps/records")
        .set("Authorization", `Bearer ${userToken()}`);
      expect(records.status).toBe(200);

      const csv = await request(app)
        .get("/api/data-store/collections/temps/export")
        .set("Authorization", `Bearer ${userToken()}`);
      expect(csv.status).toBe(200);
    });

    it("holds one export across collections until transfer finishes, after checking access", async () => {
      let resume!: () => void;
      const paused = new Promise<void>(resolve => { resume = resolve; });
      let started!: () => void;
      const transferring = new Promise<void>(resolve => { started = resolve; });
      const stream = vi.spyOn(csv, "collectionCsv").mockImplementationOnce(async function* () {
        yield "timestamp\n";
        started();
        await paused;
      });
      const path = "/api/data-store/collections";
      const first = request(app).get(path + "/temps/export").set("Authorization", `Bearer ${userToken()}`)
        .then(response => response);
      try {
        await transferring;
        const hidden = await request(app).get(path + "/secret/export").set("Authorization", `Bearer ${userToken()}`);
        expect(hidden.status).toBe(403);
        const admin = `Bearer ${adminToken()}`;
        const busy = await request(app).get(path + "/secret/export").set("Authorization", admin);
        expect(busy.status).toBe(503);
        expect(busy.body).toEqual({ code: "CSV_EXPORT_BUSY", error: "Another CSV export is in progress." });
        expect(busy.headers["content-disposition"]).toBeUndefined();
        await request(app).post(path + "/secret/records").set("Authorization", admin).send({ payload: { x: 1 } }).expect(201);
        await request(app).get(path + "/secret/records").set("Authorization", admin).expect(200);
        expect(stream).toHaveBeenCalledTimes(1);
      } finally {
        resume();
        stream.mockRestore();
        await first;
      }
      expect((await first).text).toBe("timestamp\n");
      await request(app).get(path + "/secret/export").set("Authorization", `Bearer ${adminToken()}`).expect(200);
    });

    it.each(["secret", "unassigned"])("denies CSV export for a hidden collection (%s)", async name => {
      const res = await request(app)
        .get(`/api/data-store/collections/${name}/export`)
        .set("Authorization", `Bearer ${userToken()}`);
      expect(res.status).toBe(403);
      expect(res.headers["content-disposition"]).toBeUndefined();
    });

    it("denies a non-admin reading a collection surfaced only by an unreachable tab", async () => {
      const res = await request(app)
        .get("/api/data-store/collections/secret/records")
        .set("Authorization", `Bearer ${userToken()}`);
      expect(res.status).toBe(403);
    });

    it("denies a non-admin reading a collection surfaced by no tab (fail-closed)", async () => {
      const res = await request(app)
        .get("/api/data-store/collections/does-not-exist/records")
        .set("Authorization", `Bearer ${userToken()}`);
      expect(res.status).toBe(403);
    });
  });
});

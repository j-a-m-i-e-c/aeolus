// Exercise saved project grants through Express, SQLite and the Logic bridge.
// Only the socket transport is stubbed. No test contacts a LAN device.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import Database from "better-sqlite3";
import os from "node:os";
import request from "supertest";
import { createSystemRoutes } from "../api/routes/system.routes.js";
import { errorHandler } from "../api/middleware/error-handler.js";
import { Sandbox } from "../automations/sandbox.js";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { createAutomationNetworking, type AutomationNetworking } from "../security/automation-networking.js";
import { guardedRequest } from "../security/guarded-request.js";

vi.mock("../security/guarded-request.js", async importOriginal => ({
  ...await importOriginal<typeof import("../security/guarded-request.js")>(),
  guardedRequest: vi.fn(),
}));
const transport = vi.mocked(guardedRequest);
const path = "/api/system/automation-networking";
const approve = { enabled: true, networks: ["192.168.2.0/24"], projectIds: ["pump"], revision: 0 };
const local = "http://192.168.2.50/status";
const ok = { kind: "response" as const, status: 200, statusText: "OK", body: Buffer.from("ready"), headers: {} };

let db: Database.Database;
let networking: AutomationNetworking;
let app: express.Express;

function makeApp(service?: AutomationNetworking) {
  const server = express();
  server.use(express.json());
  server.use((req, _res, next) => {
    const role = req.get("x-test-user");
    if (role) req.user = {
      userId: role, username: role, groupId: null, role: role === "admin" ? "admin" : "user",
      sessionType: role === "demo" ? "public-demo" : "normal",
    };
    next();
  });
  server.use("/api/system", createSystemRoutes({ networking: service }));
  server.use(errorHandler);
  return server;
}

const put = (body: object) => request(app).put(path).set("x-test-user", "admin").send(body);
const read = () => request(app).get(path).set("x-test-user", "admin").expect("Cache-Control", "no-store").expect(200);
function add(id: string, name: string, type = "script", unrestricted = 1) {
  db.prepare(`INSERT INTO automation_rules (id, name, trigger_topic, rule_type, authored_unrestricted, created_at)
    VALUES (?, ?, '', ?, ?, 1)`).run(id, name, type, unrestricted);
}

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db, migrations, { skipCheckpoint: true });
  vi.spyOn(os, "networkInterfaces").mockReturnValue({ eth0: [{
    address: "192.168.2.3", family: "IPv4", internal: false, mac: "00:00:00:00:00:00",
    netmask: "255.255.255.0", cidr: "192.168.2.3/24",
  }] });
  transport.mockReset().mockResolvedValue(ok);
  add("pump", "Water Management");
  add("other", "Lighting");
  add("scoped", "Scoped", "script", 0);
  add("form", "Webhook", "form");
  networking = createAutomationNetworking(db, false)!;
  app = makeApp(networking);
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

describe("automation networking settings", () => {
  it("starts off and lists only administrator-controlled Logic projects", async () => {
    expect((await read()).body).toEqual({
      enabled: false, networks: [], revision: 0, suggestions: ["192.168.2.0/24"],
      projects: [
        { id: "other", name: "Lighting", allowed: false },
        { id: "pump", name: "Water Management", allowed: false },
      ],
    });
    await request(app).get(path).expect(401);
    for (const role of ["user", "demo"]) {
      await request(app).get(path).set("x-test-user", role).expect(403);
      await request(app).put(path).set("x-test-user", role).send(approve).expect(403);
    }
    expect(networking.get().revision).toBe(0);
  });

  it("exposes neither the settings nor the LAN capability on a public demo installation", async () => {
    await put(approve).expect(200);
    const demo = createAutomationNetworking(db, true);
    expect(demo).toBeUndefined();
    const server = makeApp(demo);
    await request(server).get(path).set("x-test-user", "admin").expect(404);
    await request(server).put(path).set("x-test-user", "admin").send(approve).expect(404);
  });

  it("rejects stale, invalid or ineligible choices as one change", async () => {
    await put({ ...approve, networks: [] }).expect(400);
    await put({ ...approve, networks: ["192.168.2.0/24", "0.0.0.0/0"] }).expect(400);
    await put({ ...approve, revision: undefined }).expect(400);
    await put({ ...approve, enabled: "yes" }).expect(400);
    for (const id of ["form", "scoped", "missing"]) {
      await put({ ...approve, projectIds: ["pump", id] }).expect(409);
    }
    const saved = await put(approve).expect(200);
    expect(saved.body.revision).toBe(1);
    await put({ ...approve, enabled: false, projectIds: [] }).expect(409);
    expect((await read()).body).toEqual(saved.body);
  });

  it("preserves the grant on rename and restart without extending it to a new copy", async () => {
    await put(approve).expect(200);
    db.prepare("UPDATE automation_rules SET name = 'Irrigation' WHERE id = 'pump'").run();
    add("copy", "Irrigation");
    const reopened = createAutomationNetworking(db, false)!;
    expect(reopened.get().projects).toEqual(expect.arrayContaining([
      { id: "pump", name: "Irrigation", allowed: true }, { id: "copy", name: "Irrigation", allowed: false },
    ]));
    await expect(reopened.request("copy", local, {})).rejects.toThrow(/blocked/);
    await expect(reopened.request("pump", local, {})).resolves.toMatchObject({ body: "ready" });
    db.prepare("UPDATE automation_rules SET authored_unrestricted = 0 WHERE id = 'pump'").run();
    await expect(reopened.request("pump", local, {})).rejects.toThrow(/blocked/);
    expect(transport).toHaveBeenCalledOnce();
  });

  it("applies changes to networks and the site switch to the next call", async () => {
    await expect(networking.request("pump", local, {})).rejects.toThrow(/blocked/);
    await put(approve).expect(200);
    await expect(networking.request("pump", local, {})).resolves.toMatchObject({ status: 200 });
    await expect(networking.request("pump", "http://192.168.2.3/", {})).rejects.toThrow(/blocked/);
    await put({ ...approve, enabled: false, revision: 1 }).expect(200);
    await expect(networking.request("pump", local, {})).rejects.toThrow(/blocked/);
    expect(networking.get().projects.find(p => p.id === "pump")?.allowed).toBe(true);
    await put({ ...approve, networks: ["10.0.0.0/24"], revision: 2 }).expect(200);
    await expect(networking.request("pump", local, {})).rejects.toThrow(/blocked/);
    await expect(networking.request("pump", "http://10.0.0.9/", {})).resolves.toMatchObject({ status: 200 });
    await expect(networking.request("other", "https://example.com/", {})).resolves.toMatchObject({ status: 200 });
    db.prepare("UPDATE system_settings SET value = '{}' WHERE key = 'automation.networking'").run();
    await expect(networking.request("pump", "http://10.0.0.9/", {})).rejects.toThrow(/blocked/);
    expect(transport).toHaveBeenCalledTimes(3);
  });
});

const realIt = await import("isolated-vm").then(() => it, () => it.skip);
realIt("keeps the Logic API and checks the executing project on every GET and POST", async () => {
  await put(approve).expect(200);
  const sandbox = new Sandbox({
    networking, commandService: { execute: vi.fn() } as never,
    deviceRegistry: { getAll: () => [] } as never,
    scopeResolver: { resolve: () => ({ kind: "unrestricted" }), exists: () => true },
  });
  const context = { topic: "", deviceId: "", state: {}, timestamp: Date.now() };
  const logic = (body: string) => `automation({ actions: async () => { ${body} } });`;
  const blocked = `if ((await http.get("${local}")).status !== 0) throw Error("unexpected LAN access");`;
  await expect(sandbox.execute(logic(blocked), context, "other")).resolves.toEqual({ success: true });
  expect(transport).not.toHaveBeenCalled();
  transport.mockResolvedValueOnce(ok).mockImplementationOnce(async () => {
    // Same execution, next call. This change does not cancel the dispatched POST.
    networking.set({ ...approve, revision: 1, projectIds: [] });
    return ok;
  });
  await expect(sandbox.execute(logic(`
    const res = await http.get("${local}");
    if (res.status !== 200 || res.body !== "ready") throw Error("lost GET result");
    if ((await http.post("http://192.168.2.51/update", {body: "test"})).status !== 200) throw Error("lost POST result");
    ${blocked}
  `), context, "pump")).resolves.toEqual({ success: true });
  expect(transport).toHaveBeenCalledTimes(2);
  expect(transport.mock.calls.map(([call]) => [call.method, call.url.hostname, call.body?.toString()])).toEqual([
    ["GET", "192.168.2.50", undefined], ["POST", "192.168.2.51", "test"],
  ]);
});

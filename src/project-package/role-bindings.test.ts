// src/project-package/role-bindings.test.ts — one rule decides whether a role is usable,
// for binding, enabling and runtime lookup, and it never substitutes another device.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import type { Device } from "../core/types.js";
import { createRoleBindings, deviceProblem } from "./role-bindings.js";

const ROLES = [
  { name: "pump", deviceType: "pump", capabilities: ["on/off"] },
  { name: "level", capabilities: ["level"], optional: true },
];
const device = (id: string, type = "pump", capabilities = ["on/off"]): Device =>
  ({ id, name: id, type, capabilities, state: {}, integration: "mqtt", lastSeen: 1 }) as Device;

let db: DatabaseType;
let devices: Map<string, Device>;
let bindings: ReturnType<typeof createRoleBindings>;

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db, migrations, { skipCheckpoint: true });
  db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at) VALUES ('a1', 'A', '', 'script', 0, 1), ('a2', 'B', '', 'script', 0, 1), ('plain', 'C', '', 'script', 1, 1)").run();
  const meta = db.prepare("INSERT INTO automation_package_metadata (automation_id, package_id, name, version, requirements, updated_by, updated_at) VALUES (?, 'com.example.tank', 'Tank', '1.0.0', ?, 'u1', 1)");
  for (const id of ["a1", "a2"]) meta.run(id, JSON.stringify({ roles: ROLES, connectors: [] }));
  devices = new Map([["pump-a", device("pump-a")], ["pump-b", device("pump-b")], ["lamp", device("lamp", "light", ["on/off"])]]);
  bindings = createRoleBindings(db, (id) => devices.get(id));
});
afterEach(() => db.close());

describe("role bindings", () => {
  it("lists declared roles with their status, and nothing for an automation without metadata", () => {
    expect(bindings.list("plain")).toBeNull();
    expect(bindings.declaredRoles("plain")).toBeNull();
    expect(bindings.activationProblems("plain")).toEqual([]);
    expect(bindings.list("a1")).toEqual([
      { role: "pump", optional: false, deviceType: "pump", capabilities: ["on/off"], deviceId: null, status: "unbound" },
      { role: "level", optional: true, capabilities: ["level"], deviceId: null, status: "unbound" },
    ]);
    expect(bindings.activationProblems("a1")).toEqual([{ role: "pump", message: "This required role is not bound to a device" }]);
  });

  it("resolves a usable binding, and only for its own automation", () => {
    bindings.write("a1", { pump: "pump-a" }, "u1", 1);
    expect(bindings.resolve("a1", "pump")).toBe("pump-a");
    expect(bindings.resolve("a2", "pump")).toBeUndefined();
    expect(bindings.activationProblems("a1")).toEqual([]);
    bindings.write("a2", { pump: "pump-b" }, "u1", 2);
    expect([bindings.resolve("a1", "pump"), bindings.resolve("a2", "pump")]).toEqual(["pump-a", "pump-b"]);
  });

  it("returns undefined for an unbound optional role, an undeclared role and a plain automation", () => {
    bindings.write("a1", { pump: "pump-a" }, "u1", 1);
    expect(bindings.resolve("a1", "level")).toBeUndefined();
    expect(bindings.resolve("a1", "valve")).toBeUndefined();
    expect(bindings.resolve("plain", "pump")).toBeUndefined();
  });

  it("fails closed when the bound device disappears or changes, and never picks another", () => {
    bindings.write("a1", { pump: "pump-a" }, "u1", 1);
    devices.delete("pump-a");
    expect(bindings.resolve("a1", "pump")).toBeUndefined();
    expect(bindings.list("a1")![0]).toMatchObject({ deviceId: "pump-a", status: "missing-device", problem: "The bound device no longer exists" });
    expect(bindings.activationProblems("a1")).toEqual([{ role: "pump", message: "The bound device no longer exists" }]);
    devices.set("pump-a", device("pump-a", "pump", []));
    expect(bindings.resolve("a1", "pump")).toBeUndefined();
    expect(bindings.list("a1")![0]).toMatchObject({ status: "incompatible", problem: "The device does not report on/off" });
    devices.set("pump-a", device("pump-a", "valve"));
    expect(bindings.list("a1")![0]!.problem).toBe("The device is a valve, not a pump");
    devices.set("pump-a", device("pump-a"));
    expect(bindings.resolve("a1", "pump")).toBe("pump-a");
  });

  it("checks proposed bindings against declared roles, the registry and reachability", () => {
    expect(bindings.proposalProblems(ROLES, { pump: "pump-a", level: null })).toEqual([]);
    expect(bindings.proposalProblems(ROLES, { valve: "pump-a" })).toEqual([{ role: "valve", message: "The package declares no such role" }]);
    expect(bindings.proposalProblems(ROLES, { pump: "nope" })).toEqual([{ role: "pump", message: "No such device" }]);
    expect(bindings.proposalProblems(ROLES, { pump: "lamp" })).toEqual([{ role: "pump", message: "The device is a light, not a pump" }]);
    expect(bindings.proposalProblems(ROLES, { pump: "pump-a" }, (id) => id !== "pump-a")).toEqual([{ role: "pump", message: "This automation cannot reach that device" }]);
  });

  it("knows an installed package by its recorded provenance digest", () => {
    expect(bindings.isInstalledPackage("a1")).toBe(false);
    expect(bindings.isInstalledPackage("plain")).toBe(false);
    db.prepare("UPDATE automation_package_metadata SET installed_from_digest = ? WHERE automation_id = 'a1'").run("a".repeat(64));
    expect(bindings.isInstalledPackage("a1")).toBe(true);
    expect(bindings.isInstalledPackage("a2")).toBe(false);
    expect([...bindings.packageKinds()].sort()).toEqual([["a1", { installed: true }], ["a2", { installed: false }]]);
  });

  it("clears a binding with null", () => {
    bindings.write("a1", { pump: "pump-a", level: null }, "u1", 1);
    bindings.write("a1", { pump: null }, "u1", 2);
    expect(bindings.list("a1")![0]!.status).toBe("unbound");
  });

  it("deviceProblem treats a role without type or capabilities as fillable by any present device", () => {
    expect(deviceProblem({ name: "any", capabilities: [] }, device("x", "sensor", []))).toBeNull();
    expect(deviceProblem({ name: "any", capabilities: [] }, undefined)).toMatch(/no longer exists/);
  });
});

// src/__integration__/project-package-roles.integration.test.ts — roles.device() in a real
// isolated-vm isolate, resolved from real bindings in SQLite: optional roles, a device that
// disappears after enabling, scoped automations, and no substitution of another device.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { Sandbox } from "../automations/sandbox.js";
import type { AuthorizationScope } from "../automations/automation-scope-resolver.js";
import type { ActionResult, Device } from "../core/types.js";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { createRoleBindings } from "../project-package/role-bindings.js";

let isolatedVmAvailable = true;
try {
  await import("isolated-vm");
} catch {
  isolatedVmAvailable = false;
}
const realIt = isolatedVmAvailable ? it : it.skip;

const ROLES = [
  { name: "pump", deviceType: "pump", capabilities: ["on/off"] },
  { name: "level-sensor", capabilities: [], optional: true },
];
const device = (id: string, type = "pump"): Device => ({ id, name: id, type, capabilities: ["on/off"], state: {}, integration: "test", lastSeen: 1 }) as Device;
const CONTEXT = { topic: "cron/test", deviceId: "", state: {}, timestamp: 1 };

let db: DatabaseType;
let devices: Device[];
let commands: string[];

function sandbox(scope?: AuthorizationScope): Sandbox {
  const bindings = createRoleBindings(db, (id) => devices.find((d) => d.id === id));
  return new Sandbox({
    commandService: {
      execute: async (action: { target: string; params: Record<string, unknown> }): Promise<ActionResult> => {
        commands.push(`${String(action.target)}:${String(action.params.actionType)}`);
        return { success: true, lifecycleState: "DISPATCHED", commandId: `c${commands.length}` };
      },
    } as never,
    deviceRegistry: { getAll: () => devices, getById: (id: string) => devices.find((d) => d.id === id) } as never,
    roleBindings: bindings,
    ...(scope ? { scopeResolver: { resolve: () => scope } } : {}),
  });
}

/** The Logic an installed package would run: act only on a resolved role. */
const GUARDED = `
  automation({ actions: [async function run() {
    const pump = roles.device("pump");
    if (pump) await devices.action(pump, "on");
    else log.warn("pump unbound");
    state.set("seen", { pump: pump === undefined ? "undefined" : pump, level: typeof roles.device("level-sensor") });
  }] });
`;

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db, migrations, { skipCheckpoint: true });
  db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at) VALUES ('a1', 'Water', '', 'script', 1, 1), ('a2', 'Water 2', '', 'script', 1, 1)").run();
  const meta = db.prepare("INSERT INTO automation_package_metadata (automation_id, package_id, name, version, requirements, updated_by, updated_at) VALUES (?, 'com.example.water', 'Water', '1.0.0', ?, 'u1', 1)");
  for (const id of ["a1", "a2"]) meta.run(id, JSON.stringify({ roles: ROLES, connectors: [] }));
  db.prepare("INSERT INTO automation_role_bindings (automation_id, role, device_id, bound_by, bound_at) VALUES ('a1', 'pump', 'pump-a', 'u1', 1), ('a2', 'pump', 'pump-b', 'u1', 1)").run();
  devices = [device("pump-a"), device("pump-b")];
  commands = [];
});
afterEach(() => db.close());

/** Run Logic with a state store that records what it saw. */
async function run(box: Sandbox, code: string, ruleId = "a1") {
  const seen: Record<string, unknown> = {};
  (box as unknown as { stateStore: unknown }).stateStore = {
    get: () => undefined, getAll: () => ({}), delete: () => false,
    set: (_rule: string, key: string, value: unknown) => { seen[key] = value; return true; },
  };
  const result = await box.execute(code, CONTEXT, ruleId);
  return { result, seen: seen.seen as Record<string, unknown> | undefined };
}

describe("roles.device() in a real isolate", () => {
  realIt("resolves the bound device for the executing automation only", async () => {
    const box = sandbox();
    expect((await run(box, GUARDED, "a1")).seen).toEqual({ pump: "pump-a", level: "undefined" });
    expect((await run(box, GUARDED, "a2")).seen).toEqual({ pump: "pump-b", level: "undefined" });
    expect(commands).toEqual(["pump-a:on", "pump-b:on"]);
  });

  realIt("returns undefined for an unbound optional role, an undeclared role and bad arguments", async () => {
    const { result, seen } = await run(sandbox(), `
      automation({ actions: [async function run() {
        state.set("seen", {
          optional: typeof roles.device("level-sensor"),
          undeclared: typeof roles.device("valve"),
          number: typeof roles.device(42),
          long: typeof roles.device("x".repeat(64)),
          frozen: Object.isFrozen(roles),
        });
      }] });
    `);
    expect(result).toEqual({ success: true });
    expect(seen).toEqual({ optional: "undefined", undeclared: "undefined", number: "undefined", long: "undefined", frozen: true });
  });

  realIt("fails closed when the bound device disappears after enabling, and never redirects to another pump", async () => {
    const box = sandbox();
    devices = devices.filter((d) => d.id !== "pump-a");
    expect((await run(box, GUARDED)).seen).toEqual({ pump: "undefined", level: "undefined" });
    // Even Logic that does not check the result cannot reach pump-b through the role.
    await run(box, `automation({ actions: [async function run() { await devices.action(roles.device("pump"), "on"); }] });`);
    expect(commands.some((c) => c.startsWith("pump-b"))).toBe(false);
    // A device that comes back with the same id but is no longer a pump does not resolve either.
    devices.push(device("pump-a", "valve"));
    expect((await run(box, GUARDED)).seen).toEqual({ pump: "undefined", level: "undefined" });
    expect(commands.filter((c) => c.startsWith("pump-"))).toEqual([]);
  });

  realIt("gives a scoped automation nothing for a bound device its tab does not expose", async () => {
    const scoped: AuthorizationScope = { kind: "scoped", tabId: "t1", deviceIds: new Set(["pump-b"]), collections: new Set() };
    expect((await run(sandbox(scoped), GUARDED)).seen).toEqual({ pump: "undefined", level: "undefined" });
    expect(commands).toEqual([]);
  });

  realIt("is not exposed when no bindings are wired, and cannot be replaced by Logic", async () => {
    const plain = new Sandbox({ commandService: { execute: async () => ({ success: true }) } as never, deviceRegistry: { getAll: () => devices } as never });
    expect(await plain.execute(`if (typeof roles !== "undefined") throw new Error("roles fabricated");`, CONTEXT, "a1")).toEqual({ success: true });
    const { seen } = await run(sandbox(), `
      automation({ actions: [async function run() {
        try { roles.device = function () { return "pump-b"; }; } catch (e) {}
        state.set("seen", { pump: roles.device("pump") });
      }] });
    `);
    expect(seen).toEqual({ pump: "pump-a" });
  });
});

// src/__integration__/sandbox-deleted-automation.integration.test.ts — F2-T1/F2-T2 at the
// isolate boundary. An execution still running when its automation is deleted keeps no
// authority: once the scope resolver reports the automation gone, every host write the
// Logic makes after that point is refused. Shared State, the Data Store (collections and
// buckets), events, outbound HTTP and automation state are all covered. Device actions are
// refused in CommandService and are covered by command-service.scope.test.ts and
// f2-d2-runtime.integration.test.ts.
//
// The check runs at each call, not once when the execution starts, so the deletion here
// happens while the Logic is suspended on a device action, as in production. Outbound HTTP
// is spied, so no network is touched.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { Database as DatabaseType } from "better-sqlite3";
import { createTestDatabase, createTestDataStore } from "../__test-helpers__/index.js";
import { SharedStateStore } from "../shared-state/shared-state-store.js";
import { AutomationStateStore } from "../automations/automation-state-store.js";
import { runInExecutionContext } from "../automations/execution-context.js";
import type { ActionDescriptor } from "../automations/command-service.js";
import type { DataStore } from "../data-store/data-store.js";
import type { ActionResult } from "../core/types.js";

const outbound: string[] = [];
vi.mock("../security/outbound-http.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../security/outbound-http.js")>();
  return {
    ...actual,
    requestPublicHttp: async (url: string) => {
      outbound.push(url);
      return { status: 200, statusText: "OK", headers: new Headers(), body: "ok" };
    },
  };
});
vi.mock("../logger.js", () => ({
  default: {
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn(),
    child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() }),
  },
}));
const { Sandbox } = await import("../automations/sandbox.js");

let isolatedVmAvailable = true;
try {
  await import("isolated-vm");
} catch {
  isolatedVmAvailable = false;
}
const realIt = isolatedVmAvailable ? it : it.skip;

const RULE = "rule-doomed";
const context = { topic: "sensor/tank", deviceId: "tank", state: {}, timestamp: Date.now() };

/**
 * Logic that holds on a device action, then tries every host write. It reports what each
 * call returned on `mqtt.publish("report", ...)`, the one channel this test's command
 * service records without judging it.
 */
const LOGIC = `
  automation({ actions: [async function run() {
    await devices.action("pump-a", "on");
    const results = {};
    results.sharedSet = shared.set("site", "level", 9);
    results.sharedDelete = shared.delete("site", "kept");
    db.write("readings", { level: 9 });
    results.dbSet = db.set("tank", "level", 9);
    results.dbDelete = db.delete("tank", "kept");
    results.event = events.emit("tank.level", { level: 9 });
    const response = await http.get("https://example.com/hook");
    results.httpStatus = response.status;
    state.set("level", 9);
    state.delete("kept");
    mqtt.publish("report", JSON.stringify(results));
  }] });
`;

describe("a deleted automation's execution in a real isolate (F2-T1, F2-T2)", () => {
  let db: DatabaseType;
  let shared: SharedStateStore;
  let dataStore: DataStore;
  let stateStore: AutomationStateStore;
  const onStateChange = vi.fn();
  let events: Array<{ name: string; payload: unknown }>;
  let reports: string[];
  let alive: boolean;
  let release: (() => void) | undefined;

  beforeEach(() => {
    db = createTestDatabase();
    const bus = new EventEmitter();
    shared = new SharedStateStore(db, bus);
    dataStore = createTestDataStore(db, bus);
    stateStore = new AutomationStateStore(db);
    onStateChange.mockClear();
    events = [];
    reports = [];
    outbound.length = 0;
    alive = true;
    release = undefined;
    // Values that exist before the run, so a refused delete is visible.
    shared.set("site", "kept", 1);
    dataStore.set("tank", "kept", 1);
    stateStore.set(RULE, "kept", 1);
  });
  afterEach(() => {
    dataStore.dispose();
    db.close();
  });

  function sandbox() {
    const commandService = {
      execute: async (action: ActionDescriptor): Promise<ActionResult> => {
        if (action.type === "publish" && action.target === "report") {
          reports.push(String((action.params as { payload: string }).payload));
        } else if (action.type === "device_action") {
          await new Promise<void>((resolve) => { release = resolve; });
        }
        return { success: true, lifecycleState: "DISPATCHED", commandId: "c1" };
      },
    };
    return new Sandbox({
      commandService: commandService as never,
      deviceRegistry: { getAll: () => [{ id: "pump-a", name: "Pump", type: "pump", capabilities: ["on/off"], state: {}, integration: "test", lastSeen: 1 }] } as never,
      sharedStateStore: shared,
      dataStore,
      stateStore,
      onStateChange,
      automationEventService: {
        emit: (name: string, payload: unknown) => {
          events.push({ name, payload });
          return { published: true, eventId: "e1", topic: `aeolus/events/${name}` };
        },
      } as never,
      scopeResolver: { resolve: () => ({ kind: "unrestricted" }), exists: (id: string) => id === RULE && alive } as never,
    });
  }

  /** Run LOGIC as the engine does, inside the automation's execution context. */
  async function run(deleteWhileHeld: boolean) {
    const box = sandbox();
    const execution = runInExecutionContext(
      { executionId: "x1", causationId: "x1", automationId: RULE },
      () => box.execute(LOGIC, context, RULE),
    );
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    if (deleteWhileHeld) alive = false;
    release!();
    const result = await execution;
    expect(reports, JSON.stringify(result)).toHaveLength(1);
    return JSON.parse(reports[0]!) as Record<string, unknown>;
  }

  realIt("lets every write through while the automation exists", async () => {
    const results = await run(false);
    expect(results).toMatchObject({ sharedSet: true, sharedDelete: true, dbSet: true, dbDelete: true, event: { published: true }, httpStatus: 200 });
    expect(shared.get("site", "level")).toBe(9);
    expect(shared.get("site", "kept")).toBeUndefined();
    expect(dataStore.query("readings")).toMatchObject({ records: [{ payload: { level: 9 } }], total: 1 });
    expect(dataStore.get("tank", "level")).toBe(9);
    expect(events.map((e) => e.name)).toEqual(["tank.level"]);
    expect(outbound).toEqual(["https://example.com/hook"]);
    expect(stateStore.get(RULE, "level")).toBe(9);
    expect(stateStore.get(RULE, "kept")).toBeUndefined();
  });

  realIt("reports only persisted changes in order, distinguishing null from deletion", async () => {
    stateStore.set("other", "kept", 77);
    const result = await sandbox().execute(`
      state.set("level", null);
      state.set("level", null);
      state.delete("absent");
      state.delete("kept");
      state.delete("kept");
      state.set("snapshot", state.getAll());
    `, context, RULE);

    expect(result).toEqual({ success: true });
    expect(onStateChange.mock.calls).toStrictEqual([
      [RULE, "level", null],
      [RULE, "kept", undefined],
      [RULE, "snapshot", { level: null }],
    ]);
    const reloaded = new AutomationStateStore(db);
    reloaded.loadFromDb();
    expect(reloaded.getAll(RULE)).toStrictEqual({ level: null, snapshot: { level: null } });
    expect(reloaded.getAll("other")).toStrictEqual({ kept: 77 });
  });

  realIt("refuses every write made after the automation is deleted mid-execution", async () => {
    const results = await run(true);
    expect(results).toMatchObject({
      sharedSet: false, sharedDelete: false, dbSet: false, dbDelete: false,
      event: { published: false, error: expect.stringMatching(/deleted/) },
      httpStatus: 0,
    });
    expect(shared.get("site", "level")).toBeUndefined();
    expect(shared.get("site", "kept")).toBe(1);
    expect(dataStore.query("readings")).toMatchObject({ records: [], total: 0 });
    expect(dataStore.get("tank", "level")).toBeUndefined();
    expect(dataStore.get("tank", "kept")).toBe(1);
    expect(events).toEqual([]);
    expect(outbound).toEqual([]);
    expect(stateStore.get(RULE, "level")).toBeUndefined();
    expect(stateStore.get(RULE, "kept")).toBe(1);
    expect(onStateChange).not.toHaveBeenCalled();
  });
});

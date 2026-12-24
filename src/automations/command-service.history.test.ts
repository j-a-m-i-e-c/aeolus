// src/automations/command-service.history.test.ts
// phase-1-runtime-foundations Task 3 — command identity + durable history in CommandService.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { initSchema } from "../db/database.js";
import {
  CommandService,
  type CommandServiceDeps,
  type ExecutionContextProvider,
  restSource,
  automationSource,
} from "./command-service.js";
import { CommandHistoryStore } from "./command-history-store.js";
import { PendingCommandTracker } from "./pending-command-tracker.js";
import type { AutomationScopeResolver } from "./automation-scope-resolver.js";

vi.mock("../logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

let db: DatabaseType;
let store: CommandHistoryStore;

function baseDeps(overrides?: Partial<CommandServiceDeps>): CommandServiceDeps {
  return {
    mqttService: { isConnected: vi.fn().mockReturnValue(true), publish: vi.fn() } as unknown as CommandServiceDeps["mqttService"],
    connectorManager: {
      executeAction: vi.fn().mockResolvedValue({ success: true }),
      getAcknowledgementCapability: vi.fn().mockReturnValue(undefined),
    } as unknown as CommandServiceDeps["connectorManager"],
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as CommandServiceDeps["logger"],
    commandHistoryStore: store,
    ...overrides,
  };
}

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  store = new CommandHistoryStore(db);
});

afterEach(() => db.close());

describe("CommandService — commandId assignment", () => {
  it("assigns a commandId to a physical dispatch-only result and persists terminal_at", async () => {
    const svc = new CommandService(baseDeps());
    svc.registerHandler("device_action", async () => ({ success: true }));

    const result = await svc.execute({ type: "device_action", target: "dev-1", params: {} }, restSource());

    expect(result.commandId).toBeDefined();
    expect(result.lifecycleState).toBe("DISPATCHED");

    const rec = store.get(result.commandId!);
    expect(rec?.lifecycleState).toBe("DISPATCHED");
    expect(rec?.effectiveTier).toBe("dispatch");
    expect(rec?.terminalAt).toBeGreaterThan(0);
    expect(rec?.transitions.map((t) => t.toState)).toEqual(["REQUESTED", "DISPATCHED"]);
  });

  it("assigns a commandId even when no history store is configured", async () => {
    const svc = new CommandService(baseDeps({ commandHistoryStore: undefined }));
    svc.registerHandler("device_action", async () => ({ success: true }));

    const result = await svc.execute({ type: "device_action", target: "dev-1", params: {} }, restSource());
    expect(result.commandId).toBeDefined();
  });

  it.each([
    ["throwing handler", async () => { throw new Error("boom"); }],
    ["explicit failure", async () => ({ success: false, error: "offline" })],
  ])("attaches a commandId and records REQUESTED -> FAILED for a %s", async (_label, handler) => {
    const svc = new CommandService(baseDeps());
    svc.registerHandler("device_action", handler as never);

    const result = await svc.execute({ type: "device_action", target: "dev-1", params: {} }, restSource());
    expect(result.success).toBe(false);
    expect(result.commandId).toBeDefined();

    const rec = store.get(result.commandId!);
    expect(rec?.lifecycleState).toBe("FAILED");
    expect(rec?.terminalAt).toBeGreaterThan(0);
    expect(rec?.transitions.map((t) => t.toState)).toEqual(["REQUESTED", "FAILED"]);
  });
});

describe("CommandService — refusals create no record (locked decision 1)", () => {
  it("an unknown action type gets no commandId and no record", async () => {
    const svc = new CommandService(baseDeps());
    const result = await svc.execute({ type: "nope", target: "dev-1", params: {} }, restSource());
    expect(result.commandId).toBeUndefined();
    expect(result.lifecycleState).toBe("FAILED");
    expect(store.list()).toHaveLength(0);
  });

  it("a scope-refused automation command gets no commandId and no record", async () => {
    const scopeResolver: AutomationScopeResolver = {
      resolve: () => ({ kind: "scoped", tabId: "t1", deviceIds: new Set(["allowed"]), collections: new Set() }),
    };
    const svc = new CommandService(baseDeps({ scopeResolver }));
    svc.registerHandler("device_action", async () => ({ success: true }));

    const result = await svc.execute(
      { type: "device_action", target: "forbidden", params: {} },
      automationSource("rule-1"),
    );
    expect(result.failureKind).toBe("unauthorized");
    expect(result.commandId).toBeUndefined();
    expect(store.list()).toHaveLength(0);
  });
});

describe("CommandService — raw publish is not a Verified Command (Req 1.9)", () => {
  it("a publish action gets no commandId and creates no command record", async () => {
    const svc = new CommandService(baseDeps());
    svc.registerHandler("publish", async () => undefined);

    const result = await svc.execute({ type: "publish", target: "home/x", params: { payload: "on" } }, restSource());
    expect(result.commandId).toBeUndefined();
    expect(store.list()).toHaveLength(0);
  });
});

describe("CommandService — observed-tier durable timeline", () => {
  it("persists REQUESTED -> DISPATCHED -> OBSERVED for a confirmed command", async () => {
    const tracker = new PendingCommandTracker();
    const deviceRegistry = { getById: vi.fn().mockReturnValue({ id: "dev-1" }) };
    const svc = new CommandService(
      baseDeps({
        pendingCommandTracker: tracker,
        deviceRegistry: deviceRegistry as unknown as CommandServiceDeps["deviceRegistry"],
      }),
    );
    svc.registerHandler("device_action", async () => ({ success: true }));

    const promise = svc.execute(
      { type: "device_action", target: "dev-1", params: {} },
      restSource(),
      { condition: (s) => s.on === true, timeoutMs: 5000 },
    );
    await new Promise((r) => setTimeout(r, 10));
    tracker.observeState("dev-1", { on: true });
    const result = await promise;

    expect(result.lifecycleState).toBe("OBSERVED");
    expect(result.commandId).toBeDefined();
    const rec = store.get(result.commandId!);
    expect(rec?.effectiveTier).toBe("observed");
    expect(rec?.transitions.map((t) => t.toState)).toEqual(["REQUESTED", "DISPATCHED", "OBSERVED"]);
    expect(rec?.correlationId).toBeDefined();
  });
});

describe("CommandService — execution context linkage (design §2.3)", () => {
  it("stamps executionId/causationId from the execution context provider", async () => {
    const executionContext: ExecutionContextProvider = {
      current: () => ({ executionId: "exec-9", causationId: "evt-9" }),
    };
    const svc = new CommandService(baseDeps({ executionContext }));
    svc.registerHandler("device_action", async () => ({ success: true }));

    const result = await svc.execute(
      { type: "device_action", target: "dev-1", params: {} },
      automationSource("rule-7"),
    );
    const rec = store.get(result.commandId!);
    expect(rec?.executionId).toBe("exec-9");
    expect(rec?.causationId).toBe("evt-9");
    expect(rec?.ruleId).toBe("rule-7");
    expect(rec?.sourceKind).toBe("automation");
  });

  it("REST commands carry source metadata without an execution context", async () => {
    const svc = new CommandService(baseDeps());
    svc.registerHandler("device_action", async () => ({ success: true }));

    const result = await svc.execute(
      { type: "device_action", target: "dev-1", params: {} },
      restSource("dashboard"),
    );
    const rec = store.get(result.commandId!);
    expect(rec?.sourceKind).toBe("rest");
    expect(rec?.sourceId).toBe("dashboard");
    expect(rec?.executionId).toBeUndefined();
  });
});

describe("CommandService — independent command and recording outcomes", () => {
  it("refuses a command when the opening write throws without an error object", async () => {
    const svc = new CommandService(baseDeps());
    const handler = vi.fn();
    svc.registerHandler("device_action", handler);
    vi.spyOn(store, "create").mockImplementationOnce(() => { throw null; });
    const result = await svc.execute({ type: "device_action", target: "pump", params: {} }, restSource());
    expect(result).toMatchObject({ success: false, lifecycleState: "FAILED", error: expect.stringContaining("refused before dispatch") });
    expect(handler).not.toHaveBeenCalled();
    expect(store.list()).toHaveLength(0);
  });

  it.each(["command_records", "command_transitions"])("refuses dispatch if the opening %s insert is ignored", async table => {
    const emitted = vi.fn();
    const history = new CommandHistoryStore(db, emitted);
    const svc = new CommandService(baseDeps({ commandHistoryStore: history }));
    const dispatch = vi.fn().mockResolvedValue({ success: true });
    svc.registerHandler("device_action", dispatch);
    db.exec(`CREATE TEMP TRIGGER skip_open BEFORE INSERT ON ${table}
      ${table === "command_transitions" ? "WHEN NEW.to_state = 'REQUESTED'" : ""}
      BEGIN SELECT RAISE(IGNORE); END`);

    const action = { type: "device_action", target: "dev-1", params: {} };
    const result = await svc.execute(action, restSource());
    expect(result).toMatchObject({ success: false, lifecycleState: "FAILED", error: expect.stringContaining("refused before dispatch") });
    expect(dispatch).not.toHaveBeenCalled();
    expect(emitted).not.toHaveBeenCalled();
    expect(history.list()).toHaveLength(0);
    expect(db.prepare("SELECT count(*) FROM command_transitions").pluck().get()).toBe(0);
    db.exec("DROP TRIGGER skip_open");
    const next = await svc.execute(action, restSource());
    expect(next.success).toBe(true);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(history.get(next.commandId!)?.transitions.map(t => t.toState)).toEqual(["REQUESTED", "DISPATCHED"]);
  });

  it.each([
    [{ success: true, data: { intensity: 10 } }, "DISPATCHED"],
    [{ success: false, error: "offline" }, "FAILED"],
  ] as const)("preserves %j when recording %s fails", async (outcome, lifecycleState) => {
    const svc = new CommandService(baseDeps());
    const dispatch = vi.fn().mockResolvedValue(outcome);
    svc.registerHandler("device_action", dispatch);
    db.exec(`CREATE TEMP TRIGGER refuse_completion BEFORE INSERT ON command_transitions
      WHEN NEW.to_state != 'REQUESTED' BEGIN SELECT RAISE(ABORT, 'private fault'); END`);
    const action = { type: "device_action", target: "dev-1", params: {} };
    const result = await svc.execute(action, restSource());
    expect(result).toMatchObject({ ...outcome, lifecycleState, commandHistoryRecorded: false });
    expect(store.get(result.commandId!)?.lifecycleState).toBe("REQUESTED");
    expect(dispatch).toHaveBeenCalledOnce();

    db.exec("DROP TRIGGER refuse_completion");
    const next = await svc.execute(action, restSource());
    expect(next).not.toHaveProperty("commandHistoryRecorded");
    expect(store.get(next.commandId!)?.lifecycleState).toBe(lifecycleState);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("reports a dropped transition if the durable row disappears during dispatch", async () => {
    const svc = new CommandService(baseDeps());
    svc.registerHandler("device_action", async () => {
      db.exec("DELETE FROM command_records");
      return { success: true };
    });
    const result = await svc.execute({ type: "device_action", target: "dev-1", params: {} }, restSource());
    expect(result).toMatchObject({ success: true, lifecycleState: "DISPATCHED", commandHistoryRecorded: false });
  });
});

describe("evidence receipt timing", () => {
  const action = { type: "device_action", target: "pump", params: {} };
  const condition = (state: Record<string, unknown>) => state.flow === 12;
  const confirm = { condition, timeoutMs: 100 };

  beforeEach(() => { vi.useFakeTimers({ now: 1_000 }); });
  afterEach(() => { vi.useRealTimers(); });

  function fixture() {
    const emitted = vi.fn();
    const history = new CommandHistoryStore(db, emitted);
    const tracker = new PendingCommandTracker({ onTransition: event => history.recordIntermediate(event) });
    const deps = baseDeps({ pendingCommandTracker: tracker, commandHistoryStore: history });
    vi.mocked(deps.connectorManager.getAcknowledgementCapability).mockReturnValue({ supported: true });
    const service = new CommandService(deps);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const handler = vi.fn(() => held);
    service.registerHandler("device_action", handler);
    const reply = (message: { success?: boolean; state?: Record<string, unknown> }) => {
      tracker.route({ correlationId: history.list()[0]!.correlationId!, ...message });
    };
    return { service, handler, tracker, reply, release, emitted };
  }

  it("keeps the original matching reading while dispatch is pending, including across reload", async () => {
    const { service, handler, tracker, release, emitted } = fixture();
    // The match is in budget even though the handler finishes after the deadline.
    const result = service.execute(action, restSource(), { ...confirm, deviceId: "meter", timeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(1);
    tracker.observeState("meter", { flow: 12 });
    await vi.advanceTimersByTimeAsync(49);
    tracker.observeState("meter", { flow: 12 });
    release();
    const receipt = await result;
    expect(receipt).toMatchObject({ success: true, lifecycleState: "OBSERVED" });
    const saved = new CommandHistoryStore(db).get(receipt.commandId!)!;
    const timing = { evidenceReceivedAt: 1_001, dispatchPhaseAtReceipt: "pending" };
    expect(saved.transitions.map(t => [t.toState, t.timestamp])).toEqual([
      ["REQUESTED", 1_000], ["DISPATCHED", 1_050], ["OBSERVED", 1_050],
    ]);
    expect(saved.transitions[2]?.details).toMatchObject(timing);
    expect(emitted.mock.calls[2][0].details).toEqual(timing);
    expect(emitted.mock.calls[0][0]).not.toHaveProperty("details");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("treats a receipt queued before Aeolus processes a synchronous result as pending", async () => {
    const { service, tracker } = fixture();
    const order: string[] = [];
    service.registerHandler("device_action", () => {
      queueMicrotask(() => {
        order.push("receipt");
        tracker.observeState("pump", { flow: 12 });
      });
      return { success: true };
    });
    const pending = service.execute(action, restSource(), confirm);
    order.push("returned");
    const result = await pending;
    expect(order).toEqual(["returned", "receipt"]);
    expect(result.lifecycleState).toBe("OBSERVED");
    expect(store.get(result.commandId!)!.transitions.at(-1)?.details).toMatchObject({
      dispatchPhaseAtReceipt: "pending", evidenceReceivedAt: 1_000,
    });
  });

  it("distinguishes an inferred dispatch and a subsequent reading in the same millisecond", async () => {
    const { service, tracker, reply, release, emitted } = fixture();
    const result = service.execute(action, restSource(), confirm);
    reply({ success: true });
    release();
    await vi.advanceTimersByTimeAsync(0);
    tracker.observeState("pump", { flow: 12 });
    const saved = store.get((await result).commandId!)!;
    const early = { evidenceReceivedAt: 1_000, dispatchPhaseAtReceipt: "pending" };
    const later = { evidenceReceivedAt: 1_000, dispatchPhaseAtReceipt: "completed" };
    expect(saved.transitions.map(t => t.toState)).toEqual(["REQUESTED", "DISPATCHED", "ACKNOWLEDGED", "OBSERVED"]);
    expect(saved.transitions[1]?.details?.dispatchInferred).toBe(true);
    expect(saved.transitions[2]?.details).toMatchObject(early);
    expect(saved.transitions[3]?.details).toMatchObject(later);
    expect(emitted.mock.calls.map(([event]) => event.details)).toEqual([
      undefined, { dispatchInferred: true }, early, later,
    ]);
  });

  it.each([
    ["ACKNOWLEDGED", { success: true }, undefined],
    ["FAILED", { success: false }, undefined],
    ["STATE_MISMATCH", { state: { flow: 0 } }, confirm],
  ] as const)("records when the terminal %s reply arrived", async (state, message, options) => {
    const { service, reply, release, emitted } = fixture();
    const result = service.execute(action, restSource(), options);
    release();
    await vi.advanceTimersByTimeAsync(5);
    reply(message);
    const receipt = await result;
    expect(receipt.lifecycleState).toBe(state);
    const timing = { evidenceReceivedAt: 1_005, dispatchPhaseAtReceipt: "completed" };
    expect(store.get(receipt.commandId!)!.transitions.at(-1)?.details).toMatchObject(timing);
    expect(emitted.mock.calls.at(-1)?.[0].details).toEqual(timing);
  });

  it("does not attribute an early reading to a later handler failure", async () => {
    const { service, tracker, emitted } = fixture();
    const handler = vi.fn(async () => {
      tracker.observeState("pump", { flow: 12 });
      throw new Error("dispatch failed");
    });
    service.registerHandler("device_action", handler);
    const result = await service.execute(action, restSource(), confirm);
    expect(result).toMatchObject({ success: false, lifecycleState: "FAILED", error: "dispatch failed" });
    const saved = store.get(result.commandId!)!;
    expect(saved.transitions.map(t => t.toState)).toEqual(["REQUESTED", "FAILED"]);
    expect(saved.transitions[1]?.details?.evidenceReceivedAt).toBeUndefined();
    expect(emitted.mock.calls.at(-1)?.[0]).not.toHaveProperty("details");
    expect(handler).toHaveBeenCalledOnce();
  });

  it("does not invent a receipt on expiry, even with an unmatched reading", async () => {
    const { service, tracker, release, emitted } = fixture();
    const result = service.execute(action, restSource(), confirm);
    release();
    tracker.observeState("pump", { flow: 0 });
    await vi.advanceTimersByTimeAsync(100);
    tracker.observeState("pump", { flow: 12 });
    const receipt = await result;
    expect(receipt.lifecycleState).toBe("TIMED_OUT");
    const end = store.get(receipt.commandId!)!.transitions.at(-1)!;
    expect(end.details).not.toHaveProperty("evidenceReceivedAt");
    expect(end.details).not.toHaveProperty("dispatchPhaseAtReceipt");
    expect(emitted.mock.calls.at(-1)?.[0]).not.toHaveProperty("details");
  });
});

describe.each(["dispatch", "acknowledged", "observed"] as const)("dispatch errors at %s tier", tier => {
  function fixture() {
    const tracker = new PendingCommandTracker();
    const deps = baseDeps({ pendingCommandTracker: tracker });
    vi.mocked(deps.connectorManager.getAcknowledgementCapability).mockReturnValue({ supported: true });
    const service = new CommandService(deps);
    const execute = () => service.execute(
      { type: "device_action", target: "pump", params: {} }, automationSource("irrigation"),
      tier === "observed" ? { condition: () => true, timeoutMs: 100 } : undefined, tier,
    );
    return { service, tracker, execute };
  }

  it.each([
    ["throw", new Error("offline"), "offline"],
    ["empty rejection", undefined, "Command handler failed"],
    ["null rejection", null, "Command handler failed"],
    ["empty message", new Error(""), "Command handler failed"],
    ["raw rejection", "private data", "Command handler failed"],
    ["opaque rejection", { detail: "private data" }, "Command handler failed"],
  ] as const)("finalises history and releases the waiter once for %s", async (_, reason, error) => {
    const { service, tracker, execute } = fixture();
    const handler = vi.fn().mockRejectedValue(reason);
    service.registerHandler("device_action", handler);
    const result = await execute();
    expect(handler).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ success: false, lifecycleState: "FAILED", error });
    expect(tracker.size).toBe(0);
    const record = store.get(result.commandId!)!;
    expect(record.effectiveTier).toBe(tier);
    expect(record.transitions.map(t => t.toState)).toEqual(["REQUESTED", "FAILED"]);
    expect(record.terminalAt).toBeGreaterThan(0);
    expect(record.failureKind).toBe("execution");
    expect(record.error).toBe(error);
  });

  it("handles a synchronous throw even if reading its message also throws", async () => {
    const { service, tracker, execute } = fixture();
    const handler = vi.fn(() => {
      throw { get message() { throw new Error("private data"); } };
    });
    service.registerHandler("device_action", handler);
    const result = await execute();
    expect(handler).toHaveBeenCalledOnce();
    expect(tracker.size).toBe(0);
    expect(result).toMatchObject({ success: false, lifecycleState: "FAILED", error: "Command handler failed" });
    expect(store.get(result.commandId!)?.error).toBe(result.error);
  });

  it("keeps the original refusal when its history write fails, without retry", async () => {
    const { service, tracker, execute } = fixture();
    db.exec(`CREATE TEMP TRIGGER refuse_failure BEFORE INSERT ON command_transitions
      WHEN NEW.to_state = 'FAILED' BEGIN SELECT RAISE(ABORT, 'private fault'); END`);
    const refusal = { success: false, error: "offline", failureKind: "transport" };
    const handler = vi.fn().mockResolvedValue(refusal);
    service.registerHandler("device_action", handler);
    const result = await execute();
    expect(handler).toHaveBeenCalledOnce();
    expect(tracker.size).toBe(0);
    expect(result).toMatchObject({ ...refusal, lifecycleState: "FAILED", commandHistoryRecorded: false });
    expect(store.get(result.commandId!)!.transitions.map(t => t.toState)).toEqual(["REQUESTED"]);
  });
});

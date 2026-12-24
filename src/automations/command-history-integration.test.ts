// src/automations/command-history-integration.test.ts
// phase-1-runtime-foundations Task 4 — CommandService + PendingCommandTracker +
// CommandHistoryStore composed exactly as in the application root, proving the
// durable timeline (incl. intermediate ACKNOWLEDGED, Req 3.5) and restart
// reconciliation with zero physical dispatch.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { initSchema } from "../db/database.js";
import { CommandService, type CommandServiceDeps, restSource } from "./command-service.js";
import { CommandHistoryStore } from "./command-history-store.js";
import { PendingCommandTracker } from "./pending-command-tracker.js";

vi.mock("../logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

let db: DatabaseType;
let store: CommandHistoryStore;
let executeActionMock: ReturnType<typeof vi.fn>;

/** Compose the tracker + store adapter exactly like src/index.ts. */
function buildTracker(): PendingCommandTracker {
  return new PendingCommandTracker({
    onTransition: (ev) => store.recordIntermediate(ev),
  });
}

function buildService(tracker: PendingCommandTracker): CommandService {
  const deps = {
    mqttService: { isConnected: () => true, publish: vi.fn() },
    connectorManager: {
      executeAction: executeActionMock,
      getAcknowledgementCapability: () => ({ supported: true, responseTopic: "aeolus/acks/dev-1" }),
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    deviceRegistry: { getById: (id: string) => ({ id }) },
    pendingCommandTracker: tracker,
    commandHistoryStore: store,
  } as unknown as CommandServiceDeps;
  const svc = new CommandService(deps);
  svc.registerHandler("device_action", async (_a, _r, d) => d.connectorManager.executeAction("dev-1", { type: "on", deviceId: "dev-1", params: {} }));
  return svc;
}

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  store = new CommandHistoryStore(db);
  executeActionMock = vi.fn().mockResolvedValue({ success: true });
});

afterEach(() => db.close());

describe("durable timeline — observed tier with ACK before observation (Req 3.5)", () => {
  it.each([0, 12])("keeps an ACK with target flow=%d pending for the independent meter", async (flow) => {
    const tracker = buildTracker();
    const svc = buildService(tracker);
    const result = svc.execute(
      { type: "device_action", target: "dev-1", params: {} },
      restSource(),
      { deviceId: "meter", condition: (s) => Number(s.flow) > 0, timeoutMs: 10_000 },
    );

    const [{ commandId, correlationId }] = store.list();
    const reply = { correlationId: correlationId!, success: true, state: { flow } };
    tracker.route(reply);
    tracker.route(reply);
    tracker.observeState("dev-1", { flow: 12 });
    tracker.observeState("meter", { flow: 0 });
    expect(tracker.has(correlationId!)).toBe(true);
    expect(store.currentState(commandId)).toBe("ACKNOWLEDGED");

    tracker.observeState("meter", { flow: 12 });
    await expect(result).resolves.toMatchObject({ commandId, lifecycleState: "OBSERVED", success: true });
    const { transitions } = store.get(commandId)!;
    expect(transitions[0].details?.observedDeviceId).toBe("meter");
    expect(transitions.map((t) => t.toState)).toEqual([
      "REQUESTED", "DISPATCHED", "ACKNOWLEDGED", "OBSERVED",
    ]);
    expect(executeActionMock).toHaveBeenCalledOnce();
  });

  it("persists REQUESTED -> DISPATCHED -> ACKNOWLEDGED -> OBSERVED", async () => {
    const tracker = buildTracker();
    const svc = buildService(tracker);

    const promise = svc.execute(
      { type: "device_action", target: "dev-1", params: {} },
      restSource(),
      { condition: (s) => s.on === true, timeoutMs: 10_000 },
    );

    // The REQUESTED record (with correlationId) exists synchronously before the
    // dispatch handler's await resolves — route an ACK, then an observation.
    const correlationId = store.list()[0]?.correlationId;
    expect(correlationId).toBeDefined();
    tracker.route({ correlationId: correlationId!, success: true });
    tracker.observeState("dev-1", { on: true });

    const result = await promise;
    expect(result.lifecycleState).toBe("OBSERVED");
    expect(result.commandId).toBeDefined();

    expect(result).not.toHaveProperty("commandHistoryRecorded");
    const rec = store.get(result.commandId!);
    expect(rec?.transitions.map((t) => t.toState)).toEqual([
      "REQUESTED",
      "DISPATCHED",
      "ACKNOWLEDGED",
      "OBSERVED",
    ]);
    expect(rec?.lifecycleState).toBe("OBSERVED");
    expect(rec?.terminalAt).toBeGreaterThan(0);
    expect(executeActionMock).toHaveBeenCalledTimes(1);
  });
});

describe("restart reconciliation performs zero physical dispatch", () => {
  it("marks an in-flight command interrupted without re-dispatching", async () => {
    const tracker = buildTracker();
    const svc = buildService(tracker);

    // Start an observed command whose predicate never satisfies; let it reach a
    // durable DISPATCHED (non-terminal) then simulate a restart mid-flight.
    const promise = svc.execute(
      { type: "device_action", target: "dev-1", params: {} },
      restSource(),
      { condition: () => false, timeoutMs: 50 },
    );
    await new Promise((r) => setTimeout(r, 5)); // let dispatch settle -> DISPATCHED recorded

    const dispatchesBefore = executeActionMock.mock.calls.length;
    expect(dispatchesBefore).toBe(1);

    const reconciled = store.reconcileInterrupted(Date.now());
    expect(reconciled).toBe(1);
    // Reconciliation never re-dispatches a physical command.
    expect(executeActionMock).toHaveBeenCalledTimes(dispatchesBefore);

    const recs = store.list();
    expect(recs[0].lifecycleState).toBe("FAILED");
    expect(recs[0].failureKind).toBe("interrupted");
    expect(recs[0].terminalAt).toBeGreaterThan(0);

    // Drain the still-pending command (times out in the "old" process); its
    // late terminal transition is a no-op against the reconciled record.
    const result = await promise;
    expect(result.lifecycleState).toBe("TIMED_OUT");
    expect(store.get(recs[0].commandId)?.failureKind).toBe("interrupted");
  });
});

describe("command outcome when durable recording fails", () => {
  it.each([
    ["aborted transition", "BEFORE INSERT ON command_transitions WHEN NEW.to_state='OBSERVED'", "ABORT, 'private fault'"],
    ["ignored transition", "BEFORE INSERT ON command_transitions WHEN NEW.to_state='OBSERVED'", "IGNORE"],
    ["ignored summary", "BEFORE UPDATE ON command_records WHEN NEW.lifecycle_state='OBSERVED'", "IGNORE"],
  ])("keeps the observation and identifies an incomplete receipt on %s", async (_case, on, signal) => {
    const onRecorded = vi.fn();
    store = new CommandHistoryStore(db, onRecorded);
    const tracker = buildTracker();
    const svc = buildService(tracker);
    db.exec(`CREATE TEMP TRIGGER refuse_observed ${on} BEGIN SELECT RAISE(${signal}); END`);
    const result = svc.execute(
      { type: "device_action", target: "dev-1", params: {} }, restSource(),
      { deviceId: "meter", condition: (s) => s.flow === 12, timeoutMs: 1000 },
    );
    const [{ commandId, correlationId }] = store.list();
    tracker.route({ correlationId: correlationId!, success: true });
    tracker.observeState("meter", { flow: 12 });
    const done = await result;
    expect(done).toMatchObject({ commandId, correlationId, lifecycleState: "OBSERVED", success: true, commandHistoryRecorded: false });
    expect(JSON.stringify(done)).not.toContain("private fault");
    const record = store.get(commandId)!;
    expect(record.lifecycleState).toBe("ACKNOWLEDGED");
    expect(record.terminalAt).toBeUndefined();
    expect(record.transitions.map((t) => t.toState)).toEqual(["REQUESTED", "DISPATCHED", "ACKNOWLEDGED"]);
    expect(onRecorded).not.toHaveBeenCalledWith(expect.objectContaining({ state: "OBSERVED" }));
    expect(tracker.size).toBe(0);
    // Existing restart policy is unchanged. It cannot recover the unsaved observation.
    expect(store.reconcileInterrupted(Date.now())).toBe(1);
    const recovered = store.get(commandId)!;
    expect(recovered).toMatchObject({
      lifecycleState: "FAILED", failureKind: "interrupted", success: false,
      error: "Aeolus restarted with no final outcome recorded for this command",
    });
    expect(recovered.transitions.slice(0, -1)).toEqual(record.transitions);
    expect(recovered.transitions.at(-1)).toMatchObject({
      fromState: "ACKNOWLEDGED", toState: "FAILED",
      details: { reason: "The final outcome was not recorded before restart. Aeolus did not replay the command." },
    });
    expect(store.reconcileInterrupted(Date.now())).toBe(0);
    expect(executeActionMock).toHaveBeenCalledOnce();
  });

  it("reports a missing ACK even if the subsequent observation is saved", async () => {
    const tracker = buildTracker();
    const svc = buildService(tracker);
    db.exec(`CREATE TEMP TRIGGER refuse_ack BEFORE INSERT ON command_transitions
      WHEN NEW.to_state='ACKNOWLEDGED' BEGIN SELECT RAISE(ABORT, 'private fault'); END`);
    const result = svc.execute(
      { type: "device_action", target: "dev-1", params: {} }, restSource(),
      { condition: (s) => s.on === true, timeoutMs: 1000 },
    );
    const [{ commandId, correlationId }] = store.list();
    tracker.route({ correlationId: correlationId!, success: true, state: { on: true } });
    await expect(result).resolves.toMatchObject({ commandId, lifecycleState: "OBSERVED", success: true, commandHistoryRecorded: false });
    expect(store.get(commandId)!.transitions.map(t => t.toState)).toEqual(["REQUESTED", "DISPATCHED", "OBSERVED"]);
    expect(executeActionMock).toHaveBeenCalledOnce();
  });
});

// showcase-cleanup §2.7 — `devices.executionEvidence()` across the real isolate boundary.
//
// Separate from the pure store tests because the part that can only fail here is the
// bridge: isolated-vm transfers primitives as call arguments and throws on anything
// else, so a no-argument call passing `undefined` through `applySync` is exactly the
// shape that looks fine in TypeScript and breaks at runtime. It also confirms the
// host resolves the execution id itself — authored Logic has no way to learn its own,
// so if that resolution were wrong the call would simply always answer nothing.

import { describe, expect, it, onTestFinished } from "vitest";
import Database from "better-sqlite3";
import { Sandbox } from "../automations/sandbox.js";
import { CommandHistoryStore, type CommandRecord } from "../automations/command-history-store.js";
import { runInExecutionContext } from "../automations/execution-context.js";
import { initSchema } from "../db/database.js";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import type { ActionResult, Device } from "../core/types.js";

let isolatedVmAvailable = true;
try {
  await import("isolated-vm");
} catch {
  isolatedVmAvailable = false;
}

const realIt = isolatedVmAvailable ? it : it.skip;

const devices: Device[] = [
  { id: "dmx-1", name: "Lighting Desk", type: "switch", capabilities: ["on/off"], state: {}, integration: "mqtt", lastSeen: 1 },
  { id: "fx-1", name: "Stage FX Rack", type: "switch", capabilities: ["on/off"], state: {}, integration: "mqtt", lastSeen: 1 },
];

function record(overrides: Partial<CommandRecord> & { commandId: string }): CommandRecord {
  return {
    sourceKind: "automation",
    targetDeviceId: "dmx-1",
    actionType: "device_action",
    effectiveTier: "dispatch",
    lifecycleState: "DISPATCHED",
    requestedAt: 1_000,
    ...overrides,
  };
}

/** A store already holding one execution's two commands, as a real cue would leave it. */
function seededStore(): CommandHistoryStore {
  const db = new Database(":memory:");
  onTestFinished(() => { db.close(); });
  db.pragma("foreign_keys = ON");
  initSchema(db);
  const store = new CommandHistoryStore(db);

  store.create(
    record({
      commandId: "cmd-dmx",
      ruleId: "rule-show",
      executionId: "X1",
      requestedAt: 1_000,
      targetDeviceName: "Lighting Desk",
      intentLabel: "Lighting cue · chorus",
      triggerTopic: "ui/rule-show/run-cue",
    }),
  );
  store.create(
    record({
      commandId: "cmd-fx",
      ruleId: "rule-show",
      executionId: "X1",
      requestedAt: 2_000,
      targetDeviceId: "fx-1",
      targetDeviceName: "Stage FX Rack",
      intentLabel: "Fire stage effect · confetti",
      triggerTopic: "ui/rule-show/run-cue",
    }),
  );
  // Another rule's execution, deliberately sharing nothing but the database.
  store.create(record({ commandId: "cmd-other", ruleId: "rule-bunker", executionId: "X2" }));

  return store;
}

function makeSandbox(store: CommandHistoryStore | undefined, projected: Record<string, unknown>): Sandbox {
  const commandService = {
    execute: async (): Promise<ActionResult> => ({
      success: true,
      lifecycleState: "DISPATCHED",
      commandId: "cmd-new",
    }),
  };
  return new Sandbox({
    commandService: commandService as never,
    deviceRegistry: { getAll: () => devices } as never,
    commandHistoryStore: store,
    stateStore: {
      get: (_ruleId: string, key: string) => projected[key],
      set: (_ruleId: string, key: string, value: unknown) => {
        projected[key] = value;
      },
      getAll: () => projected,
      delete: (_ruleId: string, key: string) => {
        delete projected[key];
      },
    } as never,
  });
}

const context = { topic: "ui/rule-show/run-cue", deviceId: "", state: {}, timestamp: 1 };

describe("command and execution evidence across the real isolate boundary", () => {
  realIt("keeps missing command evidence distinct from a successful action and an earlier cue", async () => {
    const projected: Record<string, unknown> = {};
    const sandbox = makeSandbox(seededStore(), projected);

    // The dispatcher returns a receipt for cmd-new but the history store has no row for it.
    const result = await runInExecutionContext({ executionId: "X3", automationId: "rule-show" }, () =>
      sandbox.execute(`
        automation({ actions: async () => {
          const receipt = await devices.action("dmx-1", "on");
          state.set("receipt", receipt);
          state.set("missing", devices.commandEvidence(receipt.commandId) === undefined);
          state.set("otherRuleMissing", devices.commandEvidence("cmd-other") === undefined);
          state.set("currentMissing", devices.executionEvidence() === undefined);
          state.set("earlier", devices.commandEvidence("cmd-dmx"));
        } });
      `, context, "rule-show"),
    );

    expect(result).toEqual({ success: true });
    expect(projected).toMatchObject({
      receipt: { success: true, commandId: "cmd-new" },
      missing: true, otherRuleMissing: true, currentMissing: true,
      earlier: {
        commandId: "cmd-dmx", executionId: "X1", targetDeviceName: "Lighting Desk",
        transitions: [{ toState: "DISPATCHED", timestamp: 1_000 }],
      },
    });
  });

  realIt("returns the running execution's commands with no argument", async () => {
    const projected: Record<string, unknown> = {};
    const sandbox = makeSandbox(seededStore(), projected);

    // The no-argument call is the normal one, and the one that would break if
    // `undefined` were not transferable through applySync.
    const result = await runInExecutionContext({ executionId: "X1", automationId: "rule-show" }, () =>
      sandbox.execute(
        `automation({ actions: [async function run() {
           state.set("lastExecution", devices.executionEvidence());
         }] });`,
        context,
        "rule-show",
      ),
    );

    expect(result).toEqual({ success: true });
    const group = projected.lastExecution as {
      executionId: string;
      triggerTopic: string;
      commands: Array<{ commandId: string; transitions: unknown[] }>;
    };
    expect(group.executionId).toBe("X1");
    expect(group.triggerTopic).toBe("ui/rule-show/run-cue");
    // Oldest first, and with the transitions the proof model needs.
    expect(group.commands.map((entry) => entry.commandId)).toEqual(["cmd-dmx", "cmd-fx"]);
    expect(group.commands[0]!.transitions).toHaveLength(1);
  });

  realIt("returns both generations and restart interruption on a trusted delivery's command", async () => {
    const db = new Database(":memory:");
    onTestFinished(() => { db.close(); });
    runMigrations(db, migrations, { skipCheckpoint: true });
    const store = new CommandHistoryStore(db);
    const provenance = {
      deploymentGeneration: 9, triggerDeploymentGeneration: 3,
      triggerProvenance: "host", triggerCauseProvenance: "mqtt", triggerSubscriptionId: "sub-1",
    } as const;
    store.create(record({
      commandId: "cmd-event", ruleId: "rule-show", executionId: "X3", ...provenance,
    }));
    expect(store.reconcileInterrupted(2_000)).toBe(1);

    const projected: Record<string, unknown> = {};
    const result = await makeSandbox(store, projected).execute(`
      automation({ actions: () => {
        state.set("receipt", devices.commandEvidence("cmd-event"));
        state.set("group", devices.executionEvidence("X3"));
      } });
    `, context, "rule-show");

    expect(result).toEqual({ success: true });
    const expected = { ...provenance, failureKind: "interrupted", lifecycleState: "FAILED" };
    expect(projected.receipt).toMatchObject(expected);
    expect(projected.group).toMatchObject({ commands: [expected] });
    expect(projected.group).not.toHaveProperty("triggerDeploymentGeneration");
  });

  realIt("reads a previous execution's trigger without borrowing the current topic", async () => {
    const projected: Record<string, unknown> = {};
    const store = seededStore();
    store.create(record({
      commandId: "cmd-previous", ruleId: "rule-show", executionId: "X0",
      triggerKind: "mqtt-device", triggerId: "sensor-3",
    }));
    const sandbox = makeSandbox(store, projected);
    const result = await runInExecutionContext(
      { executionId: "X1", automationId: "rule-show", triggerTopic: context.topic },
      () => sandbox.execute(`
        automation({ actions: async () => {
          state.set("previous", devices.executionEvidence("X0"));
        } });
      `, context, "rule-show"),
    );

    expect(result).toEqual({ success: true });
    expect(projected.previous).toMatchObject({
      executionId: "X0", triggerKind: "mqtt-device", triggerId: "sensor-3",
      commands: [{ commandId: "cmd-previous" }],
    });
    expect(projected.previous).not.toHaveProperty("triggerTopic");
  });

  realIt("refuses another rule's execution even given the correct id", async () => {
    const projected: Record<string, unknown> = {};
    const sandbox = makeSandbox(seededStore(), projected);

    // The scope boundary, exercised the way it would actually be crossed: an explicit
    // id is accepted from the isolate, so the rule predicate is the only thing
    // stopping an automation reading another's commands.
    const result = await runInExecutionContext({ executionId: "X1", automationId: "rule-show" }, () =>
      sandbox.execute(
        `automation({ actions: [async function run() {
           state.set("leaked", devices.executionEvidence("X2") === undefined ? "denied" : "leaked");
         }] });`,
        context,
        "rule-show",
      ),
    );

    expect(result).toEqual({ success: true });
    expect(projected.leaked).toBe("denied");
  });

  realIt("answers undefined outside any execution", async () => {
    const projected: Record<string, unknown> = {};
    const sandbox = makeSandbox(seededStore(), projected);

    const result = await sandbox.execute(
      `automation({ actions: [async function run() {
         state.set("outside", devices.executionEvidence() === undefined ? "none" : "something");
       }] });`,
      context,
      "rule-show",
    );

    expect(result).toEqual({ success: true });
    expect(projected.outside).toBe("none");
  });

  realIt("reads an explicit execution from state without inventing a trigger or an active run", async () => {
    const store = seededStore();
    store.create(record({ commandId: "manual", ruleId: "rule-show", executionId: "X0" }));
    const projected: Record<string, unknown> = { savedId: "X0" };
    const sandbox = makeSandbox(store, projected);
    const result = await sandbox.execute(`
      automation({ actions: () => {
        state.set("previous", devices.executionEvidence(state.get("savedId")));
        state.delete("savedId");
        state.set("missing", state.get("savedId") === undefined);
        state.set("currentMissing", devices.executionEvidence() === undefined);
      } });
    `, context, "rule-show");

    expect(result).toEqual({ success: true });
    expect(projected).toEqual({
      previous: { executionId: "X0", commands: [expect.objectContaining({ commandId: "manual" })] },
      missing: true, currentMissing: true,
    });
  });

  realIt("returns undefined from both evidence methods without a history store", async () => {
    const projected: Record<string, unknown> = {};
    const sandbox = makeSandbox(undefined, projected);

    const result = await sandbox.execute(
      `automation({ actions: [async function run() {
         state.set("commandMissing", devices.commandEvidence("cmd-dmx") === undefined);
         state.set("executionMissing", devices.executionEvidence("X1") === undefined);
       }] });`,
      context,
      "rule-show",
    );

    expect(result).toEqual({ success: true });
    expect(projected).toEqual({ commandMissing: true, executionMissing: true });
  });
});

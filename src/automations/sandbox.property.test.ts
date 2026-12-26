// src/automations/sandbox.property.test.ts
import { describe, it, expect } from "vitest";
import * as fc from "fast-check";
import type { ActionResult, Device } from "../core/types.js";
import type { DeviceRegistry } from "../core/device-registry.js";
import type { AutomationStateStore } from "./automation-state-store.js";
import type { CommandService } from "./command-service.js";
import { Sandbox, classifySandboxError, type SandboxFailureReason } from "./sandbox.js";

const nativeAvailable = await import("isolated-vm").then(() => true, (error) => {
  if (process.env.GITHUB_ACTIONS === "true") throw error;
  return false;
});

function makeDevice(id: string, selected = true): Device {
  return {
    id, name: id, type: "light", capabilities: [], state: { selected },
    integration: "mock", lastSeen: 1,
  };
}

// Exercise both the authored predicate and the host callback. State captures
// exactly what the script received, including a failure before any dispatch.
async function runBulk(
  devices: Device[],
  predicate: string,
  dispatch: (id: string) => Promise<ActionResult>,
) {
  const calls: string[] = [];
  const execute: CommandService["execute"] = (action) => {
    calls.push(action.target);
    return dispatch(action.target);
  };
  let bulk: unknown;
  const set: AutomationStateStore["set"] = (_rule, _key, value) => {
    bulk = value;
    return true;
  };
  const sandbox = new Sandbox({
    commandService: { execute } as CommandService,
    deviceRegistry: { getAll: () => devices } as DeviceRegistry,
    stateStore: { set } as AutomationStateStore,
  });
  const result = await sandbox.execute(`
    automation({ actions: async () => {
      const outcome = await devices.actionAll(${predicate}, "on");
      state.set("bulk", outcome);
    } });
  `, { topic: "", deviceId: "", state: {}, timestamp: 1 }, "rule-bulk");
  expect(result).toEqual({ success: true });
  return { calls, bulk };
}

describe.skipIf(!nativeAvailable)("Properties 12 and 13: devices.actionAll through the real isolate", () => {
  it("counts successes, refusals and rejected dispatches in issue order", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.constantFrom("ok", "refused", "rejected", "non-error"), { maxLength: 20 }),
      async (outcomes) => {
        const devices = outcomes.map((_, i) => makeDevice(String(i)));
        const { calls, bulk } = await runBulk(devices, "() => true", async (id) => {
          // A faster second receipt must never overtake the first in the returned array.
          if (id === "0") await new Promise<void>(resolve => setImmediate(resolve));
          switch (outcomes[Number(id)]) {
            case "rejected": throw new Error("offline");
            case "non-error": return Promise.reject("offline");
            case "refused": return { success: false, error: "refused" };
            default: return { success: true };
          }
        });
        expect(calls).toEqual(devices.map(d => d.id));
        expect(bulk).toEqual({
          total: outcomes.length,
          succeeded: outcomes.filter(o => o === "ok").length,
          failed: outcomes.filter(o => o !== "ok").length,
          results: outcomes.map((outcome, i) => {
            const deviceId = String(i);
            if (outcome === "ok") return { deviceId, success: true };
            if (outcome === "refused") return { deviceId, success: false, error: "refused" };
            const error = outcome === "rejected" ? "offline" : "Command execution failed";
            return { deviceId, success: false, error, failureKind: "execution" };
          }),
        });
      },
    ), { numRuns: 200, examples: [[["ok", "refused", "rejected", "non-error"]]] });
  });

  it("sends nothing for an empty selection", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.uuid(), { maxLength: 10 }), async ids => {
      const result = await runBulk(ids.map(id => makeDevice(id)), "() => false", async () => ({ success: true }));
      expect(result).toEqual({ calls: [], bulk: { total: 0, succeeded: 0, failed: 0, results: [] } });
    }));
  });

  it("reports a throwing predicate without dispatching partial matches", async () => {
    await fc.assert(fc.asyncProperty(fc.string({ minLength: 1 }), async error => {
      const predicate = `d => { if (d.id === "first") return true; throw new Error(${JSON.stringify(error)}); }`;
      const result = await runBulk([makeDevice("first"), makeDevice("last")], predicate, async () => ({ success: true }));
      expect(result).toEqual({ calls: [], bulk: { total: 0, succeeded: 0, failed: 0, results: [], error } });
    }));
  });

  it("dispatches each selected ID once, in first match order", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({ id: fc.integer({ min: 0, max: 5 }), selected: fc.boolean() }), { minLength: 1, maxLength: 15 }),
      async specs => {
        const devices = specs.map(s => makeDevice(String(s.id), s.selected));
        const expected: string[] = [];
        for (const { id, selected } of specs) {
          if (selected && !expected.includes(String(id))) expected.push(String(id));
        }
        const { calls, bulk } = await runBulk(devices, "d => d.state.selected", async () => ({ success: true }));
        expect(calls).toEqual(expected);
        expect(bulk).toEqual({
          total: expected.length, succeeded: expected.length, failed: 0,
          results: expected.map(deviceId => ({ deviceId, success: true })),
        });
      },
    ), {
      numRuns: 200,
      examples: [[[
        { id: 3, selected: false }, { id: 2, selected: true },
        { id: 3, selected: true }, { id: 2, selected: true },
      ]]],
    });
  });
});

// ─── Property 1: Sandbox error classification is accurate and honors precedence ─────

// Feature: verified-command-execution, Property 1: Sandbox error classification is accurate and honors precedence
describe("Property 1: Sandbox error classification is accurate and honors precedence", () => {
  it("timeout signature always classifies as timeout regardless of disposal", () => {
    fc.assert(
      fc.property(
        fc.boolean(), // isolateWasDisposed
        fc.constantFrom(
          "Script execution timed out",
          "execution timed out after 5000ms",
          "TIMED OUT",
        ),
        (disposed, message) => {
          const result = classifySandboxError(new Error(message), disposed);
          expect(result.reason).toBe("timeout");
          expect(result.error).toBe(message);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("memory signature classifies as memory when no timeout signature", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "memory limit reached",
          "Array buffer allocation failed",
          "Isolate was disposed",
        ),
        fc.boolean(),
        (message, disposed) => {
          const result = classifySandboxError(new Error(message), disposed);
          expect(result.reason).toBe("memory");
          expect(result.error).toBe(message);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("isolateWasDisposed=true classifies as memory when no timeout signature", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }).filter((s) => !/timed out/i.test(s) && !/memory limit|array buffer allocation failed|disposed/i.test(s)),
        (message) => {
          const result = classifySandboxError(new Error(message), true);
          expect(result.reason).toBe("memory");
          expect(result.error).toBe(message);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("any other error classifies as runtime", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }).filter((s) => !/timed out/i.test(s) && !/memory limit|array buffer allocation failed|disposed/i.test(s)),
        (message) => {
          const result = classifySandboxError(new Error(message), false);
          expect(result.reason).toBe("runtime");
          expect(result.error).toBe(message);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("error string is always non-empty and equals the original message", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.boolean(),
        (message, disposed) => {
          const result = classifySandboxError(new Error(message), disposed);
          expect(result.error).toBe(message);
          expect(result.error.length).toBeGreaterThan(0);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("timeout precedence wins over memory (timeout signature + disposal)", () => {
    // When both timeout and memory signatures apply, timeout wins (chronological first)
    const result = classifySandboxError(new Error("Script execution timed out"), true);
    expect(result.reason).toBe("timeout");
  });
});

// ─── Property 2: Sandbox execution always resolves ───────────────────────────

// Feature: verified-command-execution, Property 2: Sandbox execution always resolves
describe("Property 2: Sandbox execution always resolves", () => {
  it("classifySandboxError always returns a valid reason and never throws", () => {
    fc.assert(
      fc.property(
        fc.string(), // arbitrary error message (including empty)
        fc.boolean(), // isolateWasDisposed
        (message, disposed) => {
          // Should never throw
          const result = classifySandboxError(new Error(message), disposed);
          const validReasons: SandboxFailureReason[] = ["runtime", "timeout", "memory"];
          expect(validReasons).toContain(result.reason);
          expect(typeof result.error).toBe("string");
        },
      ),
      { numRuns: 200 },
    );
  });
});

// ─── Feature: command-completion-tier ────────────────────────────────────────

import { dispatchScriptAction, describeTierValue } from "./sandbox.js";
import type { ActionDescriptor } from "./command-service.js";
import type { ConfirmationTier } from "./command-lifecycle.js";

/** The three valid completion tiers. */
const VALID_TIERS: ConfirmationTier[] = ["dispatch", "acknowledged", "observed"];

/** A minimal stand-in for CommandService.execute that records its calls. */
interface ExecuteCall {
  descriptor: ActionDescriptor;
  ruleId: string;
  requiredTier: ConfirmationTier | undefined;
}
function makeExecuteSpy() {
  const calls: ExecuteCall[] = [];
  const execute = async (
    descriptor: ActionDescriptor,
    ruleId: string,
    _confirm?: unknown,
    requiredTier?: ConfirmationTier,
  ): Promise<ActionResult> => {
    calls.push({ descriptor, ruleId, requiredTier });
    return { success: true, lifecycleState: "DISPATCHED" };
  };
  return { calls, execute: execute as never };
}

const descriptor: ActionDescriptor = { type: "device_action", target: "d1", params: { actionType: "toggle" } };

/**
 * Non-tier values (never one of dispatch/acknowledged/observed). `undefined` is
 * excluded because it means "no tier supplied", not an invalid tier.
 */
const nonTierArb: fc.Arbitrary<unknown> = fc
  .oneof(
    fc.string(),
    fc.integer(),
    fc.boolean(),
    fc.constant(null),
    fc.constantFrom("DISPATCH", "Observed", "ack", "verified", ""),
    fc.object(),
  )
  .filter((v) => !VALID_TIERS.includes(v as ConfirmationTier));

// Feature: command-completion-tier, Property 5: An invalid script tier fails validation without dispatching
describe("Property 5: An invalid script tier fails validation without dispatching", () => {
  it("an invalid per-call tier fails without invoking execute, naming the invalid value", async () => {
    await fc.assert(
      fc.asyncProperty(nonTierArb, async (perCallTier) => {
        const spy = makeExecuteSpy();
        const result = await dispatchScriptAction(
          { execute: spy.execute },
          descriptor,
          "rule-1",
          undefined,
          perCallTier,
        );

        expect(result.success).toBe(false);
        expect(spy.calls).toHaveLength(0); // never dispatched
        expect(result.lifecycleState).toBe("FAILED");
        expect(result.error).toContain(describeTierValue(perCallTier));
      }),
      { numRuns: 200 },
    );
  });

  it("reports the object tag and never dispatches when the tier cannot be converted to text", async () => {
    const spy = makeExecuteSpy();
    const result = await dispatchScriptAction(spy, descriptor, "rule-1", undefined, { toString: null });
    expect(result).toEqual({
      success: false, lifecycleState: "FAILED", error: "Invalid completion tier '[object Object]'",
    });
    expect(spy.calls).toHaveLength(0);
  });

  it("a valid per-call tier is passed through to execute unchanged", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<ConfirmationTier>(...VALID_TIERS),
        async (perCallTier) => {
          const spy = makeExecuteSpy();
          const result = await dispatchScriptAction(
            { execute: spy.execute },
            descriptor,
            "rule-1",
            undefined,
            perCallTier,
          );

          expect(result.success).toBe(true);
          expect(spy.calls).toHaveLength(1);
          // The per-call tier is the only tier an automation states (Req 5.1, 5.2).
          expect(spy.calls[0].requiredTier).toBe(perCallTier);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("no per-call tier omits requiredTier so the boundary picks highest-available", async () => {
    const spy = makeExecuteSpy();
    const result = await dispatchScriptAction(
      { execute: spy.execute },
      descriptor,
      "rule-1",
      undefined,
      undefined,
    );
    expect(result.success).toBe(true);
    expect(spy.calls).toHaveLength(1);
    // Absent ⇒ each device independently resolves to its own provable maximum (Req 5.3).
    expect(spy.calls[0].requiredTier).toBeUndefined();
  });
});


// ─── Task 15.4: Example tests for planAutomationBody and shouldStopAfter ─────
// Validates: Requirements 11.2, 11.5, 11.6

import { planAutomationBody, shouldStopAfter } from "./sandbox.js";

describe("planAutomationBody — example tests", () => {
  it("with all-success outcomes includes all indices and aggregateSuccess is true", () => {
    const outcomes = [
      { success: true },
      { success: true },
      { success: true },
      { success: true },
      { success: true },
    ];
    const plan = planAutomationBody(outcomes, false);
    expect(plan.invokedIndices).toEqual([0, 1, 2, 3, 4]);
    expect(plan.aggregateSuccess).toBe(true);
  });

  it("with a failure at index 2 of 5 stops at index 2 when continueOnFailure=false", () => {
    const outcomes = [
      { success: true },
      { success: true },
      { success: false },
      { success: true },
      { success: true },
    ];
    const plan = planAutomationBody(outcomes, false);
    expect(plan.invokedIndices).toEqual([0, 1, 2]);
    expect(plan.aggregateSuccess).toBe(false);
  });

  it("with a failure at index 2 of 5 includes all 5 when continueOnFailure=true and aggregateSuccess is false", () => {
    const outcomes = [
      { success: true },
      { success: true },
      { success: false },
      { success: true },
      { success: true },
    ];
    const plan = planAutomationBody(outcomes, true);
    expect(plan.invokedIndices).toEqual([0, 1, 2, 3, 4]);
    expect(plan.aggregateSuccess).toBe(false);
  });

  it("with empty outcomes returns empty invokedIndices and aggregateSuccess=true", () => {
    const plan = planAutomationBody([], false);
    expect(plan.invokedIndices).toEqual([]);
    expect(plan.aggregateSuccess).toBe(true);
  });
});

describe("shouldStopAfter — example tests", () => {
  it("returns true for failed outcome with continueOnFailure=false", () => {
    expect(shouldStopAfter({ success: false }, false)).toBe(true);
  });

  it("returns false for failed outcome with continueOnFailure=true", () => {
    expect(shouldStopAfter({ success: false }, true)).toBe(false);
  });

  it("returns false for success outcome regardless of continueOnFailure", () => {
    expect(shouldStopAfter({ success: true }, false)).toBe(false);
    expect(shouldStopAfter({ success: true }, true)).toBe(false);
  });
});


// ─── Property 16: Fail-fast action ordering ──────────────────────────────────

// Feature: verified-command-execution, Property 16: Fail-fast action ordering
describe("Property 16: Fail-fast action ordering", () => {
  it("runner invokes actions in order and respects fail-fast / continueOnFailure semantics", () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ success: fc.boolean() }), { minLength: 1 }),
        fc.boolean(),
        (outcomes, continueOnFailure) => {
          const plan = planAutomationBody(outcomes, continueOnFailure);

          // invokedIndices are sequential starting from 0
          for (let i = 0; i < plan.invokedIndices.length; i++) {
            expect(plan.invokedIndices[i]).toBe(i);
          }

          const firstFailureIndex = outcomes.findIndex((o) => !o.success);

          if (!continueOnFailure) {
            // When continueOnFailure=false: if any outcome is false, no index
            // after the first failure is included; the last invokedIndex is the
            // index of the first failure.
            if (firstFailureIndex !== -1) {
              expect(plan.invokedIndices[plan.invokedIndices.length - 1]).toBe(firstFailureIndex);
              expect(plan.invokedIndices.length).toBe(firstFailureIndex + 1);
            } else {
              // All succeeded — all indices invoked
              expect(plan.invokedIndices.length).toBe(outcomes.length);
            }
          } else {
            // When continueOnFailure=true: invokedIndices covers ALL indices (0..length-1)
            expect(plan.invokedIndices.length).toBe(outcomes.length);
            for (let i = 0; i < outcomes.length; i++) {
              expect(plan.invokedIndices[i]).toBe(i);
            }
          }

          // aggregateSuccess is true only when all invoked outcomes have success=true
          const allInvokedSucceeded = plan.invokedIndices.every(
            (idx) => outcomes[idx].success,
          );
          expect(plan.aggregateSuccess).toBe(allInvokedSucceeded);
        },
      ),
      { numRuns: 200 },
    );
  });
});

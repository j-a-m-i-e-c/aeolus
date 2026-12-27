// src/event-subscriptions/startup-order.test.ts — F3-E2-C2 (application-events §6a): the
// composition root verifies and replays the H3a journal, then reconciles event
// subscriptions, and only then registers automations. And it mounts the subscription API.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const index = readFileSync(path.resolve(import.meta.dirname, "..", "index.ts"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const runtime = readFileSync(path.resolve(import.meta.dirname, "..", "bootstrap", "automation-runtime.ts"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const at = (pattern: RegExp) => {
  const match = pattern.exec(index);
  expect(match, String(pattern)).not.toBeNull();
  return match!.index;
};

describe("startup order", () => {
  it("journal first, then subscription reconciliation, then registration", () => {
    const journal = at(/startMachineAccess\(db,/);
    const installed = at(/installMachineAccess\(machineAccessService\)/);
    const construct = at(/= createAutomationRuntime\(\{/);
    const reconcile = at(/reconcileEventSubscriptions\(db\)/);
    const register = at(/loadUiRules\(engine,/);
    const dispatch = at(/trustedEventDispatcher\.enable\(\)/);
    expect(journal).toBeLessThan(installed);
    expect(installed).toBeLessThan(construct);
    expect(construct).toBeLessThan(reconcile);
    expect(reconcile).toBeLessThan(register);
    // F3-E2-C3 (§6a step 5): trusted dispatch is enabled last.
    expect(register).toBeLessThan(dispatch);
  });

  it("reaches the dispatcher only through the event service (broker isolation)", () => {
    // The dispatcher is constructed once and handed only to the AutomationEventService.
    // Runtime uses it for construction, event service and return. The entry
    // point receives it, enables it and reads diagnostics only.
    expect(runtime.match(/trustedEventDispatcher\b/g)).toHaveLength(3);
    expect(index.match(/trustedEventDispatcher\b/g)).toHaveLength(3);
    expect(runtime).toMatch(/new AutomationEventService\(\{[\s\S]*?dispatcher: trustedEventDispatcher,/);
  });

  it("mounts the admin event subscription API with the public-demo flag", () => {
    expect(index).toMatch(/app\.use\("\/api", createEventSubscriptionRoutes\(\{ db, publicDemo: config\.publicDemo\.enabled, diagnostics: /);
  });
});

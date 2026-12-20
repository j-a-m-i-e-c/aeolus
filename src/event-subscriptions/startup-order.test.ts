// src/event-subscriptions/startup-order.test.ts — F3-E2-C2 (application-events §6a): the
// composition root verifies and replays the H3a journal, then reconciles event
// subscriptions, and only then registers automations. And it mounts the subscription API.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const index = readFileSync(path.resolve(import.meta.dirname, "..", "index.ts"), "utf8")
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
    const reconcile = at(/reconcileEventSubscriptions\(db\)/);
    const register = at(/loadUiRules\(engine,/);
    expect(journal).toBeLessThan(installed);
    expect(installed).toBeLessThan(reconcile);
    expect(reconcile).toBeLessThan(register);
  });

  it("mounts the admin event subscription API with the public-demo flag", () => {
    expect(index).toMatch(/app\.use\("\/api", createEventSubscriptionRoutes\(\{ db, publicDemo: config\.publicDemo\.enabled \}\)\)/);
  });
});

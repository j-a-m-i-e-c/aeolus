// src/automations/automation-engine.cron-origin.test.ts — F3-E2-C3: a scheduled run is a
// host-attested trigger. node-cron is replaced so the test can fire the schedule itself.
import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

const fires: Array<() => void> = [];
vi.mock("node-cron", () => ({
  default: {
    schedule: (_expression: string, onFire: () => void) => { fires.push(onFire); return { stop: () => undefined }; },
    validate: () => true,
  },
}));

const { AutomationEngine } = await import("./automation-engine.js");
const { currentExecutionContext } = await import("./execution-context.js");

describe("a cron trigger", () => {
  it("runs with host provenance on the cron path", async () => {
    const engine = new AutomationEngine(new EventEmitter());
    const origins: unknown[] = [];
    engine.register({ id: "nightly", topic: "", triggerType: "cron", cronExpression: "0 2 * * *", action: () => { origins.push(currentExecutionContext()?.triggerOrigin); } });
    expect(fires).toHaveLength(1);
    fires[0]!();
    await new Promise((r) => setTimeout(r, 10));
    expect(origins).toEqual([{ provenance: "host", path: "cron" }]);
    engine.dispose();
  });
});

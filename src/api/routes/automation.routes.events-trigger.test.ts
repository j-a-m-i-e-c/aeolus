// src/api/routes/automation.routes.events-trigger.test.ts — F3-E2-C3: the `events` trigger is
// accepted, and carries no topic and no cron expression whatever is sent.
import { describe, expect, it } from "vitest";
import { resolveTriggerConfig } from "./automation.routes.js";
import { encodeProjectPackage, decodeProjectPackage } from "../../project-package/package-codec.js";

describe("the events trigger", () => {
  it("resolves to no topic and no cron expression", () => {
    expect(resolveTriggerConfig({ rawTriggerType: "events", triggerTopic: "sensor/#", cronExpression: "* * * * *" }))
      .toEqual({ triggerType: "events", effectiveTriggerTopic: "", effectiveCronExpression: null });
  });

  it("travels in a package", () => {
    const text = encodeProjectPackage({ package: { id: "com.example.consumer", name: "C", version: "1.0.0" }, project: { files: [{ path: "logic/index.ts", content: "" }] }, trigger: { type: "events" } });
    const decoded = decodeProjectPackage(text);
    expect(decoded.ok && decoded.summary.trigger).toEqual({ type: "events" });
  });
});

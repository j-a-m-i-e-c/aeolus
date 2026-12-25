import { describe, expect, it } from "vitest";
import {
  AUTOMATION_TRIGGER_TYPES,
  buildScriptSaveRequest,
  createDefaultAutomationProject,
  describeAutomationTrigger,
  describeSharedStatePatternProblem,
  isAutomationTriggerType,
  parseSaveRefusal,
  requireSaveRefusal,
  triggerCarriesPattern,
  triggerIsConfigured,
} from "./automation-authoring";

describe("script save requests", () => {
  const project = createDefaultAutomationProject();
  const draft = {
    name: "  Start pump  ", topic: "  plant/+  ", triggerType: "mqtt" as const,
    cronExpression: " 0 2 * * * ", project, ownerTabId: "old-draft-tab",
  };
  const url = "/api/automations";
  const json = { "Content-Type": "application/json" };
  const mutation = { ...json, "X-Aeolus-Mutation-Id": "change" };
  const fields = { name: "Start pump", triggerTopic: "plant/+", triggerType: "mqtt" };

  it.each(["selected", "", undefined])("uses the page's current create scope (%s) and mutation ID", tabId => {
    expect(buildScriptSaveRequest("", draft, { surface: "page", ruleId: null, tabId, mutationId: "change" }))
      .toEqual({ url, init: {
        method: "POST", headers: mutation, body: JSON.stringify({ ...fields, ruleType: "script", project, tabId }),
      } });
  });

  it.each(["owning-tab", undefined])("uses the pane's create scope (%s) without a mutation ID", tabId => {
    expect(buildScriptSaveRequest("", draft, { surface: "pane", ruleId: null, tabId }))
      .toEqual({ url, init: {
        method: "POST", headers: json, body: JSON.stringify({ ...fields, project, ruleType: "script", tabId }),
      } });
  });

  it.each(["page", "pane"] as const)("updates from the %s against the open revision without rebinding", surface => {
    const request = buildScriptSaveRequest("https://example.test", draft, {
      surface, ruleId: "r2", revision: 17, mutationId: "change",
    });
    expect(request.url).toBe("https://example.test/api/automations/r2");
    expect(request.init.method).toBe("PUT");
    expect(request.init.headers).toEqual({ ...mutation, "If-Match": '"17"' });
    expect(JSON.parse(request.init.body)).toEqual(surface === "page"
      ? { ...fields, ruleType: "script", project }
      : { ...fields, project });
  });

  it.each([
    ["mqtt", { triggerTopic: "plant/+" }],
    ["shared-state", { triggerTopic: "plant/+" }],
    ["cron", { cronExpression: draft.cronExpression }],
    ["none", {}],
    ["events", {}],
  ] as const)("sends only active trigger fields for %s and omits an absent page revision", (triggerType, active) => {
    const { init } = buildScriptSaveRequest("", { ...draft, triggerType }, {
      surface: "page", ruleId: "r2", revision: null, mutationId: "change",
    });
    expect(init.headers).toEqual(mutation);
    expect(JSON.parse(init.body)).toEqual({ name: "Start pump", triggerType, ...active, ruleType: "script", project });
  });
});

describe("automation authoring contract", () => {
  it("keeps field validation paths separate from compiler filenames on a 400", () => {
    const issue = { message: "File name too long", path: ["project", "files", 0, "path"] };
    const build = { message: "Syntax error", path: "aeolus-project:logic/index.ts", line: 3, column: 2 };
    const validation = requireSaveRefusal(400);
    expect(parseSaveRefusal(validation, { details: [issue, build] }).diagnostics).toEqual([
      { message: issue.message, path: undefined, line: 0, column: 0 }, build,
    ]);
    expect(parseSaveRefusal(validation, { details: [build, null] }).diagnostics).toEqual([]);
    expect(parseSaveRefusal(validation, { details: { message: "unrecognised" } }).diagnostics).toEqual([]);
  });

  it.each([[403, "forbidden"], [409, "conflict"]] as const)(
    "keeps a %i refusal separate from project diagnostics", (status, reason) => {
      const refusal = requireSaveRefusal(status);
      expect(refusal).toBe(reason);
      const data = { error: "Save refused", details: [{ message: "Not a compiler error" }] };
      expect(parseSaveRefusal(refusal, data)).toEqual({ message: data.error, diagnostics: [] });
      expect(parseSaveRefusal(refusal, { error: {} }).message).toBeUndefined();
    },
  );

  it.each([401, 404, 408, 429, 500, 503])("does not infer a refusal from HTTP %i", status => {
    expect(() => requireSaveRefusal(status)).toThrow("Save outcome unknown");
  });

  it("uses one Project scaffold with the public EventContext type", () => {
    const project = createDefaultAutomationProject();
    expect(project.logicEntry).toBe("logic/index.ts");
    expect(project.uiEntry).toBeNull();
    expect(project.files).toHaveLength(1);
    expect(project.files[0]?.content).toContain("run(context: EventContext)");
    expect(project.files[0]?.content).toContain("export default async function run");
  });

  it("treats None as configured and validates MQTT/Schedule explicitly", () => {
    expect(triggerIsConfigured("none", "", "", false)).toBe(true);
    expect(triggerIsConfigured("mqtt", "", "", true)).toBe(false);
    expect(triggerIsConfigured("mqtt", "sensor/a", "", true)).toBe(true);
    expect(triggerIsConfigured("cron", "", "* * * * *", false)).toBe(false);
    expect(triggerIsConfigured("cron", "", "* * * * *", true)).toBe(true);
  });

  it("describes manual, scheduled and MQTT triggers without MQTT-only wording", () => {
    expect(describeAutomationTrigger({ triggerType: "none" })).toBe("Manual only");
    expect(describeAutomationTrigger({ triggerType: "cron", cronExpression: "0 6 * * *" })).toBe("Schedule · 0 6 * * *");
    expect(describeAutomationTrigger({ triggerType: "mqtt", topic: "sensor/#" })).toBe("MQTT · sensor/#");
  });

  describe("shared-state trigger (ADR-0016)", () => {
    it("describes a Shared State trigger as Shared State, never as MQTT", () => {
      // The path never reaches the broker, so calling it MQTT would be a lie the
      // UI tells about where the data came from.
      expect(describeAutomationTrigger({ triggerType: "shared-state", topic: "bunker-summary/#" }))
        .toBe("Shared State · bunker-summary/#");
      expect(describeAutomationTrigger({ triggerType: "shared-state" }))
        .toBe("Shared State · path not configured");
    });

    it("validates the pattern rather than accepting any non-empty string", () => {
      // The old MQTT fallthrough would have accepted all of these.
      expect(triggerIsConfigured("shared-state", "", "", true)).toBe(false);
      expect(triggerIsConfigured("shared-state", "bunker-summary/power", "", true)).toBe(true);
      expect(triggerIsConfigured("shared-state", "bunker-summary/#", "", true)).toBe(true);
      expect(triggerIsConfigured("shared-state", "a/b/c", "", true)).toBe(false);
      expect(triggerIsConfigured("shared-state", "bunker+/power", "", true)).toBe(false);
    });

    it("explains what is wrong with a pattern", () => {
      expect(describeSharedStatePatternProblem("bunker-summary/power")).toBeNull();
      expect(describeSharedStatePatternProblem("bunker-summary/+")).toBeNull();
      expect(describeSharedStatePatternProblem("+/power")).toBeNull();
      expect(describeSharedStatePatternProblem("#")).toBeNull();
      expect(describeSharedStatePatternProblem("")).toMatch(/bunker-summary\/power/);
      expect(describeSharedStatePatternProblem("a/b/c")).toMatch(/two parts/);
      expect(describeSharedStatePatternProblem("bunker-summary/")).toMatch(/empty part/);
      expect(describeSharedStatePatternProblem("#/power")).toMatch(/last part/);
      expect(describeSharedStatePatternProblem("po#wer")).toMatch(/whole part/);
    });

    it("knows which trigger types carry a pattern", () => {
      // Both mqtt and shared-state store their pattern in the same field, so both
      // must be sent on save; forgetting shared-state here would silently create a
      // rule that can never fire.
      expect(triggerCarriesPattern("mqtt")).toBe(true);
      expect(triggerCarriesPattern("shared-state")).toBe(true);
      expect(triggerCarriesPattern("cron")).toBe(false);
      expect(triggerCarriesPattern("none")).toBe(false);
    });

    it("narrows an untrusted trigger type, rejecting anything unrecognised", () => {
      for (const type of AUTOMATION_TRIGGER_TYPES) {
        expect(isAutomationTriggerType(type), type).toBe(true);
      }
      expect(isAutomationTriggerType("shared-state")).toBe(true);
      expect(isAutomationTriggerType("projection")).toBe(false);
      expect(isAutomationTriggerType(undefined)).toBe(false);
      expect(isAutomationTriggerType(null)).toBe(false);
    });

    it("lists exactly the trigger types the backend accepts", () => {
      expect([...AUTOMATION_TRIGGER_TYPES].sort()).toEqual(["cron", "events", "mqtt", "none", "shared-state"]);
    });
  });
});

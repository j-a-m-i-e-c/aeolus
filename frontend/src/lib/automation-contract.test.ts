import { expect, it } from "vitest";
import { parseAutomationList, type AutomationRule } from "./automation-contract";

const script = {
  id: "water", name: "Water", topic: "", source: "ui", ruleType: "script", revision: 2,
  enabled: true, authoredUnrestricted: false, hasCondition: false, triggerType: "events",
  activeGeneration: 1, runtime: { state: "running", generation: 1, since: 10 },
  package: { installed: true },
} satisfies AutomationRule;

it("keeps form, script and packaged projects in server order with their runtime state", () => {
  const rows = [
    script,
    { ...script, id: "legacy", ruleType: "form", actionType: "log", package: null,
      runtime: { state: "stopped", generation: null, since: 3 }, activeGeneration: null },
    { ...script, id: "paused", runtime: { state: "paused", reason: "restoring", running: 1, generation: 1, since: 2 } },
  ] satisfies AutomationRule[];
  expect(parseAutomationList(rows)).toEqual(rows);
});

it.each([{ actions: ["publish"] }, { trigger: "x", conditions: [], actions: [null] }])(
  "keeps other projects and custom UI when an older script has incomplete diagram metadata (%#)",
  structured => {
    const legacy = { ...script, id: "legacy", hasUi: true, structured };
    expect(parseAutomationList([script, legacy])).toEqual([script, { ...legacy, structured: null }]);
    expect(legacy.structured).toBe(structured);
  },
);

it.each([
  { id: "water" }, { id: " " }, { revision: 0 }, { revision: 1.5 }, { source: "other" },
  { authoredUnrestricted: undefined }, { triggerType: "other" }, { package: { installed: 1 } },
  { runtime: { ...script.runtime, state: "paused", reason: "restoring" } },
])("rejects a duplicate or unusable row alongside a valid project (%#)", changes => {
  expect(() => parseAutomationList([script, { ...script, id: "second", ...changes }])).toThrow("Invalid automation list");
});

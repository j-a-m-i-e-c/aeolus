import { describe, expect, it } from "vitest";
import { tabModules } from "../../demo/seed/tabs/index.mjs";
import { readSeedProjectSource } from "../__test-helpers__/seed-project-source.js";

// Existing small labels in project files. Keep these visible until the diagrams
// can be re-laid out. Remove entries as labels reach 11 (inline) or 10 (SVG).
const smallLabels: Record<string, { inline?: number[]; svg?: number[] }> = {
  "farm-water": { svg: [8, 7.5, 9, 9] },
  "farm-livestock": { svg: [9, 9] },
  "wildlife-detection": { svg: [9, 9] },
  "vessel-rov": { svg: [9, 9, 9, 9, 9, 9] },
  "escape-game-master": { inline: [10], svg: [9, 9] },
  "bunker-overview": { svg: [8, 8, 8, 9] },
  "bunker-perimeter": { svg: [9, 9] },
  "bunker-power": { inline: [10, 9] },
};

describe("showcase custom UI typography", () => {
  it("checks authored projects for new small font sizes", () => {
    const checked = new Set<string>();
    for (const tab of tabModules) {
      for (const automation of tab.automations ?? []) {
        const inline = "uiSource" in automation && typeof automation.uiSource === "string"
          ? automation.uiSource : undefined;
        const ui = inline ?? readSeedProjectSource(automation.projectDir).uiSource;
        if (!ui) continue;

        const inlineSizes = [...ui.matchAll(/fontSize\s*:\s*(\d+(?:\.\d+)?)/g)].map(m => Number(m[1]));
        const svgSizes = [...ui.matchAll(/fontSize\s*=\s*(?:\{|["'])(\d+(?:\.\d+)?)/g)].map(m => Number(m[1]));
        const label = `${tab.tab.name}/${automation.key}`;
        const known = inline ? undefined : smallLabels[automation.key];
        expect(inlineSizes.filter(n => n < 11), `${label} inline font`).toEqual(known?.inline ?? []);
        expect(svgSizes.filter(n => n < 10), `${label} SVG font`).toEqual(known?.svg ?? []);
        if (inlineSizes.length + svgSizes.length > 0) checked.add(automation.key);
      }
    }
    // The manifest migration once made the loop skip every project.
    expect([...checked]).toEqual(expect.arrayContaining(Object.keys(smallLabels)));
    expect(checked.size).toBeGreaterThan(0);
  });
});

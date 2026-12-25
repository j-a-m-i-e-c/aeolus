import { describe, expect, it, vi } from "vitest";
import * as projects from "../../automations/automation-project.js";
import { compileProjectForSave, resolveUiSource } from "./automation-compilation.js";

describe("Automation Project saves", () => {
  const logic = { path: "logic/index.ts", content: "export default function run() {}" };

  it("returns the authored files alongside the compiled projection", async () => {
    const ui = { path: "ui/index.tsx", content: "export default () => <span>Ready</span>" };
    const result = await compileProjectForSave({ files: [logic, ui] });
    expect(result.files).toEqual([logic, ui]);
    expect(result.logicSource).toBe(logic.content);
    expect(result.compiledJs).toBeTruthy();
    expect(result.uiSource).toBe(ui.content);
    expect(result.compiledUi).toContain("Ready");
  });

  it("preserves the file and location of a project syntax error for the editor", async () => {
    const ui = { path: "ui/index.tsx", content: "// view\nexport default () => <div>" };
    await expect(compileProjectForSave({ files: [logic, ui] })).rejects.toMatchObject({
      statusCode: 400, message: "Automation Project compilation failed",
      details: [expect.objectContaining({ path: `aeolus-project:${ui.path}`, line: 2, column: 26, message: expect.any(String) })],
    });
  });

  it("does not turn an unexpected compiler failure into a client error", async () => {
    const failure = new Error("compiler unavailable");
    const compile = vi.spyOn(projects, "compileAutomationProject").mockRejectedValueOnce(failure);
    try {
      await expect(compileProjectForSave({ files: [logic] })).rejects.toBe(failure);
    } finally {
      compile.mockRestore();
    }
  });
});

describe("legacy form UI", () => {
  const stored = { ui_source: "previous source", compiled_ui: "previous bundle" };
  const empty = { uiSourceValue: null, compiledUiValue: null };

  it.each([undefined, " \n "])("preserves both fields for %j on edit and leaves both empty on create", input => {
    expect(resolveUiSource(input, stored)).toEqual({ uiSourceValue: stored.ui_source, compiledUiValue: stored.compiled_ui });
    expect(resolveUiSource(input)).toEqual(empty);
  });

  it.each(["", null])("clears both fields for an explicit %j", input => {
    expect(resolveUiSource(input, stored)).toEqual(empty);
  });

  it("replaces both fields without trimming the authored source", () => {
    const source = "  export default () => <div>Replacement</div>\n";
    expect(resolveUiSource(source, stored)).toEqual({ uiSourceValue: source, compiledUiValue: expect.stringContaining("Replacement") });
  });

  it("reports malformed TSX instead of falling back to the previous bundle", () => {
    expect(() => resolveUiSource("export default () => <div>", stored)).toThrow(expect.objectContaining({
      statusCode: 400, message: "TSX compilation failed",
      details: [expect.objectContaining({ line: 1, column: expect.any(Number), message: expect.any(String) })],
    }));
  });
});

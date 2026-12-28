import { createRequire } from "node:module";
import type { Uri } from "monaco-editor";
import { createElement, useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startProjectWorker } from "../lib/project-worker";
import { automationProjectModelUri } from "../lib/automation-project-model";

const editorHarness = vi.hoisted(() => ({
  props: null as null | Record<string, unknown>,
}));

vi.mock("@monaco-editor/react", () => ({
  default: (props: Record<string, unknown>) => {
    editorHarness.props = props;
    return createElement("pre", { "data-testid": "monaco-editor" }, `${String(props.path ?? "")}\n${String(props.defaultValue ?? "")}`);
  },
}));
vi.mock("../lib/auth-fetch", () => ({ authFetch: async () => new Response(null, { status: 404 }) }));
vi.mock("../lib/monaco-setup", () => ({}));
vi.mock("./endpoints/EndpointsPanel", () => ({
  EndpointsPanel: (props: { automationId: string; savedRevision: number | null; unsavedChanges: boolean }) =>
    createElement("div", { "data-testid": "endpoints-panel" }, `${props.automationId}:${props.savedRevision}:${props.unsavedChanges}`),
}));
import { AutomationProjectEditor, type AutomationProjectSource } from "./AutomationProjectEditor";

// Use Monaco's URI normalization without loading the editor or its workers.
const { URI } = createRequire(import.meta.url)("monaco-editor/base/common/uri.js") as { URI: typeof Uri };

const PROJECT: AutomationProjectSource = {
  logicEntry: "logic/index.ts",
  uiEntry: "ui/index.tsx",
  files: [
    { path: "logic/index.ts", content: "export default async function run() { return 'logic'; }" },
    { path: "ui/index.tsx", content: "export default function View() { return <div>ui</div>; }" },
    { path: "logic/policy.ts", content: "export const policy = true;" },
  ],
};

function editorModel(projectKey: string, path: string, content: string) {
  return {
    uri: URI.parse(automationProjectModelUri(projectKey, path)).toString(),
    getValue: () => content,
    setValue: vi.fn((next: string) => { content = next; }),
    dispose: vi.fn(),
  };
}

function mountEditor(run = vi.fn(), models: ReturnType<typeof editorModel>[] = [], props = editorHarness.props!) {
  const addCommand = vi.fn();
  const onMount = props.onMount as (ed: unknown, monaco: unknown) => void;
  act(() => onMount({ addCommand, getAction: () => ({ run }) }, {
    KeyMod: { CtrlCmd: 1 }, KeyCode: { KeyS: 2 },
    Uri: URI,
    editor: {
      getModels: () => models,
      getModel: (uri: Uri) => models.find(model => model.uri === uri.toString()),
      createModel: vi.fn(), defineTheme: vi.fn(), setTheme: vi.fn(),
    },
    typescript: {
      ScriptTarget: {}, ModuleKind: {}, ModuleResolutionKind: {}, JsxEmit: {},
      typescriptDefaults: { setCompilerOptions: vi.fn(), setDiagnosticsOptions: vi.fn(), addExtraLib: () => ({ dispose: vi.fn() }) },
    },
  }));
  return addCommand;
}

describe("project language checks", () => {
  const worker = () => new EventTarget() as Worker;
  const start = (language: "typescript" | "javascript" = "typescript") => startProjectWorker(language, worker);

  it.each(["aeolus-project:logic/policy.ts", "/logic/policy.ts", "logic/policy.ts"])(
    "shows a server error for %s only on its own file and tree entry", path => {
      render(createElement(AutomationProjectEditor, {
        project: PROJECT, onChange: vi.fn(),
        errors: [{ path, line: 1, column: 24, message: "Project import not found" }],
      }));
      expect(screen.queryByText(/Project import not found/)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Files" }));
      const file = screen.getByTitle("logic/policy.ts");
      expect(file).toHaveTextContent("1");
      fireEvent.click(file);
      expect(screen.getByText("1:24 Project import not found")).toBeVisible();
    },
  );

  it("offers a direct link when a failed build points to another file", () => {
    render(createElement(AutomationProjectEditor, {
      project: PROJECT, onChange: vi.fn(),
      errors: [{ path: "aeolus-project:logic/policy.ts", line: 2, column: 6, message: "Missing import" }],
    }));
    fireEvent.click(screen.getByRole("button", { name: "Show build errors in logic/policy.ts" }));
    expect(screen.getByText("2:6 Missing import")).toBeVisible();
  });

  it("shows generated entry errors across files without attributing a line to the current file", () => {
    render(createElement(AutomationProjectEditor, {
      project: PROJECT, onChange: vi.fn(),
      errors: [{ path: "aeolus-project:__aeolus_entry__", line: 1, column: 7, message: "No matching export" }],
    }));
    expect(screen.getByText("No matching export")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "UI" }));
    expect(screen.getByText("No matching export")).toBeVisible();
  });

  it("reports unreadable replies after a working first response", () => {
    const active = start();
    render(createElement(AutomationProjectEditor, { project: PROJECT, onChange: vi.fn() }));
    act(() => { active.dispatchEvent(new Event("message")); });
    expect(screen.queryByRole("alert")).toBeNull();
    act(() => { active.dispatchEvent(new Event("messageerror")); });
    expect(screen.getByRole("alert")).toHaveTextContent("Local TypeScript checks are unavailable");
    act(() => { start().dispatchEvent(new Event("message")); });
  });

  it("reports a constructor failure even before mount, then clears it on a working replacement", () => {
    const error = new Error("worker implementation detail");
    expect(() => startProjectWorker("typescript", () => { throw error; })).toThrow(error);
    render(createElement(AutomationProjectEditor, { project: PROJECT, onChange: vi.fn() }));
    expect(screen.getByRole("alert")).toHaveTextContent("Local TypeScript checks are unavailable");
    expect(screen.queryByText(/implementation detail/)).toBeNull();
    const next = start();
    expect(screen.getByRole("alert")).toBeVisible();
    act(() => { next.dispatchEvent(new Event("message")); });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("ignores replaced workers and other languages while preserving edits and save", () => {
    const old = start();
    const current = start();
    const js = start("javascript");
    const onSave = vi.fn();
    const onChange = vi.fn();
    render(createElement(AutomationProjectEditor, { project: PROJECT, onChange, onSave }));
    const shortcut = mountEditor().mock.calls[0][1];
    act(() => {
      old.dispatchEvent(new Event("error"));
      js.dispatchEvent(new Event("error"));
    });
    expect(screen.queryByRole("alert")).toBeNull();
    act(() => {
      current.dispatchEvent(new Event("error"));
      old.dispatchEvent(new Event("message"));
      current.dispatchEvent(new Event("message"));
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Local TypeScript checks are unavailable");
    const edit = editorHarness.props!.onChange as (value: string) => void;
    act(() => edit("export default function run() {}"));
    expect(onChange).toHaveBeenCalledOnce();
    expect(onSave).not.toHaveBeenCalled();
    shortcut();
    expect(onSave).toHaveBeenCalledOnce();
    act(() => {
      start("javascript").dispatchEvent(new Event("message"));
      start().dispatchEvent(new Event("message"));
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("AutomationProjectEditor Monaco model identity", () => {
  it("opens the latest restored draft when Monaco finishes loading after the restore", () => {
    const onChange = vi.fn();
    const draw = (project: AutomationProjectSource) => createElement(AutomationProjectEditor, {
      project, projectKey: "farm", onChange,
    });
    const { rerender } = render(draw({ ...PROJECT, files: [PROJECT.files[0]], uiEntry: null }));
    // @monaco-editor/react retains its first onMount callback while the loader runs.
    const loading = editorHarness.props!;
    const logic = editorModel("farm", PROJECT.logicEntry, PROJECT.files[0].content);
    const restored = { path: PROJECT.logicEntry, content: "export default function run() { return 75; }" };
    rerender(draw({ ...PROJECT, files: [restored, PROJECT.files[1]] }));
    fireEvent.click(screen.getByRole("button", { name: "UI" }));
    const ui = editorModel("farm", PROJECT.files[1].path, PROJECT.files[1].content);
    mountEditor(undefined, [logic, ui], loading);

    expect(logic.getValue()).toBe(restored.content);
    expect(ui.dispose).not.toHaveBeenCalled();
    expect(editorHarness.props?.path).toBe(ui.uri);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("keeps distinct models for spaces, literal percent escapes and filename punctuation", () => {
    const paths = ["logic/new file.ts", "logic/new%20file.ts", "logic/it's #1?.ts"];
    const files = paths.map((path, index) => ({ path, content: `export const id = ${index};` }));
    const models = files.map(file => editorModel("farm", file.path, file.content));
    render(createElement(AutomationProjectEditor, {
      project: { logicEntry: paths[0], uiEntry: null, files }, projectKey: "farm", onChange: vi.fn(),
    }));
    mountEditor(undefined, models);
    expect(models.map(model => URI.parse(model.uri).path)).toEqual(paths.map(path => `/aeolus-project/farm/${path}`));
    for (const model of models) {
      expect(model.dispose).not.toHaveBeenCalled();
      expect(model.setValue).not.toHaveBeenCalled();
    }
  });

  it("restores changed source and retires the removed file only in the current project", () => {
    const [logic, ui, helper] = PROJECT.files.map(file => editorModel("farm", file.path, file.content));
    const other = editorModel("farm-east", "logic/policy.ts", "unsaved work");
    const sibling = editorModel("farm/east", "logic/policy.ts", "another draft");
    const onChange = vi.fn();
    const draw = (project: AutomationProjectSource) => createElement(AutomationProjectEditor, {
      project, projectKey: "farm", onChange,
    });
    const { rerender } = render(draw(PROJECT));
    mountEditor(undefined, [logic, ui, helper, other, sibling]);
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    fireEvent.click(screen.getByTitle("logic/policy.ts"));
    expect(screen.getByTitle("logic/policy.ts")).toHaveAttribute("aria-current", "true");

    // Put UI first to ensure that losing the selected helper returns to the logic entry.
    const restored = "export default function run() { return 'restored'; }";
    rerender(draw({ ...PROJECT, files: [PROJECT.files[1], { path: PROJECT.logicEntry, content: restored }] }));
    expect(screen.getByTitle(PROJECT.logicEntry)).toHaveAttribute("aria-current", "true");
    expect(logic.setValue).toHaveBeenCalledExactlyOnceWith(restored);
    expect(ui.setValue).not.toHaveBeenCalled();
    expect(helper.dispose).toHaveBeenCalledOnce();
    expect(logic.dispose).not.toHaveBeenCalled();
    expect(ui.dispose).not.toHaveBeenCalled();
    expect(other.dispose).not.toHaveBeenCalled();
    expect(other.getValue()).toBe("unsaved work");
    expect(sibling.dispose).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("reports format rejection for the file being formatted and allows retry", async () => {
    render(createElement(AutomationProjectEditor, { project: PROJECT, onChange: vi.fn() }));
    const run = vi.fn().mockRejectedValueOnce(new Error("worker unavailable")).mockResolvedValue(undefined);
    mountEditor(run);
    const format = screen.getByTitle("Format current file");
    // Keep the clicks in one batch and flush the mock rejection before checking the UI.
    await act(async () => { format.click(); format.click(); });
    expect(run).toHaveBeenCalledOnce();
    expect(screen.getByRole("alert")).toHaveTextContent(/format/i);
    expect(format).toBeEnabled();
    await act(async () => { fireEvent.click(format); });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("does not show a previous file's formatting failure on the current file", async () => {
    render(createElement(AutomationProjectEditor, { project: PROJECT, onChange: vi.fn() }));
    let reject!: (error: Error) => void;
    mountEditor(vi.fn(() => new Promise<void>((_, fail) => { reject = fail; })));
    fireEvent.click(screen.getByTitle("Format current file"));
    expect(screen.getByTitle("Format current file")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "UI" }));
    await act(async () => { reject(new Error("formatter cancelled")); });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTitle("Format current file")).toBeEnabled();
  });

  it("routes the mounted save shortcut to the latest draft and honours a disabled save", () => {
    const first = vi.fn();
    const second = vi.fn();
    const draw = (onSave?: () => void) => createElement(AutomationProjectEditor, {
      project: PROJECT, onChange: vi.fn(), onSave,
    });
    const { rerender } = render(draw(first));
    const addCommand = mountEditor();
    const shortcut = addCommand.mock.calls[0][1];
    rerender(draw(second));
    shortcut();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
    rerender(draw());
    shortcut();
    expect(second).toHaveBeenCalledOnce();
  });

  it("namespaces identical file paths by automation identity", () => {
    const water = automationProjectModelUri("farm-water", "logic/index.ts");
    const energy = automationProjectModelUri("farm-energy", "logic/index.ts");

    expect(water).not.toBe(energy);
    expect(water).toContain("farm-water");
    expect(energy).toContain("farm-energy");
  });

  it("keeps files inside the same project namespace", () => {
    expect(automationProjectModelUri("space", "logic/index.ts")).toBe(
      "file:///aeolus-project/space/logic/index.ts",
    );
    expect(automationProjectModelUri("space", "ui/index.tsx")).toBe(
      "file:///aeolus-project/space/ui/index.tsx",
    );
  });
});

describe("AutomationProjectEditor local editing model switching", () => {
  it("keeps Monaco changes wired while shared source persistence is read-only", () => {
    const onChange = vi.fn();
    render(
      createElement(AutomationProjectEditor, {
        project: PROJECT,
        projectKey: "farm-water",
        readOnly: true,
        onChange,
      }),
    );

    expect(editorHarness.props?.onChange).toEqual(expect.any(Function));
    expect(editorHarness.props?.value).toBeUndefined();
    expect((editorHarness.props?.options as { readOnly?: boolean })?.readOnly).toBe(false);
    expect(screen.getByTestId("monaco-editor")).toHaveTextContent("logic/index.ts");
    expect(screen.getByTestId("monaco-editor")).toHaveTextContent("return 'logic'");

    fireEvent.click(screen.getByRole("button", { name: "UI" }));
    expect(editorHarness.props?.onChange).toEqual(expect.any(Function));
    expect(screen.getByTestId("monaco-editor")).toHaveTextContent("ui/index.tsx");
    expect(screen.getByTestId("monaco-editor")).toHaveTextContent("<div>ui</div>");

    fireEvent.click(screen.getByRole("button", { name: "Logic" }));
    expect(editorHarness.props?.onChange).toEqual(expect.any(Function));
    expect(editorHarness.props?.value).toBeUndefined();
    expect(screen.getByTestId("monaco-editor")).toHaveTextContent("logic/index.ts");
    expect(screen.getByTestId("monaco-editor")).toHaveTextContent("return 'logic'");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("keeps Monaco changes wired for editable projects", () => {
    render(
      createElement(AutomationProjectEditor, {
        project: PROJECT,
        projectKey: "farm-water",
        readOnly: false,
        onChange: vi.fn(),
      }),
    );

    expect(editorHarness.props?.value).toBeUndefined();
    expect(editorHarness.props?.onChange).toEqual(expect.any(Function));
  });
});

describe("AutomationProjectEditor Endpoints view", () => {
  it("is absent unless the host offers it", () => {
    render(createElement(AutomationProjectEditor, { project: PROJECT, projectKey: "farm-water", onChange: vi.fn() }));
    expect(screen.queryByRole("button", { name: /Endpoints/ })).not.toBeInTheDocument();
    // The API reference stays where it was.
    fireEvent.click(screen.getByRole("button", { name: "API" }));
    expect(screen.getByText("Logic API")).toBeInTheDocument();
  });

  it("replaces the code area without unmounting Monaco, and Logic returns to it", () => {
    render(createElement(AutomationProjectEditor, {
      project: PROJECT,
      projectKey: "farm-water",
      onChange: vi.fn(),
      endpoints: { automationId: "farm-water", savedRevision: 7, unsavedChanges: true },
    }));
    const tab = screen.getByRole("button", { name: /Endpoints/ });
    expect(tab).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(tab);
    expect(tab).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("endpoints-panel")).toHaveTextContent("farm-water:7:true");
    // Still mounted, only hidden, so the editor's models and undo history survive.
    expect(screen.getByTestId("monaco-editor").closest("section")).toHaveClass("hidden");

    // A tool closes the Endpoints view and opens on the code.
    fireEvent.click(screen.getByRole("button", { name: "API" }));
    expect(screen.queryByTestId("endpoints-panel")).not.toBeInTheDocument();
    expect(screen.getByText("Logic API")).toBeInTheDocument();

    fireEvent.click(tab);
    fireEvent.click(screen.getByRole("button", { name: "Logic" }));
    expect(screen.queryByTestId("endpoints-panel")).not.toBeInTheDocument();
    expect(screen.getByTestId("monaco-editor").closest("section")).not.toHaveClass("hidden");
  });
});


describe("project file operations", () => {
  afterEach(() => vi.restoreAllMocks());

  function Workspace({ initial = PROJECT, readOnly = false }: { initial?: AutomationProjectSource; readOnly?: boolean }) {
    const [project, setProject] = useState(initial);
    return createElement(AutomationProjectEditor, { project, projectKey: "files", readOnly, onChange: setProject });
  }
  function click(name: string) {
    fireEvent.click(screen.getByRole("button", { name }));
  }
  function edit(content: string) {
    const change = editorHarness.props!.onChange as (value: string) => void;
    act(() => change(content));
  }

  const withoutUi = { ...PROJECT, uiEntry: null, files: PROJECT.files.filter(file => file.path !== PROJECT.uiEntry) };

  it("keeps helper edits when creating a UI and never replaces the edited UI with its template", () => {
    render(createElement(Workspace, { initial: withoutUi }));
    click("Files");
    click("logic/policy.ts");
    edit("export const policy = false;");
    click("UI");
    expect(screen.getByRole("button", { name: "UI" })).toHaveAttribute("aria-pressed", "true");
    expect(editorHarness.props?.defaultValue).toContain("export default function");
    edit("export default function View() { return null; }");
    click("Logic");
    expect(editorHarness.props?.defaultValue).toBe(PROJECT.files[0].content);
    click("UI");
    expect(editorHarness.props?.defaultValue).toBe("export default function View() { return null; }");
    click("Files");
    click("logic/policy.ts");
    expect(editorHarness.props?.defaultValue).toBe("export const policy = false;");
  });

  it("lets visitors try local helper edits without creating or deleting project files", () => {
    render(createElement(Workspace, { initial: withoutUi, readOnly: true }));
    expect(screen.getByRole("button", { name: "UI" })).toBeDisabled();
    click("Files");
    click("logic/policy.ts");
    expect(screen.queryByRole("button", { name: "New" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    edit("export const local = true;");
    click("logic/index.ts");
    expect(editorHarness.props?.defaultValue).toBe(PROJECT.files[0].content);
    click("logic/policy.ts");
    expect(editorHarness.props?.defaultValue).toBe("export const local = true;");
  });

  it("keeps an existing helper intact and returns to logic after confirmed deletion", () => {
    vi.spyOn(window, "prompt").mockReturnValue(" logic/policy.ts ");
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    render(createElement(Workspace));
    click("Files");
    click("New");
    expect(screen.getByTestId("monaco-editor")).toHaveTextContent("export const policy = true;");
    click("Delete");
    expect(screen.getByTitle("logic/policy.ts")).toBeInTheDocument();
    click("Delete");
    expect(confirm).toHaveBeenLastCalledWith("Delete logic/policy.ts?");
    expect(screen.queryByTitle("logic/policy.ts")).toBeNull();
    expect(screen.getByTestId("monaco-editor")).toHaveTextContent("logic/index.ts");
    expect(screen.queryByTitle("Delete current file")).toBeNull();
    click("ui/index.tsx");
    expect(screen.queryByTitle("Delete current file")).toBeNull();
  });

  it("ignores cancellation, rejects invalid paths and adds a valid helper once", () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => undefined);
    vi.spyOn(window, "prompt").mockReturnValueOnce(null).mockReturnValueOnce("../outside.ts")
      .mockReturnValueOnce("helpers.txt").mockReturnValue(" shared/read.ts ");
    render(createElement(Workspace));
    click("Files");
    click("New");
    expect(alert).not.toHaveBeenCalled();
    click("New");
    click("New");
    expect(alert).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("monaco-editor")).toHaveTextContent("logic/index.ts");
    click("New");
    click("New");
    expect(screen.getByTitle("shared/read.ts")).toBeInTheDocument();
    expect(screen.getByTestId("monaco-editor")).toHaveTextContent("shared/read.ts");
  });

  it("uses existing UI source when assigning an entry and preserves other files", () => {
    const onChange = vi.fn();
    render(createElement(AutomationProjectEditor, {
      project: { ...PROJECT, uiEntry: null }, projectKey: "files", onChange,
    }));
    click("UI");
    expect(onChange).toHaveBeenCalledExactlyOnceWith(PROJECT);
  });
});

describe("project keyboard navigation", () => {
  it("reports the active entry and moves focus into and back out of the file list", () => {
    render(createElement(AutomationProjectEditor, { project: PROJECT, projectKey: "files", onChange: vi.fn() }));
    const button = (name: string) => screen.getByRole("button", { name });
    const logic = button("Logic");
    const ui = button("UI");
    const files = button("Files");
    expect(logic).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(ui);
    expect(ui).toHaveAttribute("aria-pressed", "true");
    expect(logic).toHaveAttribute("aria-pressed", "false");
    expect(editorHarness.props?.options).toMatchObject({ ariaLabel: "Project file ui/index.tsx" });
    expect(files).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(files);
    const panel = screen.getByRole("complementary", { name: "Project files" });
    expect(files).toHaveAttribute("aria-controls", panel.id);
    expect(files).toHaveAttribute("aria-expanded", "true");
    expect(button("ui/index.tsx")).toHaveFocus();
    fireEvent.click(button("logic/policy.ts"));
    expect(button("logic/policy.ts")).toHaveAttribute("aria-current", "true");
    expect(button("ui/index.tsx")).not.toHaveAttribute("aria-current");
    fireEvent.keyDown(button("logic/policy.ts"), { key: "Escape" });
    expect(files).toHaveFocus();
    expect(files).toHaveAttribute("aria-expanded", "false");
    expect(panel).not.toBeInTheDocument();
    fireEvent.click(files);
    expect(button("logic/policy.ts")).toHaveFocus();
    fireEvent.click(screen.getByTitle("Close project files"));
    expect(files).toHaveFocus();
  });
});

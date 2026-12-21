import { createElement, useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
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
vi.mock("../lib/monaco-setup", () => ({}));
vi.mock("./endpoints/EndpointsPanel", () => ({
  EndpointsPanel: (props: { automationId: string; savedRevision: number | null; unsavedChanges: boolean }) =>
    createElement("div", { "data-testid": "endpoints-panel" }, `${props.automationId}:${props.savedRevision}:${props.unsavedChanges}`),
}));
const eventsHarness = vi.hoisted(() => ({
  props: null as null | { source: string | null; readOnly: boolean; onCreate: () => void; onShow: (line: number, column: number) => void },
}));
vi.mock("./events/EventsPanel", () => ({
  EventsPanel: (props: NonNullable<typeof eventsHarness.props>) => {
    eventsHarness.props = props;
    return createElement("div", { "data-testid": "events-panel" }, props.source === null ? "no contracts" : props.source);
  },
}));

import { AutomationProjectEditor, type AutomationProjectSource } from "./AutomationProjectEditor";
import { CONTRACTS_TEMPLATE, EVENT_CONTRACTS_PATH } from "../lib/event-contracts-api";

const PROJECT: AutomationProjectSource = {
  logicEntry: "logic/index.ts",
  uiEntry: "ui/index.tsx",
  files: [
    { path: "logic/index.ts", content: "export default async function run() { return 'logic'; }" },
    { path: "ui/index.tsx", content: "export default function View() { return <div>ui</div>; }" },
    { path: "logic/policy.ts", content: "export const policy = true;" },
  ],
};

describe("AutomationProjectEditor Monaco model identity", () => {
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

describe("AutomationProjectEditor Events view", () => {
  const CONTRACTS = `{\n  "formatVersion": 1,\n  "publishes": []\n}\n`;
  const WITH_CONTRACTS: AutomationProjectSource = { ...PROJECT, files: [...PROJECT.files, { path: EVENT_CONTRACTS_PATH, content: CONTRACTS }] };

  /** A host that keeps the project in state, as the real pages do. */
  function Host({ initial, readOnly = false, onChange }: { initial: AutomationProjectSource; readOnly?: boolean; onChange?: (p: AutomationProjectSource) => void }) {
    const [project, setProject] = useState(initial);
    return createElement(AutomationProjectEditor, {
      project,
      projectKey: "farm-water",
      readOnly,
      onChange: (next: AutomationProjectSource) => { onChange?.(next); setProject(next); },
    });
  }

  it("is offered to every author, and replaces the code area without unmounting Monaco", () => {
    render(createElement(AutomationProjectEditor, { project: WITH_CONTRACTS, projectKey: "farm-water", onChange: vi.fn() }));
    const tab = screen.getByRole("button", { name: /Events/ });
    expect(tab).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(tab);
    expect(tab).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("events-panel")).toHaveTextContent('"formatVersion": 1');
    expect(eventsHarness.props?.readOnly).toBe(false);
    expect(screen.getByTestId("monaco-editor").closest("section")).toHaveClass("hidden");
    // Tools belong to the code view; opening one leaves the Events view.
    fireEvent.click(screen.getByRole("button", { name: "API" }));
    expect(screen.queryByTestId("events-panel")).not.toBeInTheDocument();
    expect(screen.getByText("Logic API")).toBeInTheDocument();
    fireEvent.click(tab);
    expect(screen.queryByText("Logic API")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Logic" }));
    expect(screen.queryByTestId("events-panel")).not.toBeInTheDocument();
    expect(screen.getByTestId("monaco-editor").closest("section")).not.toHaveClass("hidden");
  });

  it("passes no source when the project has no contracts file", () => {
    render(createElement(AutomationProjectEditor, { project: PROJECT, projectKey: "farm-water", readOnly: true, onChange: vi.fn() }));
    fireEvent.click(screen.getByRole("button", { name: /Events/ }));
    expect(screen.getByTestId("events-panel")).toHaveTextContent("no contracts");
    expect(eventsHarness.props?.source).toBeNull();
    expect(eventsHarness.props?.readOnly).toBe(true);
  });

  it("creates the file from the template and opens it", () => {
    const onChange = vi.fn();
    render(createElement(Host, { initial: PROJECT, onChange }));
    fireEvent.click(screen.getByRole("button", { name: /Events/ }));
    act(() => eventsHarness.props?.onCreate());
    expect(onChange).toHaveBeenCalledTimes(1);
    const next = onChange.mock.calls[0][0] as AutomationProjectSource;
    expect(next.files.find((f) => f.path === EVENT_CONTRACTS_PATH)?.content).toBe(CONTRACTS_TEMPLATE);
    expect(next.files).toHaveLength(PROJECT.files.length + 1);
    // Creating opens the new file in the code view, where the author writes it.
    expect(screen.queryByTestId("events-panel")).not.toBeInTheDocument();
    expect(editorHarness.props?.path).toBe(automationProjectModelUri("farm-water", EVENT_CONTRACTS_PATH));
    expect(editorHarness.props?.language).toBe("json");
  });

  it("never adds the file to a read-only project, or twice", () => {
    const onChange = vi.fn();
    const { unmount } = render(createElement(Host, { initial: PROJECT, readOnly: true, onChange }));
    fireEvent.click(screen.getByRole("button", { name: /Events/ }));
    act(() => eventsHarness.props?.onCreate());
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByTestId("events-panel")).toBeInTheDocument();
    unmount();

    render(createElement(Host, { initial: WITH_CONTRACTS, onChange }));
    fireEvent.click(screen.getByRole("button", { name: /Events/ }));
    act(() => eventsHarness.props?.onCreate());
    expect(onChange).not.toHaveBeenCalled();
    expect(editorHarness.props?.path).toBe(automationProjectModelUri("farm-water", EVENT_CONTRACTS_PATH));
  });

  it("shows a reported position in the contracts file", () => {
    render(createElement(Host, { initial: WITH_CONTRACTS }));
    fireEvent.click(screen.getByRole("button", { name: /Events/ }));
    act(() => eventsHarness.props?.onShow(3, 2));
    expect(screen.queryByTestId("events-panel")).not.toBeInTheDocument();
    expect(screen.getByTestId("monaco-editor").closest("section")).not.toHaveClass("hidden");
    expect(screen.getByTestId("monaco-editor")).toHaveTextContent(EVENT_CONTRACTS_PATH);
  });
});

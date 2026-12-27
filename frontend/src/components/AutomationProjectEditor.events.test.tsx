// The editor's Events view end to end in jsdom: the real panel, the real live check and the
// real API client, with only the transport (authFetch) and Monaco replaced.
import { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { automationProjectModelUri } from "../lib/automation-project-model";
import type { InspectResult } from "../lib/event-contracts-api";

const editorHarness = vi.hoisted(() => ({
  props: null as null | {
    path?: string;
    onChange?: (value: string | undefined) => void;
    onMount?: (editor: unknown, monaco: unknown) => void;
  },
}));
const transport = vi.hoisted(() => ({
  sources: [] as string[],
  status: 200,
  /** Answers held back by the test, by source. */
  held: new Map<string, Promise<void>>(),
}));

vi.mock("@monaco-editor/react", async () => {
  const { createElement } = await import("react");
  return {
    default: (props: { path?: string; defaultValue?: string; onChange?: (value: string | undefined) => void }) => {
      editorHarness.props = props;
      return createElement("pre", { "data-testid": "monaco-editor" }, `${props.path ?? ""}\n${props.defaultValue ?? ""}`);
    },
  };
});
vi.mock("../lib/monaco-setup", () => ({}));
vi.mock("./endpoints/EndpointsPanel", () => ({ EndpointsPanel: () => null }));
vi.mock("../lib/env", () => ({ API_URL: "http://aeolus.local:3001" }));
vi.mock("../lib/clipboard", () => ({ copyTextToClipboard: vi.fn() }));
vi.mock("../lib/auth-fetch", () => ({
  authFetch: vi.fn(async (_url: string, init: RequestInit) => {
    if (_url.endsWith("/types") || _url.endsWith("/ui-types")) return new Response(null, { status: 404 });
    if (_url.endsWith("/farm-water/event-subscriptions")) {
      return Response.json({ automationId: "farm-water", contractsReadable: true, aliases: [], undeclared: [] });
    }
    if (_url.includes("/farm-water/deployments?")) return Response.json({ activeGeneration: null, deployments: [] });
    const { source } = JSON.parse(String(init.body)) as { source: string };
    transport.sources.push(source);
    await transport.held.get(source);
    if (transport.status !== 200) return new Response(JSON.stringify({ error: "Forbidden" }), { status: transport.status });
    return new Response(JSON.stringify(serverCheck(source)), { status: 200 });
  }),
}));

import { AutomationProjectEditor, type AutomationProjectSource } from "./AutomationProjectEditor";
import { CONTRACTS_TEMPLATE, EVENT_CONTRACTS_PATH } from "../lib/event-contracts-api";

/** A stand-in for the server: valid JSON declares its events, anything else is an error on line 2. */
function serverCheck(source: string): InspectResult {
  try {
    const file = JSON.parse(source) as { publishes?: Array<{ name: string; version: number }> };
    const publishes = (file.publishes ?? []).map((p) => ({ name: p.name, version: p.version, description: null, digest: "d".repeat(64), schema: { type: "number" } }));
    return { ok: true, contracts: { strict: publishes.length > 0, publishes, subscribes: [] } };
  } catch {
    return { ok: false, errors: [{ path: EVENT_CONTRACTS_PATH, line: 2, column: 2, message: "is not valid JSON: Unexpected token" }] };
  }
}

const contracts = (...names: string[]) => JSON.stringify({ formatVersion: 1, publishes: names.map((name) => ({ name, version: 1, schema: { type: "number" } })) }, null, 2);
const BROKEN = '{\n  "formatVersion": 1,,\n}';
const project = (contractsSource: string | null): AutomationProjectSource => ({
  logicEntry: "logic/index.ts",
  uiEntry: null,
  files: [
    { path: "logic/index.ts", content: "export default async function run() {}" },
    ...(contractsSource === null ? [] : [{ path: EVENT_CONTRACTS_PATH, content: contractsSource }]),
  ],
});

/** A host that keeps the project in state, as the real pages do, and lets a test switch it. */
let switchProject: (key: string, next: AutomationProjectSource) => void = () => undefined;
function Host({ initial, readOnly = false }: { initial: AutomationProjectSource; readOnly?: boolean }) {
  const [state, setState] = useState({ key: "farm-water", project: initial });
  switchProject = (key, next) => setState({ key, project: next });
  return (
    <AutomationProjectEditor
      project={state.project}
      projectKey={state.key}
      readOnly={readOnly}
      onChange={(next) => setState((current) => ({ ...current, project: next }))}
    />
  );
}

const advance = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const eventsTab = () => screen.getByRole("button", { name: /Events/ });
const eventsView = () => screen.queryByRole("heading", { name: "Declared events" });
const typeInMonaco = (text: string) => act(() => editorHarness.props?.onChange?.(text));

function mountMonaco() {
  const libraries = new Map<string, string>();
  const addExtraLib = (text: string, uri: string) => {
    libraries.set(uri, text);
    return { dispose: () => libraries.delete(uri) };
  };
  const focus = vi.fn();
  const editor = {
    addCommand: vi.fn(), layout: vi.fn(), setPosition: vi.fn(), revealPositionInCenter: vi.fn(), focus,
    getModel: vi.fn(() => ({ uri: editorHarness.props?.path, getLineCount: () => 1, getLineMaxColumn: () => 1 })),
  };
  act(() => editorHarness.props!.onMount!(editor, {
    KeyMod: { CtrlCmd: 1 }, KeyCode: { KeyS: 2 },
    Uri: { parse: (uri: string) => uri },
    editor: {
      getModels: () => [], getModel: () => null, createModel: vi.fn(), defineTheme: vi.fn(), setTheme: vi.fn(),
    },
    typescript: {
      ScriptTarget: {}, ModuleKind: {}, ModuleResolutionKind: {}, JsxEmit: {},
      typescriptDefaults: { setCompilerOptions: vi.fn(), setDiagnosticsOptions: vi.fn(), addExtraLib },
    },
  }));
  return { libraries, editor };
}

beforeEach(() => {
  vi.useFakeTimers();
  transport.sources = [];
  transport.status = 200;
  transport.held.clear();
});
afterEach(() => { vi.useRealTimers(); });

describe("AutomationProjectEditor Events view", () => {
  it("retires the old project's event declarations before its replacement is checked", async () => {
    const first = "file:///aeolus-event-types/farm-water/events.d.ts";
    const second = "file:///aeolus-event-types/farm-energy/events.d.ts";
    const { unmount } = render(<Host initial={project(contracts("tank.low"))} />);
    const { libraries } = mountMonaco();
    await advance();
    expect(libraries.get(first)).toContain("tank.low");
    act(() => switchProject("farm-energy", project(contracts("solar.ready"))));
    expect(libraries.has(first)).toBe(false);
    expect(libraries.has(second)).toBe(false);
    await advance();
    expect(libraries.get(second)).toContain("solar.ready");
    unmount();
    expect(libraries.has(second)).toBe(false);
  });

  it("cancels a pending file reveal when the project changes before the next frame", async () => {
    render(<Host initial={project(contracts("tank.low"))} />);
    const { editor } = mountMonaco();
    fireEvent.click(eventsTab());
    await advance();
    fireEvent.click(screen.getByRole("button", { name: /Open file/ }));
    act(() => switchProject("farm-energy", project(contracts("solar.ready"))));
    await advance(50);
    expect(editor.getModel).not.toHaveBeenCalled();
    fireEvent.click(eventsTab());
    fireEvent.click(screen.getByRole("button", { name: /Open file/ }));
    await advance(50);
    expect(editor.focus).toHaveBeenCalledOnce();
  });

  it("shows the saved automation's bindings inside Events even without a contracts file", async () => {
    render(<AutomationProjectEditor project={project(null)} projectKey="farm-water"
      bindings={{ automationId: "farm-water", unsavedChanges: false }} onChange={vi.fn()} />);
    expect(screen.queryByText("Bindings (admin)")).toBeNull();
    fireEvent.click(eventsTab());
    await advance();
    expect(screen.getByText("Bindings (admin)")).toBeInTheDocument();
    expect(screen.getByText("The active version declares no subscriptions.")).toBeInTheDocument();
  });

  it("is offered to every author, and replaces the code area without unmounting Monaco", async () => {
    render(<Host initial={project(contracts("tank.low"))} />);
    const tab = eventsTab();
    expect(tab).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(tab);
    await advance();
    expect(tab).toHaveAttribute("aria-pressed", "true");
    expect(eventsView()).toBeInTheDocument();
    expect(screen.getByTestId("monaco-editor").closest("section")).toHaveClass("hidden");
    // Tools belong to the code view; opening one leaves the Events view.
    fireEvent.click(screen.getByRole("button", { name: "API" }));
    expect(eventsView()).not.toBeInTheDocument();
    expect(screen.getByText("Logic API")).toBeInTheDocument();
    fireEvent.click(tab);
    expect(screen.queryByText("Logic API")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Logic" }));
    expect(eventsView()).not.toBeInTheDocument();
    expect(screen.getByTestId("monaco-editor").closest("section")).not.toHaveClass("hidden");
  });

  it("keeps checking while the file is edited in the code view, and keeps the last good result", async () => {
    render(<Host initial={project(contracts("tank.low"))} />);
    // Logic completions need the checked declarations before Events opens.
    await advance(1000);
    expect(transport.sources).toEqual([contracts("tank.low")]);

    fireEvent.click(eventsTab());
    await advance();
    expect(transport.sources).toEqual([contracts("tank.low")]);
    expect(screen.getByText("Valid")).toBeInTheDocument();
    expect(screen.getByText("tank.low")).toBeInTheDocument();

    // Open file → edit in Monaco → pause: the check runs with the Events view closed.
    fireEvent.click(screen.getByRole("button", { name: /Open file/ }));
    expect(eventsView()).not.toBeInTheDocument();
    expect(editorHarness.props?.path).toBe(automationProjectModelUri("farm-water", EVENT_CONTRACTS_PATH));
    typeInMonaco(BROKEN);
    await advance(399);
    expect(transport.sources).toHaveLength(1);
    await advance(1);
    expect(transport.sources).toEqual([contracts("tank.low"), BROKEN]);

    // Back in Events: the result is already there, over the last good one, with no new request.
    fireEvent.click(eventsTab());
    expect(screen.getByText("Errors")).toBeInTheDocument();
    expect(screen.getByText("2:2")).toBeInTheDocument();
    expect(screen.getByText(/the last version of the file without errors/)).toBeInTheDocument();
    expect(screen.getByText("tank.low")).toBeInTheDocument();
    await advance(1000);
    expect(transport.sources).toHaveLength(2);

    // Show goes to the error; fixing it there is checked too.
    fireEvent.click(screen.getByRole("button", { name: "Show line 2 in contracts/events.json" }));
    expect(eventsView()).not.toBeInTheDocument();
    expect(screen.getByTestId("monaco-editor").closest("section")).not.toHaveClass("hidden");
    typeInMonaco(contracts("tank.low", "tank.high"));
    await advance(400);
    fireEvent.click(eventsTab());
    expect(screen.getByText("Valid")).toBeInTheDocument();
    expect(screen.getByText("tank.high")).toBeInTheDocument();
    expect(screen.queryByText(/the last version of the file without errors/)).not.toBeInTheDocument();
  });

  it("never shows one project's check in another, even one that answers late", async () => {
    render(<Host initial={project(contracts("tank.low"))} />);
    fireEvent.click(eventsTab());
    await advance();
    expect(screen.getByText("tank.low")).toBeInTheDocument();

    // An edit whose answer is still on its way when the project changes.
    let release!: () => void;
    transport.held.set(contracts("tank.empty"), new Promise<void>((resolve) => { release = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: /Open file/ }));
    typeInMonaco(contracts("tank.empty"));
    await advance(400);
    expect(transport.sources.at(-1)).toBe(contracts("tank.empty"));

    // The other project's file starts with an error, so a leaked last good result would show.
    act(() => switchProject("farm-energy", project(BROKEN)));
    release();
    await advance(1000);
    // The new project starts its own check while showing code.
    expect(eventsView()).not.toBeInTheDocument();
    expect(transport.sources).toHaveLength(3);

    fireEvent.click(eventsTab());
    await advance();
    expect(transport.sources.at(-1)).toBe(BROKEN);
    expect(screen.getByText("Errors")).toBeInTheDocument();
    expect(screen.queryByText(/the last version of the file without errors/)).not.toBeInTheDocument();
    expect(screen.queryByText("tank.low")).not.toBeInTheDocument();
    expect(screen.queryByText("tank.empty")).not.toBeInTheDocument();
  });

  it("forgets the old file's results once it is removed, and opens a new file from the template", async () => {
    render(<Host initial={project(contracts("tank.low"))} />);
    fireEvent.click(eventsTab());
    await advance();
    act(() => switchProject("farm-water", project(null)));
    expect(screen.getByText(/This project declares no events/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Create contracts\/events.json/ }));
    // Creating opens the new file in the code view, where the author writes it.
    expect(eventsView()).not.toBeInTheDocument();
    expect(editorHarness.props?.path).toBe(automationProjectModelUri("farm-water", EVENT_CONTRACTS_PATH));
    await advance();
    expect(transport.sources.at(-1)).toBe(CONTRACTS_TEMPLATE);

    fireEvent.click(eventsTab());
    expect(screen.getByText("Not strict")).toBeInTheDocument();
    expect(screen.getByText(/Nothing is published/)).toBeInTheDocument();
    expect(screen.queryByText("tank.low")).not.toBeInTheDocument();
  });

  it("offers no Create to a read-only project, and says when checks are refused", async () => {
    const { unmount } = render(<Host initial={project(null)} readOnly />);
    fireEvent.click(eventsTab());
    expect(screen.getByText(/This project declares no events/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Create/ })).not.toBeInTheDocument();
    unmount();

    transport.status = 403;
    render(<Host initial={project(contracts("tank.low"))} readOnly />);
    fireEvent.click(eventsTab());
    await advance();
    expect(screen.getByText("Not checked")).toBeInTheDocument();
    expect(screen.getByText(/not available in this session/)).toBeInTheDocument();
  });
});

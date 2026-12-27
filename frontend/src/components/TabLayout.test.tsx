// frontend/src/components/TabLayout.test.tsx — Grid pane host: permissions, rendering, removal

import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { ResponsiveGridLayoutProps } from "react-grid-layout";

const { mockDashState, permState, mockGetPaneEntry, mockAuthFetch } = vi.hoisted(() => ({
  mockDashState: {
    panes: [] as Array<Record<string, unknown>>,
    updatePanePosition: vi.fn(),
    updatePaneSize: vi.fn(),
    removePane: vi.fn(),
    addPane: vi.fn(),
  },
  permState: { permission: "write", isAdmin: true, canRead: true, canInteract: true, canWrite: true },
  mockGetPaneEntry: vi.fn(),
  mockAuthFetch: vi.fn(),
}));

// Exercise callbacks directly here. The browser spec drives the real grid.
let grid: ResponsiveGridLayoutProps;
vi.mock("react-grid-layout", () => ({
  ResponsiveGridLayout: (props: ResponsiveGridLayoutProps) => {
    grid = props;
    return <div data-testid="grid">{props.children}</div>;
  },
  verticalCompactor: {},
}));

vi.mock("./tabs/TabResources", () => ({ TabResources: ({ tabId }: { tabId: string }) => <button>Resources for {tabId}</button> }));

vi.mock("./PanePicker", () => ({
  PanePicker: () => <div data-testid="pane-picker">picker</div>,
}));

vi.mock("./PaneConfigPanel", () => ({
  PaneConfigPanel: () => <div data-testid="pane-config">config</div>,
}));

vi.mock("../hooks/useTabPermission", () => ({
  useTabPermission: () => permState,
}));

vi.mock("../store/dashboard-store", () => ({
  useDashboardStore: (selector: (s: typeof mockDashState) => unknown) => selector(mockDashState),
}));

vi.mock("../lib/pane-registry", () => ({
  getPaneEntry: mockGetPaneEntry,
}));

vi.mock("../lib/auth-fetch", () => ({
  authFetch: mockAuthFetch,
}));

import { TabViewContext } from "./tabs/tab-view";
import { TabLayout } from "./TabLayout";

function pane(overrides: Record<string, unknown> = {}) {
  return {
    id: "p1",
    tabId: "tab1",
    paneType: "sensor-panel",
    config: {},
    x: 0,
    y: 0,
    w: 6,
    h: 4,
    createdAt: 0,
    ...overrides,
  };
}

describe("TabLayout", () => {
  beforeAll(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  beforeEach(() => {
    mockDashState.panes = [pane()];
    mockDashState.updatePanePosition.mockReset();
    mockDashState.updatePaneSize.mockReset();
    mockDashState.removePane.mockReset();
    mockDashState.addPane.mockReset();
    mockGetPaneEntry.mockReset();
    mockGetPaneEntry.mockReturnValue({
      component: () => <div data-testid="pane-body">body</div>,
      displayName: "Sensor Panel",
    });
    permState.canWrite = true;
    permState.canInteract = true;
    permState.isAdmin = true;
  });

  it("opens temporary views without duplicating installed panes or assigning a resource", () => {
    mockDashState.panes = [pane({ paneType: "schedule-viewer" })];
    const search = vi.fn();
    render(<TabViewContext.Provider value={{ tabId: "tab1", name: "Water", resources: {
      deviceIds: [], projectIds: [], homeProjectIds: [], warnings: [],
      collections: [{ name: "levels", generation: 1 }, { name: "flows", generation: 2 }],
    } }}>
      <TabLayout tabId="tab1" onSearchDevices={search} />
    </TabViewContext.Provider>);
    fireEvent.click(screen.getByRole("button", { name: "Search devices" }));
    expect(search).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Schedules" })).toBeNull();
    for (const label of ["Projects", "Activity", "Device history", "Collections"]) {
      fireEvent.click(screen.getByRole("button", { name: label }));
      expect(screen.getAllByTestId("pane-body")).toHaveLength(label === "Projects" ? 2 : 3);
    }
    fireEvent.change(screen.getByRole("combobox", { name: "Collection" }), { target: { value: "flows" } });
    expect(screen.getByRole("combobox")).toHaveValue("flows");
    fireEvent.click(screen.getByRole("button", { name: "Collections" }));
    expect(screen.getAllByTestId("pane-body")).toHaveLength(2);
    expect(screen.getAllByTestId("pane-body")[0]).not.toBeVisible();
    expect(mockDashState.addPane).not.toHaveBeenCalled();
  });

  it("also disables keyboard activation of device buttons on a read-only tab", () => {
    permState.canInteract = false;
    permState.isAdmin = false;
    mockDashState.panes = [pane({ paneType: "kasa-control" })];
    mockGetPaneEntry.mockReturnValue({ component: () => <button>Switch</button> });
    render(<TabLayout tabId="tab1" />);
    expect(screen.getByRole("button", { name: "Switch" })).toBeDisabled();
  });

  it("renders the write controls and pane content for a writable tab", () => {
    render(<TabLayout tabId="tab1" />);
    expect(screen.getByText("New Automation")).toBeInTheDocument();
    expect(screen.getByText("Browse Panes")).toBeInTheDocument();
    expect(screen.getByText("Sensor Panel")).toBeInTheDocument();
    expect(screen.getByTestId("pane-body")).toBeInTheDocument();
  });

  it("hides the layout controls when the user is not an admin", () => {
    permState.isAdmin = false;
    permState.canWrite = false;
    render(<TabLayout tabId="tab1" />);
    expect(screen.queryByText("New Automation")).not.toBeInTheDocument();
    expect(screen.queryByText("Browse Panes")).not.toBeInTheDocument();
    expect(grid.dragConfig?.enabled).toBe(false);
    expect(grid.resizeConfig?.enabled).toBe(false);
    // Content is still rendered
    expect(screen.getByTestId("pane-body")).toBeInTheDocument();
  });

  it("discards a gesture interrupted by a breakpoint change", () => {
    mockDashState.panes = [pane({ w: 12 })];
    render(<TabLayout tabId="tab1" />);
    const wide = { i: "p1", x: 0, y: 0, w: 12, h: 4 };
    const narrow = { ...wide, x: 1, w: 5 };
    grid.onDragStart!([wide], wide, wide, null, new MouseEvent("mousedown"), null);
    grid.onBreakpointChange!("sm", 6);
    grid.onDragStop!([narrow], wide, narrow, null, new MouseEvent("mouseup"), null);
    expect(mockDashState.updatePanePosition).not.toHaveBeenCalled();
    expect(mockDashState.updatePaneSize).not.toHaveBeenCalled();
  });

  it("commits a resize and its compacted neighbour without saving projected widths", () => {
    mockDashState.panes = [pane({ w: 12 }), pane({ id: "p2", w: 12, y: 4 })];
    render(<TabLayout tabId="tab1" />);
    const first = { i: "p1", x: 0, y: 0, w: 6, h: 4 };
    const second = { ...first, i: "p2", y: 4 };
    grid.onResizeStart!([first, second], first, first, null, new MouseEvent("mousedown"), null);
    first.h = 5;
    second.y = 5;
    grid.onResizeStop!([first, second], first, first, null, new MouseEvent("mouseup"), null);
    expect(mockDashState.updatePaneSize).toHaveBeenCalledExactlyOnceWith("p1", 12, 5);
    expect(mockDashState.updatePanePosition).toHaveBeenCalledExactlyOnceWith("p2", 0, 5);
  });

  it("leaves a legacy oversized pane alone on no-op and unrelated gestures", () => {
    mockDashState.panes = [pane({ w: 13 }), pane({ id: "p2", y: 4 })];
    render(<TabLayout tabId="tab1" />);
    const first = { i: "p1", x: 0, y: 0, w: 6, h: 4 };
    const second = { ...first, i: "p2", y: 4 };
    for (const h of [4, 5]) {
      grid.onResizeStart!([first, second], second, second, null, new MouseEvent("mousedown"), null);
      const resized = { ...second, h };
      grid.onResizeStop!([first, resized], second, resized, null, new MouseEvent("mouseup"), null);
    }
    expect(mockDashState.updatePanePosition).not.toHaveBeenCalled();
    expect(mockDashState.updatePaneSize).toHaveBeenCalledExactlyOnceWith("p2", 6, 5);
  });

  it("keeps the preview position when a right-hand pane is resized in a stack", () => {
    mockDashState.panes = [pane(), pane({ id: "p2", x: 6 })];
    render(<TabLayout tabId="tab1" />);
    const first = { i: "p1", x: 0, y: 0, w: 6, h: 4 };
    const second = { ...first, i: "p2", y: 4 };
    const resized = { ...second, w: 4 };
    grid.onResizeStart!([first, second], second, second, null, new MouseEvent("mousedown"), null);
    grid.onResizeStop!([first, resized], second, resized, null, new MouseEvent("mouseup"), null);
    expect(mockDashState.updatePanePosition).toHaveBeenCalledExactlyOnceWith("p2", 0, 4);
    expect(mockDashState.updatePaneSize).toHaveBeenCalledExactlyOnceWith("p2", 4, 4);
  });

  it("opens the pane picker when 'Browse Panes' is clicked", () => {
    render(<TabLayout tabId="tab1" />);
    expect(screen.queryByTestId("pane-picker")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Browse Panes"));
    expect(screen.getByTestId("pane-picker")).toBeInTheDocument();
  });

  it("adds an automation pane when the new-automation button is clicked", () => {
    render(<TabLayout tabId="tab1" />);
    fireEvent.click(screen.getByText("New Automation"));
    expect(mockDashState.addPane).toHaveBeenCalledWith("tab1", "automation");
  });

  it("removes a pane when its remove button is clicked", () => {
    render(<TabLayout tabId="tab1" />);
    fireEvent.click(screen.getByTitle("Remove pane"));
    expect(mockDashState.removePane).toHaveBeenCalledWith("p1");
  });

  it("shows a fallback message for an unknown pane type", () => {
    mockDashState.panes = [pane({ paneType: "mystery" })];
    mockGetPaneEntry.mockReturnValue(undefined);
    render(<TabLayout tabId="tab1" />);
    expect(screen.getByText("Unknown pane type: mystery")).toBeInTheDocument();
  });

  it("only renders panes belonging to the given tab", () => {
    mockDashState.panes = [pane({ id: "p1", tabId: "tab1" }), pane({ id: "p2", tabId: "other" })];
    render(<TabLayout tabId="tab1" />);
    // Two panes total but only one belongs to tab1
    expect(screen.getAllByTestId("pane-body")).toHaveLength(1);
  });
});

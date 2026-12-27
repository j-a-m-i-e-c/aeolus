// frontend/src/components/Sidebar.test.tsx — sidebar navigation, tab CRUD, permissions, health

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import type { AuthUser } from "../store/auth-store";
import type { TabPermission } from "../store/permissions-store";

const {
  mockNavigate,
  mockLocation,
  deviceState,
  dataStoreState,
  authState,
  permissionsState,
} = vi.hoisted(() => {
  const user: Pick<AuthUser, "username" | "role"> = { username: "alice", role: "admin" };
  const accessibleTabs: TabPermission[] = [];
  return {
    mockNavigate: vi.fn(),
    mockLocation: { pathname: "/dashboard" },
    deviceState: { wsConnected: true, health: { mqtt: "connected" } },
    dataStoreState: { config: { enabled: true }, enabled: true, fetchConfig: vi.fn().mockResolvedValue(undefined) },
    authState: { user, logout: vi.fn() },
    permissionsState: { accessibleTabs, loaded: true },
  };
});

vi.mock("react-router-dom", () => ({
  useNavigate: () => mockNavigate,
  useLocation: () => mockLocation,
}));

vi.mock("../store/device-store", () => ({
  useDeviceStore: (selector: (s: typeof deviceState) => unknown) => selector(deviceState),
}));

vi.mock("../store/data-store-store", () => ({
  useDataStoreStore: (selector: (s: typeof dataStoreState) => unknown) => selector(dataStoreState),
}));

vi.mock("../store/auth-store", () => ({
  useAuthStore: (selector: (s: typeof authState) => unknown) => selector(authState),
}));

vi.mock("../store/permissions-store", () => ({
  usePermissionsStore: (selector: (s: typeof permissionsState) => unknown) => selector(permissionsState),
}));

import { Sidebar } from "./Sidebar";
import { useDashboardStore } from "../store/dashboard-store";

const dashboard = () => useDashboardStore.getState();

function makeTab(overrides: Record<string, unknown> = {}) {
  return {
    id: "t1",
    name: "Living Room",
    icon: "home",
    order: 0,
    pinned: false,
    createdAt: 0,
    ...overrides,
  };
}

const PINNED = [
  { id: "default-dashboard", name: "Dashboard", icon: "home", order: 0, pinned: true, createdAt: 0 },
  { id: "default-connectors", name: "Connectors", icon: "server", order: 1, pinned: true, createdAt: 0 },
  { id: "default-data-store", name: "Data Store", icon: "database", order: 2, pinned: true, createdAt: 0 },
  { id: "default-security", name: "Security", icon: "shield", order: 3, pinned: true, createdAt: 0 },
];

function resetState() {
  deviceState.wsConnected = true;
  deviceState.health = { mqtt: "connected" };
  const initial = useDashboardStore.getInitialState();
  useDashboardStore.setState({
    ...initial,
    tabs: [...PINNED],
    addTab: vi.fn(initial.addTab),
    renameTab: vi.fn(initial.renameTab),
    deleteTab: vi.fn(initial.deleteTab),
  });
  dataStoreState.config = { enabled: true };
  dataStoreState.enabled = true;
  authState.user = { username: "alice", role: "admin" };
  permissionsState.accessibleTabs = [];
}

describe("Sidebar", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetState();
    mockNavigate.mockReset();
    mockLocation.pathname = "/dashboard";
    window.confirm = vi.fn(() => true);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("renders the brand and all pinned tabs for an admin", () => {
    render(<Sidebar />);
    expect(screen.getByText("Aeolus")).toBeInTheDocument();
    expect(screen.getByText("Dashboard")).toBeInTheDocument();
    expect(screen.getByText("Connectors")).toBeInTheDocument();
    expect(screen.getByText("Data Store")).toBeInTheDocument();
    expect(screen.getByText("Security")).toBeInTheDocument();
  });

  it("shows the Library only to an admin, linked to its page", () => {
    useDashboardStore.setState({ tabs: [...PINNED, { id: "default-library", name: "Library", icon: "package", order: 4, pinned: true, createdAt: 0 }] });
    const { unmount } = render(<Sidebar />);
    fireEvent.click(screen.getByText("Library"));
    expect(mockNavigate).toHaveBeenCalledWith("/library");
    unmount();
    authState.user = { username: "bob", role: "user" };
    permissionsState.accessibleTabs = [{ tabId: "default-library", permission: "read" }];
    render(<Sidebar />);
    expect(screen.queryByText("Library")).toBeNull();
  });
  it("shows MQTT connected and WebSocket live indicators from device state", () => {
    render(<Sidebar />);
    expect(screen.getByText("MQTT Connected")).toBeInTheDocument();
    expect(screen.getByText("WebSocket Live")).toBeInTheDocument();
  });

  it("shows disconnected/offline indicators when device state is down", () => {
    deviceState.wsConnected = false;
    deviceState.health = { mqtt: "disconnected" };
    render(<Sidebar />);
    expect(screen.getByText("MQTT Disconnected")).toBeInTheDocument();
    expect(screen.getByText("WebSocket Offline")).toBeInTheDocument();
  });

  it("exposes page links, the current location and a separate delete action", () => {
    useDashboardStore.setState({ tabs: [...PINNED, makeTab()] });
    mockLocation.pathname = "/tab/living-room";
    render(<Sidebar />);
    const pages = screen.getByRole("navigation", { name: "System pages" });
    const custom = screen.getByRole("navigation", { name: "Custom tabs" });
    expect(within(pages).getByRole("link", { name: "Dashboard" })).toHaveAttribute("href", "/dashboard");
    expect(screen.getAllByRole("link", { current: "page" })).toHaveLength(1);
    const room = within(custom).getByRole("link", { name: "Living Room", current: "page" });
    expect(room).toHaveAttribute("href", "/tab/living-room");
    expect(room).not.toContainElement(within(custom).getByRole("button", { name: "Delete tab Living Room" }));
  });

  it("leaves modified clicks to the browser", () => {
    const onClose = vi.fn();
    render(<Sidebar onClose={onClose} />);
    const link = screen.getByRole("link", { name: "Connectors" });
    expect(fireEvent.click(link, { ctrlKey: true })).toBe(true);
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("navigates to the pinned route when a pinned tab is clicked", () => {
    render(<Sidebar />);
    fireEvent.click(screen.getByText("Connectors"));
    expect(mockNavigate).toHaveBeenCalledWith("/connectors");
  });

  it("renders custom tabs and navigates to their slug route on click", () => {
    useDashboardStore.setState({ tabs: [...PINNED, makeTab({ id: "c1", name: "Living Room" })] });
    render(<Sidebar />);
    fireEvent.click(screen.getByText("Living Room"), { detail: 1 });
    fireEvent.click(screen.getByText("Living Room"), { detail: 2 });
    expect(mockNavigate).toHaveBeenCalledExactlyOnceWith("/tab/living-room");
  });

  it("hides the Security tab and Add Tab control for non-admin users", () => {
    authState.user = { username: "bob", role: "user" };
    permissionsState.accessibleTabs = [
      { tabId: "default-dashboard", permission: "read" },
      { tabId: "default-connectors", permission: "read" },
      { tabId: "default-data-store", permission: "read" },
    ];
    render(<Sidebar />);
    expect(screen.queryByText("Security")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add Tab" })).not.toBeInTheDocument();
  });

  it("filters custom tabs by permission for non-admin users", () => {
    authState.user = { username: "bob", role: "user" };
    useDashboardStore.setState({ tabs: [
      ...PINNED,
      makeTab({ id: "c1", name: "Allowed" }),
      makeTab({ id: "c2", name: "Denied", order: 1 }),
    ] });
    permissionsState.accessibleTabs = [{ tabId: "c1", permission: "read" }];
    render(<Sidebar />);
    expect(screen.getByText("Allowed")).toBeInTheDocument();
    expect(screen.queryByText("Denied")).not.toBeInTheDocument();
  });

  it("opens the add-tab form and creates a tab on submit", () => {
    render(<Sidebar />);
    fireEvent.click(screen.getByRole("button", { name: "Add Tab" }));
    const input = screen.getByPlaceholderText("Tab name…");
    fireEvent.change(input, { target: { value: "Garage" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(dashboard().addTab).toHaveBeenCalledWith("Garage", "cpu");
    expect(mockNavigate).toHaveBeenCalledWith("/tab/garage");
  });

  it("blocks duplicate tab names with a warning and disabled Add button", () => {
    useDashboardStore.setState({ tabs: [...PINNED, makeTab({ id: "c1", name: "Living Room" })] });
    render(<Sidebar />);
    fireEvent.click(screen.getByRole("button", { name: "Add Tab" }));
    fireEvent.change(screen.getByPlaceholderText("Tab name…"), {
      target: { value: "Living Room" },
    });
    expect(screen.getByText("A tab with this name already exists")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();
    expect(dashboard().addTab).not.toHaveBeenCalled();
  });

  it("keeps the add form open when the name has no URL slug", () => {
    const onClose = vi.fn();
    render(<Sidebar onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "Add Tab" }));
    const input = screen.getByPlaceholderText("Tab name…");
    fireEvent.change(input, { target: { value: "!!!" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(input).toHaveFocus();
    expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();
    expect(dashboard().tabs).toEqual(PINNED);

    fireEvent.change(input, { target: { value: "  New Room! " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mockNavigate).toHaveBeenCalledExactlyOnceWith("/tab/new-room");
    expect(dashboard().tabs.at(-1)?.name).toBe("New Room!");
  });

  it("stays in the add form if the layout rejects a previously available name", () => {
    vi.mocked(dashboard().addTab).mockReturnValueOnce(null);
    render(<Sidebar />);
    fireEvent.click(screen.getByRole("button", { name: "Add Tab" }));
    const input = screen.getByLabelText("Tab name");
    fireEvent.change(input, { target: { value: "Garage" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(input).toHaveFocus();
  });

  it.each(["Enter", "Escape"])("ignores %s during composition in both tab inputs", (key) => {
    useDashboardStore.setState({ tabs: [...PINNED, makeTab()] });
    render(<Sidebar />);
    fireEvent.click(screen.getByRole("button", { name: "Add Tab" }));
    const add = screen.getByLabelText("Tab name");
    fireEvent.change(add, { target: { value: "Room" } });
    fireEvent.keyDown(add, { key, isComposing: true });
    fireEvent.keyDown(add, { key, keyCode: 229 });
    expect(add).toHaveFocus();
    expect(dashboard().addTab).not.toHaveBeenCalled();
    fireEvent.keyDown(add, { key: "Escape" });

    fireEvent.doubleClick(screen.getByText("Living Room"));
    const rename = screen.getByLabelText("Rename tab");
    fireEvent.change(rename, { target: { value: "Room" } });
    fireEvent.keyDown(rename, { key, isComposing: true });
    fireEvent.keyDown(rename, { key, keyCode: 229 });
    expect(rename).toHaveFocus();
    expect(dashboard().renameTab).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it("cancels the add-tab form without creating a tab", () => {
    render(<Sidebar />);
    fireEvent.click(screen.getByRole("button", { name: "Add Tab" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByPlaceholderText("Tab name…")).not.toBeInTheDocument();
    expect(dashboard().addTab).not.toHaveBeenCalled();
  });

  it("renames a custom tab on double-click + Enter (admin only)", () => {
    useDashboardStore.setState({ tabs: [...PINNED, makeTab({ id: "c1", name: "Living Room" })] });
    render(<Sidebar />);
    fireEvent.doubleClick(screen.getByText("Living Room"));
    const input = screen.getByDisplayValue("Living Room");
    fireEvent.change(input, { target: { value: "Lounge" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(dashboard().renameTab).toHaveBeenCalledWith("c1", "Lounge");
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  describe("renaming the active tab", () => {
    beforeEach(() => {
      mockLocation.pathname = "/tab/living-room";
      useDashboardStore.setState({ tabs: [
        ...PINNED, makeTab(), makeTab({ id: "t2", name: "Kitchen" }),
      ], activeTabId: "t1" });
    });

    it("avoids adding the old URL to history on the clicks preceding a double-click", () => {
      render(<Sidebar />);
      const label = screen.getByText("Living Room");
      fireEvent.click(label, { detail: 1 });
      fireEvent.click(label, { detail: 2 });
      fireEvent.doubleClick(label);
      expect(mockNavigate).not.toHaveBeenCalled();
      const rename = screen.getByLabelText("Rename tab");
      fireEvent.change(rename, { target: { value: "Family Room" } });
      fireEvent.keyDown(rename, { key: "Enter" });
      expect(mockNavigate).toHaveBeenCalledExactlyOnceWith("/tab/family-room", { replace: true });
    });

    it.each(["Kitchen!", "Dashboard", "!!!"])("stays on the original tab when %s is rejected", (name) => {
      const onClose = vi.fn();
      render(<Sidebar onClose={onClose} />);
      fireEvent.doubleClick(screen.getByText("Living Room"));
      const input = screen.getByDisplayValue("Living Room");
      fireEvent.change(input, { target: { value: name } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(input).toHaveFocus();
      expect(input).toHaveAttribute("aria-invalid", "true");
      fireEvent.blur(input);
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByText("Living Room")).toBeVisible();
      expect(dashboard().activeTabId).toBe("t1");
    });

    it.each(["Enter", "blur"])("commits exactly once on %s", (action) => {
      const onClose = vi.fn();
      render(<Sidebar onClose={onClose} />);
      fireEvent.doubleClick(screen.getByText("Living Room"));
      const input = screen.getByDisplayValue("Living Room");
      fireEvent.change(input, { target: { value: "  Reading Room! " } });
      if (action === "Enter") fireEvent.keyDown(input, { key: "Enter" });
      else fireEvent.blur(input);
      expect(dashboard().renameTab).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Reading Room!")).toBeVisible();
      expect(mockNavigate).toHaveBeenCalledExactlyOnceWith("/tab/reading-room", { replace: true });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("only navigates after the layout accepts the rename", () => {
      vi.mocked(dashboard().renameTab).mockReturnValueOnce(null);
      render(<Sidebar />);
      fireEvent.doubleClick(screen.getByText("Living Room"));
      const input = screen.getByLabelText("Rename tab");
      fireEvent.change(input, { target: { value: "Sun Room" } });
      fireEvent.blur(input);
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(screen.getByText("Living Room")).toBeVisible();
    });

    it("cancels without committing on Escape", () => {
      render(<Sidebar />);
      fireEvent.doubleClick(screen.getByText("Living Room"));
      const input = screen.getByDisplayValue("Living Room");
      fireEvent.change(input, { target: { value: "Kitchen 2" } });
      fireEvent.keyDown(input, { key: "Escape" });
      expect(screen.getByText("Living Room")).toBeVisible();
      expect(dashboard().renameTab).not.toHaveBeenCalled();
      expect(mockNavigate).not.toHaveBeenCalled();
    });
  });

  it("deletes a custom tab after confirmation", () => {
    useDashboardStore.setState({ tabs: [...PINNED, makeTab({ id: "c1", name: "Living Room" })] });
    render(<Sidebar />);
    const tab = screen.getByText("Living Room").closest("div") as HTMLElement;
    const delBtn = within(tab).getByTitle("Delete tab");
    fireEvent.click(delBtn);
    expect(window.confirm).toHaveBeenCalled();
    expect(dashboard().deleteTab).toHaveBeenCalledWith("c1");
  });

  it("does not delete when confirmation is dismissed", () => {
    window.confirm = vi.fn(() => false);
    useDashboardStore.setState({ tabs: [...PINNED, makeTab({ id: "c1", name: "Living Room" })] });
    render(<Sidebar />);
    const tab = screen.getByText("Living Room").closest("div") as HTMLElement;
    fireEvent.click(within(tab).getByTitle("Delete tab"));
    expect(dashboard().deleteTab).not.toHaveBeenCalled();
  });

  it("marks the Data tab when historical Collections are off, not the whole area", () => {
    // The dot means one thing now: history is not being recorded. It used to read
    // "Data Store is disabled", which implied the whole area was unavailable — and
    // Shared State on that page is always available regardless of this setting
    // (ADR-0016).
    dataStoreState.config = { enabled: false };
    dataStoreState.enabled = false;
    render(<Sidebar />);
    const link = screen.getByRole("link", { name: "Data Store" });
    expect(link).toHaveAccessibleDescription("Historical Collections are not enabled");
    expect(within(link).getByTitle("Historical Collections are not enabled")).toBeInTheDocument();
    expect(screen.queryByTitle(/Data Store is disabled/i)).not.toBeInTheDocument();
  });

  it("renders the current user and triggers logout", () => {
    render(<Sidebar />);
    expect(screen.getByText("alice")).toBeInTheDocument();
    fireEvent.click(screen.getByTitle("Sign out"));
    expect(authState.logout).toHaveBeenCalled();
  });
});

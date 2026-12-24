import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import App from "../App";
import { useAuthStore } from "../store/auth-store";
import { useDashboardStore } from "../store/dashboard-store";
import { usePermissionsStore } from "../store/permissions-store";
import { useDeviceStore } from "../store/device-store";
import { bindDashboardSession } from "./dashboard-session";

vi.mock("../components/Layout", () => ({ Layout: ({ children }: React.PropsWithChildren) => children }));
vi.mock("../components/SystemPage", () => ({ SystemPage: () => <p>Dashboard ready</p> }));
vi.mock("../components/CommandPalette", () => ({ CommandPalette: () => null }));
vi.mock("../components/ToastContainer", () => ({ ToastContainer: () => null }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("hydrates the next scope when React batches a logout and another login", async () => {
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = Socket.OPEN;
    onmessage?: (event: { data: string }) => void;
    constructor() { sockets.push(this); }
    close() { this.readyState = 3; }
  }
  vi.stubGlobal("WebSocket", Socket);
  const http = vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url), window.location.href).pathname;
    if (path === "/api/layout") return Response.json({ tabs: [], panes: [], revision: 1 });
    if (path === "/api/devices") return Response.json([]);
    if (path === "/api/auth/me") {
      const token = new Headers(init?.headers).get("Authorization");
      return Response.json({ accessibleTabs: [{ tabId: token, permission: "read" }] });
    }
    throw new Error("Unexpected request");
  });
  vi.stubGlobal("fetch", http);
  const release = bindDashboardSession();
  const user = { id: "a", username: "a", role: "user" as const, groupId: null };
  const signedIn = { user, isAuthenticated: true, loading: false, checkSetupNeeded: async () => {} };
  try {
    useAuthStore.setState({ ...signedIn, accessToken: "first" });
    render(<MemoryRouter initialEntries={["/dashboard"]}><App /></MemoryRouter>);
    await screen.findByText("Dashboard ready");
    expect(usePermissionsStore.getState().hasTabAccess("Bearer first")).toBe(true);

    await act(async () => {
      useDashboardStore.getState().addTab("Old", "leaf");
      useAuthStore.setState({ user: null, isAuthenticated: false, accessToken: null });
      useAuthStore.setState({ ...signedIn, accessToken: "second" });
    });
    await screen.findByText("Dashboard ready");
    expect(usePermissionsStore.getState().hasTabAccess("Bearer second")).toBe(true);
    expect(useDashboardStore.getState().tabs.some(tab => tab.name === "Old")).toBe(false);
    expect(sockets.map(socket => socket.readyState)).toEqual([3, Socket.OPEN]);
    sockets[0].onmessage?.({ data: JSON.stringify({ type: "mqtt-message", data: { topic: "old" } }) });
    expect(useDeviceStore.getState().mqttMessages).toEqual([]);
    expect(http).toHaveBeenCalledTimes(6);
  } finally {
    cleanup();
    useAuthStore.setState(useAuthStore.getInitialState(), true);
    release();
  }
});

// frontend/src/pages/SecurityPage.test.tsx — Admin gate + section tab switching

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";

type AuthUser = { role: "admin" | "user" } | null;

const h = vi.hoisted(() => ({
  state: { user: null as AuthUser },
  flags: { publicDemo: false },
  authFetch: vi.fn(),
}));

vi.mock("../store/auth-store", () => ({
  useAuthStore: (selector: (s: { user: AuthUser }) => unknown) => selector(h.state),
}));

vi.mock("../lib/env", () => ({
  API_URL: "http://unit.local",
  get PUBLIC_DEMO() { return h.flags.publicDemo; },
}));

vi.mock("../lib/auth-fetch", () => ({ authFetch: h.authFetch }));

vi.mock("./MqttSecurityPage", () => ({
  default: () => <div data-testid="mqtt-security" />,
}));

vi.mock("./GroupManagementPage", () => ({
  GroupManagementPage: () => <div data-testid="group-management" />,
}));

vi.mock("./UserManagementPage", () => ({
  UserManagementPage: () => <div data-testid="user-management" />,
}));

import SecurityPage from "./SecurityPage";

describe("SecurityPage", () => {
  beforeEach(() => {
    h.state.user = null;
    h.flags.publicDemo = false;
    h.authFetch.mockReset();
  });

  it("lets public-demo visitors in and explains that nothing can be saved", () => {
    h.flags.publicDemo = true;
    h.state.user = { role: "user" };
    render(<SecurityPage />);
    expect(screen.queryByText("Access denied — admin only")).not.toBeInTheDocument();
    expect(screen.getByText(/Account, group and broker changes cannot be saved/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Automation networking" })).toBeNull();
  });

  it("does not expose local networking in a public demo, even for an admin", () => {
    h.flags.publicDemo = true;
    h.state.user = { role: "admin" };
    render(<SecurityPage />);
    expect(screen.queryByRole("button", { name: "Automation networking" })).toBeNull();
    expect(h.authFetch).not.toHaveBeenCalled();
  });

  it("loads local networking only when an admin opens it and closes it on role loss", async () => {
    h.state.user = { role: "admin" };
    h.authFetch.mockResolvedValue(Response.json({
      enabled: false, networks: [], revision: 0, projects: [], suggestions: [],
    }));
    const view = render(<SecurityPage />);
    expect(h.authFetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Automation networking" }));
    expect(await screen.findByRole("switch")).not.toBeChecked();
    expect(h.authFetch).toHaveBeenCalledWith("http://unit.local/api/system/automation-networking",
      expect.objectContaining({ cache: "no-store" }));
    h.state.user = { role: "user" };
    view.rerender(<SecurityPage />);
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("denies access to non-admin users", () => {
    h.state.user = { role: "user" };
    render(<SecurityPage />);
    expect(screen.getByText("Access denied — admin only")).toBeInTheDocument();
    expect(screen.queryByTestId("mqtt-security")).not.toBeInTheDocument();
  });

  it("shows the Users & Groups section by default for admins", () => {
    h.state.user = { role: "admin" };
    render(<SecurityPage />);
    expect(screen.getByText("Security")).toBeInTheDocument();
    expect(screen.getByTestId("group-management")).toBeInTheDocument();
    expect(screen.getByTestId("user-management")).toBeInTheDocument();
    expect(screen.queryByTestId("mqtt-security")).not.toBeInTheDocument();
  });

  it("switches to the MQTT section when its tab is clicked", () => {
    h.state.user = { role: "admin" };
    render(<SecurityPage />);
    fireEvent.click(screen.getByRole("button", { name: /MQTT/ }));
    expect(screen.getByTestId("mqtt-security")).toBeInTheDocument();
    expect(screen.queryByTestId("user-management")).not.toBeInTheDocument();
  });

  it("switches back to the Users & Groups section", () => {
    h.state.user = { role: "admin" };
    render(<SecurityPage />);
    fireEvent.click(screen.getByRole("button", { name: /MQTT/ }));
    fireEvent.click(screen.getByRole("button", { name: /Users & Groups/ }));
    expect(screen.getByTestId("group-management")).toBeInTheDocument();
    expect(screen.getByTestId("user-management")).toBeInTheDocument();
  });
});

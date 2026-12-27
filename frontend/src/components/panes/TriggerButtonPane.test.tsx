// frontend/src/components/panes/TriggerButtonPane.test.tsx — Configurable trigger button

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, fireEvent, waitFor } from "@testing-library/react";
import type { PaneConfig } from "../../types/dashboard";
import { useAuthStore, type AuthUser } from "../../store/auth-store";

const { mockAuthFetch } = vi.hoisted(() => ({ mockAuthFetch: vi.fn() }));

vi.mock("../../lib/auth-fetch", () => ({
  authFetch: mockAuthFetch,
}));

import { TriggerButtonPane } from "./TriggerButtonPane";

const admin: AuthUser = { id: "1", username: "alex", role: "admin", groupId: null };
const operator: AuthUser = { ...admin, role: "user", groupId: "operators" };

describe("TriggerButtonPane", () => {
  beforeEach(() => {
    useAuthStore.setState({ user: admin });
    mockAuthFetch.mockReset();
    mockAuthFetch.mockImplementation(async (url: string) => ({
      ok: true, json: async () => ({ success: true, trigger: decodeURIComponent(url.split("/").at(-1)!) }),
    }));
  });

  afterEach(() => {
    act(() => useAuthStore.setState(useAuthStore.getInitialState(), true));
    vi.useRealTimers();
  });

  it.each([operator, null])("explains the disabled trigger without sending a request for %j", user => {
    useAuthStore.setState({ user });
    render(<TriggerButtonPane config={{ triggerName: "night-mode", label: "Night mode" }} />);
    const button = screen.getByRole("button", { name: "Night mode" });
    expect(button).toBeDisabled();
    expect(screen.getByText("Only administrators can fire this trigger.")).toBeVisible();
    expect(button).toHaveAccessibleDescription("Only administrators can fire this trigger.");
    fireEvent.click(button);
    expect(mockAuthFetch).not.toHaveBeenCalled();
  });

  it("responds to role changes while the pane stays mounted", () => {
    render(<TriggerButtonPane config={{ triggerName: "night-mode" }} />);
    const button = screen.getByRole("button");
    expect(button).toBeEnabled();
    act(() => useAuthStore.setState({ user: operator }));
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(mockAuthFetch).not.toHaveBeenCalled();
    act(() => useAuthStore.setState({ user: admin }));
    expect(button).toBeEnabled();
    expect(screen.queryByText(/Only administrators/)).toBeNull();
  });

  it("uses the default trigger name when none is configured", () => {
    render(<TriggerButtonPane config={{} as PaneConfig} />);
    expect(screen.getByText("my-trigger")).toBeInTheDocument();
    expect(screen.getByText("service/trigger/my-trigger")).toBeInTheDocument();
  });

  it("renders the configured label and trigger path", () => {
    const config: PaneConfig = { triggerName: "lights-on", label: "Lights On" };
    render(<TriggerButtonPane config={config} />);
    expect(screen.getByRole("button", { name: /Lights On/ })).toBeInTheDocument();
    expect(screen.getByText("service/trigger/lights-on")).toBeInTheDocument();
  });

  it("fires the trigger with the configured payload on click", async () => {
    const config: PaneConfig = { triggerName: "night-mode", payload: { level: 10 } };
    render(<TriggerButtonPane config={config} />);

    fireEvent.click(screen.getByRole("button"));

    await waitFor(() => expect(mockAuthFetch).toHaveBeenCalledTimes(1));
    const [url, init] = mockAuthFetch.mock.calls[0];
    expect(url).toContain("/api/automations/trigger/night-mode");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ level: 10 }));

    // The "last fired" timestamp appears after the request resolves
    expect(await screen.findByText(/Last fired/)).toBeInTheDocument();
  });

  it("sends an empty payload object when none is configured", async () => {
    render(<TriggerButtonPane config={{ triggerName: "ping" } as PaneConfig} />);
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(mockAuthFetch).toHaveBeenCalled());
    const [, init] = mockAuthFetch.mock.calls[0];
    expect(init.body).toBe(JSON.stringify({}));
  });

  it.each([403, 503, 200])("does not claim success on an unconfirmed trigger (%i)", async (status) => {
    mockAuthFetch.mockResolvedValueOnce({ ok: status === 200, status, json: async () => ({ success: false }) });
    render(<TriggerButtonPane config={{ triggerName: "ping" }} />);
    await act(async () => { fireEvent.click(screen.getByRole("button")); });
    expect(screen.queryByText(/Last fired/)).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(/trigger/i);
    expect(mockAuthFetch).toHaveBeenCalledTimes(1);
  });

  it.each(["study?zone=east", "gate#2", "floor/1", "shed%20door", "café light"])(
    "sends %s as one literal trigger name", async triggerName => {
      mockAuthFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, trigger: triggerName }) });
      render(<TriggerButtonPane config={{ triggerName }} />);
      await act(async () => { fireEvent.click(screen.getByRole("button")); });
      expect(mockAuthFetch).toHaveBeenCalledOnce();
      const url = new URL(mockAuthFetch.mock.calls[0][0], window.location.href);
      expect(url.search).toBe("");
      expect(url.hash).toBe("");
      expect(url.pathname.split("/").slice(-2, -1)).toEqual(["trigger"]);
      expect(decodeURIComponent(url.pathname.split("/").at(-1)!)).toBe(triggerName);
      expect(screen.getByText(/Last fired/)).toBeInTheDocument();
    },
  );

  it.each(["study", undefined])("does not accept a receipt for %s", async trigger => {
    mockAuthFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, trigger }) });
    render(<TriggerButtonPane config={{ triggerName: "study?zone=east" }} />);
    await act(async () => { fireEvent.click(screen.getByRole("button")); });
    expect(screen.queryByText(/Last fired/)).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(/could not confirm/i);
    expect(mockAuthFetch).toHaveBeenCalledOnce();
  });

  it.each([".", "..", " ", "", null, 12, "\ud800"])("does not send an invalid name (%j)", triggerName => {
    render(<TriggerButtonPane config={{ triggerName }} />);
    expect(screen.getByRole("alert")).toHaveTextContent(/trigger name/i);
    expect(screen.queryByRole("button")).toBeNull();
    expect(mockAuthFetch).not.toHaveBeenCalled();
  });

  it("keeps a previous trigger's receipt and cooldown separate from a pending trigger", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    mockAuthFetch.mockReturnValueOnce(new Promise((resolve) => {
      finish = () => resolve({ ok: true, json: async () => ({ success: true, trigger: "first" }) });
    })).mockReturnValueOnce(new Promise(() => {}));
    const { rerender } = render(<TriggerButtonPane config={{ triggerName: "first" }} />);
    fireEvent.click(screen.getByRole("button"));
    rerender(<TriggerButtonPane config={{ triggerName: "second" }} />);
    fireEvent.click(screen.getByRole("button"));
    fireEvent.click(screen.getByRole("button"));
    await act(async () => { finish(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(screen.queryByText(/Last fired/)).toBeNull();
    expect(mockAuthFetch).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button")).toBeDisabled();
  });
});

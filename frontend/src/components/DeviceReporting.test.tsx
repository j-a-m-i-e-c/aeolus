import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authFetch } from "../lib/auth-fetch";
import { useAuthStore } from "../store/auth-store";
import { useDeviceStore, type Device } from "../store/device-store";
import { CommandPalette } from "./CommandPalette";
import { TabViewContext } from "./tabs/tab-view";
import { DeviceDetail } from "./DeviceDetail";
import { ReportAge } from "./ReportAge";
import { SensorPanel } from "./SensorPanel";

vi.mock("../lib/auth-fetch", () => ({ authFetch: vi.fn() }));

const request = vi.mocked(authFetch);
const now = Date.UTC(2026, 11, 27);
const sensor: Device = {
  id: "tank", name: "Tank", type: "sensor", capabilities: [], integration: "kasa",
  state: { percent: 70 }, lastSeen: now,
};
const store = useDeviceStore.getState;
function details(fields: Partial<Device> = {}) {
  store().setDevices({ tank: { ...sensor, ...fields } });
  return render(<DeviceDetail deviceId="tank" onClose={vi.fn()} />);
}
function edit(value: string) {
  fireEvent.click(screen.getByRole("button", { name: "Edit timeout" }));
  const input = screen.getByRole("spinbutton", { name: "Timeout (seconds)" });
  fireEvent.change(input, { target: { value } });
  return screen.getByRole("button", { name: "Save timeout" });
}
function saved(seconds: number | null) {
  return Response.json({ deviceId: sensor.id, reportTimeoutSeconds: seconds });
}

beforeEach(() => {
  request.mockReset();
  useAuthStore.setState({ user: { id: "a", username: "owner", role: "admin", groupId: null } });
  useDeviceStore.setState({ devices: {}, wsConnected: true, snapshotReady: true });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useAuthStore.setState({ user: null });
  useDeviceStore.setState({ devices: {}, wsConnected: false, snapshotReady: false });
});

describe("live report age", () => {
  it("keeps the site timeout editor out of a tab and device actions out of a read-only view", () => {
    useDeviceStore.setState({ devices: { tank: { ...sensor, type: "switch" } } });
    render(<TabViewContext.Provider value={{ tabId: "water", name: "Water" }}>
      <DeviceDetail deviceId="tank" readOnly onClose={vi.fn()} />
    </TabViewContext.Provider>);
    expect(screen.getByText(/open System and search/)).toBeInTheDocument();
    expect(screen.queryByText("Edit timeout")).toBeNull();
    expect(screen.queryByText("Turn On")).toBeNull();
  });

  it("shares one clock, crosses the timeout at equality, and resumes without new readings", () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const tank = { ...sensor, lastReportAt: now - 1000, reportTimeoutSeconds: 2 };
    const view = render(<><ReportAge device={tank} /><ReportAge device={{ ...tank, reportTimeoutSeconds: undefined }} /></>);
    expect(vi.getTimerCount()).toBe(1);
    expect(screen.getAllByText("Last live report 1s ago")).toHaveLength(2);
    expect(screen.getAllByText("Reporting")).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getAllByText("Overdue")).toHaveLength(1);
    expect(screen.getAllByText("Last live report 2s ago")).toHaveLength(2);
    for (const [seconds, label] of [[60, "1m"], [3600, "1h"], [86400, "1d"]] as const) {
      act(() => {
        vi.setSystemTime(now + seconds * 1000);
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(screen.getAllByText(`Last live report ${label} ago`)).toHaveLength(2);
    }
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows only live report age in sensor and search results even after a recent registry update", () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    store().setDevices({ tank: { ...sensor, lastReportAt: now - 40_000, reportTimeoutSeconds: 30 } });
    render(<><SensorPanel /><CommandPalette onSelectDevice={vi.fn()} /></>);
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const option = screen.getByRole("option", { name: "Tank, sensor · tank" });
    expect(option).toHaveAccessibleDescription(/Last live report 40s ago.*Overdue/);
    expect(screen.getAllByText("Overdue")).toHaveLength(2);
    act(() => store().updateDevice("tank", { percent: 72 }, { lastReportAt: now }));
    expect(screen.getAllByText("Reporting")).toHaveLength(2);
    expect(option).toHaveAccessibleDescription(/Last live report 0s ago.*Reporting/);
  });

  it("keeps a remote sample's stale warning separate from a recent successful fetch", () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    details({ integration: "aeolus-remote", lastReportAt: now, reportTimeoutSeconds: 30,
      state: { fetchedAt: now, sourceTime: now - 90_000, staleAfterMs: 10_000, data: 13, stale: true } });
    expect(screen.getByText("Reporting")).toBeInTheDocument();
    expect(screen.getByText("Last successful fetch 0s ago")).toBeInTheDocument();
    expect(screen.getByText("Stale")).toBeInTheDocument();
    expect(screen.getByText(/older measurements/)).toBeInTheDocument();
  });
});

describe("reporting timeout", () => {
  it("shows the configured timeout to non-admins without editing controls or inferred reports", () => {
    useAuthStore.setState({ user: { id: "u", username: "reader", role: "user", groupId: null } });
    details({ reportTimeoutSeconds: 1 });
    expect(screen.getByRole("region", { name: "Live reports" })).toHaveTextContent("No report yet");
    expect(screen.getByText("Timeout 1 second")).toBeInTheDocument();
    expect(screen.queryByText(/Edit timeout|^Reporting$|^Overdue$/)).toBeNull();
  });

  it("starts off, validates whole seconds, enables and disables without changing the reading", async () => {
    details({ lastReportAt: now - 10_000 });
    expect(screen.getByText("Timeout off")).toBeInTheDocument();
    expect(screen.queryByText(/Reporting|Overdue/)).toBeNull();
    const button = edit("0");
    const input = screen.getByRole("spinbutton");
    for (const value of ["0", "-1", "1.5", "31536001", ""]) {
      fireEvent.change(input, { target: { value } });
      expect(button).toBeDisabled();
    }
    fireEvent.change(input, { target: { value: "31536000" } });
    expect(button).toBeEnabled();
    fireEvent.change(input, { target: { value: "1" } });
    request.mockResolvedValueOnce(saved(1)).mockResolvedValueOnce(saved(null));
    fireEvent.click(button);
    fireEvent.click(button);
    expect(await screen.findByText("Timeout 1 second")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Edit timeout"));
    expect(screen.getByRole("spinbutton")).toHaveValue(1);
    fireEvent.click(screen.getByText("Turn off timeout"));
    expect(await screen.findByText("Timeout off")).toBeInTheDocument();
    expect(request.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { timeoutSeconds: 1, expectedTimeoutSeconds: null },
      { timeoutSeconds: null, expectedTimeoutSeconds: 1 },
    ]);
    expect(store().devices.tank).toEqual({ ...sensor, lastReportAt: now - 10_000 });
  });

  it("refreshes only the timeout on conflict and requires a fresh edit", async () => {
    details({ reportTimeoutSeconds: 15 });
    request.mockResolvedValueOnce(Response.json({}, { status: 409 })).mockResolvedValueOnce(
      Response.json({ ...sensor, state: { percent: 55 }, reportTimeoutSeconds: 45 }),
    );
    fireEvent.click(edit("30"));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Review the current setting/);
    expect(request).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("spinbutton")).toBeNull();
    expect(store().devices.tank).toEqual({ ...sensor, reportTimeoutSeconds: 45 });
    request.mockResolvedValueOnce(saved(60));
    fireEvent.click(edit("60"));
    expect(await screen.findByText("Timeout 60 seconds")).toBeInTheDocument();
    expect(JSON.parse(String(request.mock.calls[2][1]?.body))).toEqual({ timeoutSeconds: 60, expectedTimeoutSeconds: 45 });
  });

  it("guards an edit against concurrent socket changes and ignores late HTTP responses", async () => {
    details({ reportTimeoutSeconds: 15 });
    const button = edit("30");
    act(() => store().setReportTimeout("tank", 45));
    expect(button).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent(/changed elsewhere/);
    fireEvent.click(screen.getByText("Cancel"));
    expect(request).not.toHaveBeenCalled();

    let reply!: (value: Response) => void;
    request.mockReturnValueOnce(new Promise(resolve => { reply = resolve; }));
    fireEvent.click(edit("30"));
    act(() => store().setReportTimeout("tank", 90));
    await act(async () => { reply(saved(30)); });
    expect(screen.getByText("Timeout 90 seconds")).toBeInTheDocument();
  });

  it.each([403, 409, 500])("explains a %i error without assuming the setting was saved", async status => {
    details();
    request.mockResolvedValueOnce(Response.json({ error: "internal error" }, { status }))
      .mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(edit("20"));
    const warning = await screen.findByRole("alert");
    expect(warning).toHaveTextContent(status === 403 ? /Sign in as an admin/ : /reload the page/i);
    expect(warning).not.toHaveTextContent("internal error");
    expect(screen.getByText("Timeout off")).toBeInTheDocument();
  });
});

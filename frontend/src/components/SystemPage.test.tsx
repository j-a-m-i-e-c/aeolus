// frontend/src/components/SystemPage.test.tsx — Host diagnostics page render + error paths

import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { HealthStatus } from "../store/device-store";

const { mockState, mockAuthFetch } = vi.hoisted(() => ({
  mockState: { health: null as HealthStatus | null },
  mockAuthFetch: vi.fn(),
}));

vi.mock("../store/device-store", () => ({
  useDeviceStore: (selector: (s: typeof mockState) => unknown) => selector(mockState),
}));

vi.mock("../lib/auth-fetch", () => ({
  authFetch: mockAuthFetch,
}));

import { SystemPage } from "./SystemPage";
import { useAuthStore } from "../store/auth-store";

const SYSTEM_INFO = {
  hostname: "aeolus-host",
  platform: "linux",
  arch: "x64",
  nodeVersion: "v22.0.0",
  cpuModel: "Test CPU",
  cpuCores: 4,
  cpuTemp: 45,
  loadAvg: { "1m": 0.5, "5m": 0.4, "15m": 0.3 },
  memory: { total: 100, used: 40, free: 60, usagePercent: 40 },
  disk: { total: 200, used: 50, free: 150, usagePercent: 25 },
  network: [{ name: "eth0", address: "192.168.1.10" }],
  uptime: 90000,
};

const VERSION_INFO = {
  version: "1.2.3",
  commit: "abc1234",
  buildDate: "unknown",
};

function jsonResponse(data: unknown, ok = true, status = 200) {
  return Promise.resolve({ ok, status, json: async () => data });
}

describe("SystemPage", () => {
  beforeEach(() => {
    mockState.health = null;
    mockAuthFetch.mockReset();
    // Host diagnostics + logs are admin-only; default the viewer to an admin so
    // the diagnostics-path tests exercise the full render.
    useAuthStore.setState({
      user: { id: "a", username: "admin", role: "admin", groupId: null },
    });
  });

  function routeAuthFetch(
    systemResponse = () => jsonResponse(SYSTEM_INFO),
    logsResponse: (url: string) => ReturnType<typeof jsonResponse> = () => jsonResponse([]),
  ) {
    mockAuthFetch.mockImplementation((url: string, options?: RequestInit) => {
      if (url.includes("/api/system/version/check") && options?.method === "POST") {
        return jsonResponse({ ...VERSION_INFO, latestVersion: "v1.2.3", updateAvailable: false, checkedAt: "now" });
      }
      if (url.includes("/api/system/version")) return jsonResponse(VERSION_INFO);
      if (url.includes("/api/system/logs")) return logsResponse(url);
      if (url.includes("/api/system/retention")) return jsonResponse({ executionHistoryDays: 7 });
      if (url.includes("/api/system")) return systemResponse();
      return jsonResponse({});
    });
  }

  it("keeps site controls and unselected sections out of a System Stats pane", async () => {
    routeAuthFetch();
    render(<SystemPage embedded showSections={["cpu"]} />);
    expect(await screen.findByText("Test CPU")).toBeInTheDocument();
    expect(screen.queryByText("aeolus-host")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Check releases" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Execution history")).not.toBeInTheDocument();
    expect(mockAuthFetch.mock.calls.some(([url]) => /logs|retention/.test(url))).toBe(false);
  });

  it("renders host information once the system data loads", async () => {
    routeAuthFetch();
    render(<SystemPage />);
    expect(await screen.findByText("aeolus-host")).toBeInTheDocument();
    expect(screen.getByText("v22.0.0")).toBeInTheDocument();
    expect(screen.getByText("192.168.1.10")).toBeInTheDocument();
    expect(await screen.findByLabelText("Execution history")).toHaveValue(7);
  });

  it("checks releases only on request and prevents a second check while waiting", async () => {
    routeAuthFetch();
    render(<SystemPage />);
    const check = await screen.findByRole("button", { name: "Check releases" });
    const checks = () => mockAuthFetch.mock.calls.filter(([url]) => url.endsWith("/api/system/version/check"));
    expect(checks()).toHaveLength(0);

    let finish!: (response: ReturnType<typeof jsonResponse>) => void;
    mockAuthFetch.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    fireEvent.click(check);
    expect(check).toBeDisabled();
    fireEvent.click(check);
    expect(checks()).toEqual([[expect.any(String), expect.objectContaining({ method: "POST" })]]);

    finish(jsonResponse({ ...VERSION_INFO, latestVersion: "v1.3.0", updateAvailable: true }));
    expect(await screen.findByText("Release v1.3.0 available")).toBeInTheDocument();
    expect(check).toBeEnabled();
  });

  it("shows the error state when the system request fails", async () => {
    routeAuthFetch(() => jsonResponse({}, false, 500));
    render(<SystemPage />);
    expect(await screen.findByText("System Information Unavailable")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it.each([true, false])("applies slow refreshes that outlast the interval (success %s)", async (ok) => {
    vi.useFakeTimers();
    try {
      const slow = () => new Promise<Awaited<ReturnType<typeof jsonResponse>>>(resolve => {
        setTimeout(() => resolve(jsonResponse(SYSTEM_INFO, ok, ok ? 200 : 503)), 35_000);
      });
      routeAuthFetch(ok ? slow : undefined);
      await act(async () => { render(<SystemPage />); });
      routeAuthFetch(slow);
      await act(async () => { await vi.advanceTimersByTimeAsync(66_000); });
      expect(screen.getByText("45°C")).toBeInTheDocument();
      if (!ok) expect(screen.getByRole("status")).toHaveTextContent(/stale/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a failed refresh that arrived after a newer success", async () => {
    vi.useFakeTimers();
    try {
      let finish!: (response: Awaited<ReturnType<typeof jsonResponse>>) => void;
      routeAuthFetch(() => new Promise(resolve => { finish = resolve; }));
      await act(async () => { render(<SystemPage />); });
      routeAuthFetch(() => jsonResponse(SYSTEM_INFO));
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      await act(async () => finish(await jsonResponse({}, false, 503)));
      expect(screen.getByText("45°C")).toBeInTheDocument();
      expect(screen.queryByText(/stale/i)).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks previous readings as stale after a failed refresh and clears the warning on recovery", async () => {
    vi.useFakeTimers();
    try {
      routeAuthFetch();
      await act(async () => { render(<SystemPage />); });
      expect(screen.getByText("45°C")).toBeInTheDocument();

      routeAuthFetch(() => jsonResponse({}, false, 503));
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(screen.getByText("45°C")).toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent(/stale/i);

      routeAuthFetch(() => jsonResponse({ ...SYSTEM_INFO, cpuTemp: 52 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(screen.queryByText(/stale/i)).not.toBeInTheDocument();
      expect(screen.getByText("52°C")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("Application logs", () => {
    const entry = (msg: string) => ({
      level: 50, levelLabel: "error", msg, time: "2026-04-01T12:00:00Z",
    });

    it("ignores an unfiltered response arriving after the selected level has loaded", async () => {
      let finish!: (response: Awaited<ReturnType<typeof jsonResponse>>) => void;
      routeAuthFetch(undefined, url => new URL(url).searchParams.get("level") === "error"
        ? jsonResponse([entry("Filtered result")])
        : new Promise(resolve => { finish = resolve; }));
      render(<SystemPage />);
      fireEvent.change(await screen.findByRole("combobox", { name: "Log level" }), { target: { value: "error" } });
      expect(await screen.findByText("Filtered result")).toBeInTheDocument();

      await act(async () => finish(await jsonResponse([entry("Earlier result")])));
      expect(screen.getByText("Filtered result")).toBeInTheDocument();
      expect(screen.queryByText("Earlier result")).not.toBeInTheDocument();
    });

    it.each([true, false])("keeps a manual refresh ahead of a late poll (poll success %s)", async ok => {
      vi.useFakeTimers();
      try {
        routeAuthFetch();
        await act(async () => { render(<SystemPage />); });
        let finish!: (response: Awaited<ReturnType<typeof jsonResponse>>) => void;
        routeAuthFetch(undefined, () => new Promise(resolve => { finish = resolve; }));
        await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
        routeAuthFetch(undefined, () => jsonResponse([entry("Latest result")]));
        await act(async () => { fireEvent.click(screen.getByTitle("Refresh")); });
        await act(async () => finish(await jsonResponse([entry("Old result")], ok, ok ? 200 : 503)));
        expect(screen.getByText("Latest result")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      { body: {} },
      { body: [null] },
      { body: [{ ...entry("Bad message"), msg: {} }] },
    ])("reports malformed log data as a failed read ($body)", async ({ body }) => {
      routeAuthFetch(undefined, () => jsonResponse(body));
      render(<SystemPage />);
      expect(await screen.findByRole("alert")).toHaveTextContent(/could not load logs/i);
      expect(screen.queryByText("No logs")).not.toBeInTheDocument();
    });

    it("displays slow logs even if the next poll has already started", async () => {
      vi.useFakeTimers();
      try {
        routeAuthFetch(undefined, () => new Promise(resolve => {
          setTimeout(() => resolve(jsonResponse([entry("Slow result")])), 12_000);
        }));
        await act(async () => { render(<SystemPage />); });
        await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
        expect(screen.getByText("Slow result")).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it("clears previous lines and warnings on a filter change and distinguishes a failed read from an empty log", async () => {
      routeAuthFetch(undefined, () => jsonResponse([entry("Original result")]));
      render(<SystemPage />);
      expect(await screen.findByText("Original result")).toBeInTheDocument();
      routeAuthFetch(undefined, () => Promise.reject(new Error("offline")));
      fireEvent.click(screen.getByTitle("Refresh"));
      expect(await screen.findByRole("alert")).toHaveTextContent(/stale/i);
      expect(screen.getByText("Original result")).toBeInTheDocument();

      let finish!: (response: Awaited<ReturnType<typeof jsonResponse>>) => void;
      routeAuthFetch(undefined, () => new Promise(resolve => { finish = resolve; }));
      fireEvent.change(screen.getByRole("combobox", { name: "Log level" }), { target: { value: "warn" } });
      expect(screen.queryByText("Original result")).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByText(/Loading logs/i)).toBeInTheDocument();
      await act(async () => finish(await jsonResponse({}, false, 503)));
      expect(screen.getByRole("alert")).toHaveTextContent(/could not load logs/i);
      expect(screen.queryByText("No logs")).not.toBeInTheDocument();

      routeAuthFetch();
      fireEvent.click(screen.getByTitle("Refresh"));
      expect(await screen.findByText("No logs")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  it("renders the health summary when health data is present", async () => {
    mockState.health = {
      mqtt: "connected",
      deviceCount: 7,
      ruleCount: 4,
      uptime: 3600,
      timestamp: "t",
    };
    routeAuthFetch();
    render(<SystemPage />);
    expect(await screen.findByText("aeolus-host")).toBeInTheDocument();
    expect(screen.getByText("7")).toBeInTheDocument();
    expect(screen.getByText("4")).toBeInTheDocument();
    // MQTT status label from health summary
    expect(screen.getByText("connected")).toBeInTheDocument();
  });

  it("for a non-admin, shows health but not host diagnostics, and never requests /api/system", async () => {
    useAuthStore.setState({
      user: { id: "u", username: "bob", role: "user", groupId: "g1" },
    });
    mockState.health = {
      mqtt: "connected",
      deviceCount: 7,
      ruleCount: 4,
      uptime: 3600,
      timestamp: "t",
    };
    routeAuthFetch();
    render(<SystemPage />);

    // Health summary renders...
    expect(await screen.findByText("7")).toBeInTheDocument();
    expect(screen.getByText("connected")).toBeInTheDocument();
    // ...but host diagnostics do not, and no error page appears.
    expect(screen.queryByText("aeolus-host")).not.toBeInTheDocument();
    expect(screen.queryByText("System Information Unavailable")).not.toBeInTheDocument();
    expect(screen.queryByText("Application Logs")).not.toBeInTheDocument();
    expect(screen.queryByText("History retention")).not.toBeInTheDocument();
    expect(await screen.findByText(VERSION_INFO.commit)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Check releases" })).not.toBeInTheDocument();

    // The admin-only diagnostics/logs endpoints are never called.
    const calledUrls = mockAuthFetch.mock.calls.map((c) => c[0] as string);
    expect(calledUrls.some((u) => u.includes("/api/system/logs"))).toBe(false);
    expect(calledUrls.some((u) => u.includes("/api/system/retention"))).toBe(false);
    expect(calledUrls.some((u) => /\/api\/system(\?|$)/.test(u))).toBe(false);
  });
});

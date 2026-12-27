// frontend/src/components/panes/ScheduleViewerPane.test.tsx — Cron schedule viewer

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import type { PaneConfig } from "../../types/dashboard";

const { mockAuthFetch } = vi.hoisted(() => ({ mockAuthFetch: vi.fn() }));
vi.mock("../../lib/auth-fetch", () => ({ authFetch: mockAuthFetch }));
const env = vi.hoisted(() => ({ API_URL: "http://test.local:3001", PUBLIC_DEMO: false }));
vi.mock("../../lib/env", () => env);

vi.mock("../packages/ActivationDialog", () => ({
  ActivationDialog: ({ automationId, onClose }: { automationId: string; onClose: () => void }) =>
    <button onClick={onClose}>Review {automationId}</button>,
}));

import { useAuthStore } from "../../store/auth-store";
import { usePermissionsStore } from "../../store/permissions-store";
import { TabViewContext } from "../tabs/tab-view";
import { ScheduleViewerPane } from "./ScheduleViewerPane";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

const rule = {
  source: "ui", revision: 1, ruleType: "script", authoredUnrestricted: false, hasCondition: false, topic: "",
};
const AUTOMATIONS = [
  { ...rule, id: "a1", name: "Hourly Report", triggerType: "cron", cronExpression: "0 * * * *", enabled: true },
  { ...rule, id: "a2", name: "Nightly Backup", triggerType: "cron", cronExpression: "0 2 * * *", enabled: false },
  { ...rule, id: "a3", name: "MQTT Rule", triggerType: "mqtt", cronExpression: null, enabled: true },
];

describe("ScheduleViewerPane", () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
  });

  afterEach(() => { vi.useRealTimers(); });

  it("only requests selected cron histories and retires pending reads as the tab selection changes", async () => {
    const schedules = (projectIds: string[]) => (
      <TabViewContext.Provider value={{ tabId: "water", name: "Water",
        resources: { projectIds, deviceIds: [], homeProjectIds: [], collections: [], warnings: [] } }}>
        <ScheduleViewerPane config={{}} />
      </TabViewContext.Provider>
    );
    mockAuthFetch.mockImplementation(async (url: string) =>
      url.includes("/history") ? new Promise(() => {}) : jsonResponse(AUTOMATIONS));
    const page = render(schedules(["a2", "a3"]));
    expect(await screen.findByText("Nightly Backup")).toBeInTheDocument();
    expect(screen.queryByText("Hourly Report")).toBeNull();
    expect(screen.queryByText("MQTT Rule")).toBeNull();
    const histories = () => mockAuthFetch.mock.calls.filter(([url]) => url.includes("/history"));
    expect(histories()).toHaveLength(1);
    expect(histories()[0][0]).toContain("ruleId=a2&limit=1");
    page.rerender(schedules([]));
    expect(histories()[0][1].signal.aborted).toBe(true);
    expect(screen.queryByText("Nightly Backup")).toBeNull();
    expect(screen.getByText("No scheduled projects in this tab.")).toBeInTheDocument();
    expect(mockAuthFetch).toHaveBeenCalledTimes(2);
    page.rerender(schedules(["a1"]));
    expect(await screen.findByText("Hourly Report")).toBeInTheDocument();
    expect(histories()).toHaveLength(2);
    expect(histories()[1][0]).toContain("ruleId=a1&limit=1");
  });

  it.each([
    ["read", false, false], ["write", true, false], ["write", false, true],
  ] as const)("shows history without a toggle for %s, demo %s, unrestricted %s", async (permission, demo, unrestricted) => {
    const auth = useAuthStore.getState();
    const permissions = usePermissionsStore.getState();
    env.PUBLIC_DEMO = demo;
    try {
      useAuthStore.setState({ user: { id: "member", username: "alice", role: "user", groupId: "g1" } });
      usePermissionsStore.setState({ loaded: true, accessibleTabs: [{ tabId: "water", permission }] });
      mockAuthFetch.mockImplementation(async (url: string) => url.includes("/history")
        ? jsonResponse([{ timestamp: 1000 }])
        : jsonResponse([{ ...AUTOMATIONS[0], authoredUnrestricted: unrestricted }]));
      const page = render(
        <TabViewContext.Provider value={{ tabId: "water", name: "Water" }}>
          <ScheduleViewerPane config={{}} />
        </TabViewContext.Provider>,
      );
      expect(await screen.findByText(/Last fired/)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Disable" })).toBeNull();
      page.unmount();
    } finally {
      env.PUBLIC_DEMO = false;
      useAuthStore.setState(auth);
      usePermissionsStore.setState(permissions);
    }
  });

  it("shows schedules without waiting for history and does not lose other rows on a partial read", async () => {
    mockAuthFetch.mockImplementation(async (url: string) => {
      if (!url.includes("/history")) return jsonResponse(AUTOMATIONS);
      if (url.includes("a1")) return new Promise(() => {});
      return jsonResponse([{ timestamp: 1000 }]);
    });
    await act(async () => { render(<ScheduleViewerPane config={{}} />); });
    expect(screen.getByText("Hourly Report")).toBeInTheDocument();
    expect(screen.getByText(/Last fired/)).toHaveTextContent(new Date(1000).toLocaleString());
    expect(mockAuthFetch).toHaveBeenCalledTimes(3);
  });

  it("discards older list replies and history, including when abort is ignored", async () => {
    vi.useFakeTimers();
    let finishList!: (value: Response) => void;
    let finishHistory!: (value: Response) => void;
    const oldList = new Promise<Response>(resolve => { finishList = resolve; });
    const oldHistory = new Promise<Response>(resolve => { finishHistory = resolve; });
    const current = { ...AUTOMATIONS[0], name: "Latest", enabled: false };
    let lists = 0;
    let histories = 0;
    mockAuthFetch.mockImplementation(async (url: string) => {
      if (url.includes("/history")) return ++histories === 1 ? oldHistory : jsonResponse([{ timestamp: 90000 }]);
      if (++lists === 1) return jsonResponse([AUTOMATIONS[0]]);
      if (lists === 2) return oldList;
      return jsonResponse([current]);
    });
    const view = render(<ScheduleViewerPane config={{}} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(screen.getByText("Latest")).toBeInTheDocument();
    await act(async () => {
      finishList(jsonResponse([AUTOMATIONS[0]]));
      finishHistory(jsonResponse([{ timestamp: 1000 }]));
    });
    expect(screen.getByText("Latest")).toBeInTheDocument();
    expect(screen.getByText(/Last fired/)).toHaveTextContent(new Date(90000).toLocaleString());
    expect(histories).toBe(2);
    view.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(lists).toBe(3);
  });

  it("rejects a partial list before showing schedules or requesting history", async () => {
    mockAuthFetch.mockResolvedValueOnce(jsonResponse([AUTOMATIONS[0], { ...AUTOMATIONS[2], revision: null }]));
    render(<ScheduleViewerPane config={{}} />);
    expect(await screen.findByText("Failed to load schedules.")).toBeInTheDocument();
    expect(screen.queryByText("Hourly Report")).toBeNull();
    expect(mockAuthFetch).toHaveBeenCalledTimes(1);
  });

  it("ignores a poll started before a confirmed change", async () => {
    vi.useFakeTimers();
    let finish!: (value: Response) => void;
    let polls = 0;
    let enabled = true;
    mockAuthFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes("/history")) return jsonResponse([]);
      if (init?.method === "PATCH") {
        enabled = false;
        return jsonResponse({ success: true, enabled });
      }
      if (++polls === 2) return new Promise(resolve => { finish = resolve; });
      return jsonResponse([{ ...AUTOMATIONS[0], enabled }]);
    });
    await act(async () => { render(<ScheduleViewerPane config={{}} />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await act(async () => { fireEvent.click(screen.getByText("Disable")); });
    await act(async () => finish(jsonResponse([AUTOMATIONS[0]])));
    expect(screen.getByRole("button", { name: "Enable" })).toBeEnabled();
  });

  it.each(["offline", "forbidden", "wrong receipt"])("shows %s toggle failures and recovers only by GET", async failure => {
    let reads = 0;
    mockAuthFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes("/history")) return jsonResponse([]);
      if (init?.method === "PATCH") {
        if (failure === "offline") throw new Error("private reason");
        return jsonResponse({ success: true, enabled: true }, failure === "forbidden" ? 403 : 200);
      }
      if (++reads === 2) return jsonResponse([null]);
      return jsonResponse([AUTOMATIONS[0]]);
    });
    render(<ScheduleViewerPane config={{}} />);
    fireEvent.click(await screen.findByText("Disable"));
    await act(async () => {});
    expect(screen.getByText(/could not confirm|could not disable/i)).toBeInTheDocument();
    expect(screen.getByText("Disable")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /refresh schedules/i }));
    await waitFor(() => expect(screen.getByText("Disable")).toBeEnabled());
    expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(1);
    expect(reads).toBe(3);
  });

  it("blocks duplicate clicks before React commits pending state", async () => {
    let writes = 0;
    mockAuthFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes("/history")) return jsonResponse([]);
      if (init?.method === "PATCH") {
        if (++writes === 1) fireEvent.click(screen.getByText("Disable"));
        return jsonResponse({ success: true, enabled: false });
      }
      return jsonResponse([{ ...AUTOMATIONS[0], enabled: !writes }]);
    });
    render(<ScheduleViewerPane config={{}} />);
    fireEvent.click(await screen.findByText("Disable"));
    await act(async () => {});
    expect(writes).toBe(1);
    expect(screen.getByText("Enable")).toBeEnabled();
  });

  it("keeps package activation behind review even after a failed poll", async () => {
    vi.useFakeTimers();
    let reads = 0;
    mockAuthFetch.mockImplementation(async (url: string) => {
      if (url.includes("/history")) return jsonResponse([]);
      if (++reads === 2) return jsonResponse({}, 503);
      return jsonResponse([{ ...AUTOMATIONS[1], package: { installed: true } }]);
    });
    await act(async () => { render(<ScheduleViewerPane config={{}} />); });
    fireEvent.click(screen.getByText("Enable"));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(screen.getByText("Review a2")).toBeInTheDocument();
    expect(screen.getByText("Nightly Backup")).toBeInTheDocument();
    expect(mockAuthFetch.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
  });

  it("shows loading state initially", () => {
    mockAuthFetch.mockReturnValue(new Promise(() => {}));
    render(<ScheduleViewerPane config={{} as PaneConfig} />);
    expect(screen.getByText("Loading schedules…")).toBeInTheDocument();
  });

  it("renders only cron-triggered automations after fetch", async () => {
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.includes("/api/automations/history")) return Promise.resolve(jsonResponse([]));
      return Promise.resolve(jsonResponse(AUTOMATIONS));
    });
    render(<ScheduleViewerPane config={{} as PaneConfig} />);
    expect(await screen.findByText("Hourly Report")).toBeInTheDocument();
    expect(screen.getByText("Nightly Backup")).toBeInTheDocument();
    expect(screen.getByText("All schedules you can access")).toBeInTheDocument();
    // MQTT rule should be filtered out
    expect(screen.queryByText("MQTT Rule")).not.toBeInTheDocument();
  });

  it("shows empty state when no cron automations exist", async () => {
    mockAuthFetch.mockResolvedValue(jsonResponse([AUTOMATIONS[2]]));
    render(<ScheduleViewerPane config={{} as PaneConfig} />);
    expect(await screen.findByText("No scheduled automations.")).toBeInTheDocument();
  });

  it("shows error state when fetch fails", async () => {
    mockAuthFetch.mockRejectedValue(new Error("Network down"));
    render(<ScheduleViewerPane config={{} as PaneConfig} />);
    expect(await screen.findByText("Failed to load schedules.")).toBeInTheDocument();
    expect(screen.queryByText("Network down")).not.toBeInTheDocument();
  });

  it("filters by search text", async () => {
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.includes("/history")) return Promise.resolve(jsonResponse([]));
      return Promise.resolve(jsonResponse(AUTOMATIONS));
    });
    render(<ScheduleViewerPane config={{} as PaneConfig} />);
    await screen.findByText("Hourly Report");
    fireEvent.change(screen.getByPlaceholderText("Search by name…"), { target: { value: "Nightly" } });
    expect(screen.queryByText("Hourly Report")).not.toBeInTheDocument();
    expect(screen.getByText("Nightly Backup")).toBeInTheDocument();
  });

  it("filters by enabled/disabled pills", async () => {
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.includes("/history")) return Promise.resolve(jsonResponse([]));
      return Promise.resolve(jsonResponse(AUTOMATIONS));
    });
    render(<ScheduleViewerPane config={{} as PaneConfig} />);
    await screen.findByText("Hourly Report");
    fireEvent.click(screen.getByText("disabled"));
    expect(screen.queryByText("Hourly Report")).not.toBeInTheDocument();
    expect(screen.getByText("Nightly Backup")).toBeInTheDocument();
  });

  it("does not expose generic Fire Now controls", async () => {
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.includes("/history")) return Promise.resolve(jsonResponse([]));
      return Promise.resolve(jsonResponse(AUTOMATIONS));
    });
    render(<ScheduleViewerPane config={{} as PaneConfig} />);
    await screen.findByText("Hourly Report");
    expect(screen.queryByText("Fire Now")).not.toBeInTheDocument();
  });

  it("toggles an automation via PATCH", async () => {
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.includes("/history")) return Promise.resolve(jsonResponse([]));
      return Promise.resolve(jsonResponse(AUTOMATIONS));
    });
    render(<ScheduleViewerPane config={{} as PaneConfig} />);
    await screen.findByText("Hourly Report");
    // First "Disable" button corresponds to "Hourly Report" (enabled)
    fireEvent.click(screen.getAllByText("Disable")[0]);
    await waitFor(() =>
      expect(mockAuthFetch).toHaveBeenCalledWith(
        expect.stringContaining("/api/automations/a1/toggle"),
        expect.objectContaining({ method: "PATCH" }),
      ),
    );
  });
});

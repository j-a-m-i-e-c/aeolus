import { StrictMode } from "react";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDeviceStore, type HealthStatus } from "../store/device-store";
import { Layout } from "./Layout";
import { SystemPage } from "./SystemPage";
import { SystemHealth } from "./SystemHealth";
import { SystemStatsPane } from "./panes/SystemStatsPane";

vi.mock("../lib/pane-registry", () => ({ PANE_REGISTRY: {} }));

const healthy: HealthStatus = {
  mqtt: "connected", deviceCount: 27, ruleCount: 9, uptime: 5400, timestamp: "2026-12-24T10:00:30Z",
};
const earlier: HealthStatus = {
  mqtt: "disconnected", deviceCount: 2, ruleCount: 1, uptime: 5370, timestamp: "2026-12-24T10:00:00Z",
};

const pending: Array<{ signal?: AbortSignal | null; reply: (status?: HealthStatus) => void }> = [];

function shell(dashboard = true) {
  return <MemoryRouter><Layout>{dashboard
    ? <SystemPage />
    : <><SystemStatsPane config={{}} /><SystemHealth /></>}
  </Layout></MemoryRouter>;
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

describe("authenticated shell health", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    pending.length = 0;
    useDeviceStore.setState({ health: null });
    // Deliberately allow replies after abort, just like a pending body read.
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (!url.endsWith("/api/health")) return Promise.resolve(Response.json({}));
      return new Promise<Response>(resolve => pending.push({
        signal: init?.signal,
        reply: status => resolve(status ? Response.json(status) : new Response(null, { status: 503 })),
      }));
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("shares one immediate request across the sidebar, dashboard and subsequent system panes", async () => {
    const view = render(shell());
    await advance(0);
    expect(pending).toHaveLength(1);
    view.rerender(shell(false));
    await advance(29_999);
    expect(pending).toHaveLength(1);
    await act(async () => pending[0].reply(healthy));
    expect(screen.getByText("MQTT Connected")).toBeInTheDocument();
    expect(screen.getAllByText("27")).toHaveLength(2);
    await advance(1);
    expect(pending).toHaveLength(2);
  });

  it("starts only one request when Strict Mode replays the mount effect", async () => {
    render(<StrictMode>{shell()}</StrictMode>);
    await advance(0);
    expect(pending).toHaveLength(1);
    expect(pending[0].signal?.aborted).toBe(false);
  });

  it("aborts a stalled poll and ignores its older reply after the next success", async () => {
    render(shell());
    await advance(30_000);
    expect(pending[0].signal?.aborted).toBe(true);
    await act(async () => pending[1].reply(healthy));
    await act(async () => pending[0].reply(earlier));
    expect(useDeviceStore.getState().health).toEqual(healthy);
    expect(screen.getByText("MQTT Connected")).toBeInTheDocument();
    expect(screen.getByText("27")).toBeInTheDocument();
  });

  it("keeps the last reading on failure and recovers on the next tick", async () => {
    render(shell());
    await advance(0);
    await act(async () => pending[0].reply(earlier));
    await advance(30_000);
    await act(async () => pending[1].reply());
    expect(useDeviceStore.getState().health).toEqual(earlier);
    await advance(30_000);
    await act(async () => pending[2].reply(healthy));
    expect(useDeviceStore.getState().health).toEqual(healthy);
  });

  it("stops on unmount and excludes a late response from a remounted shell", async () => {
    const view = render(shell());
    await advance(0);
    view.unmount();
    expect(pending[0].signal?.aborted).toBe(true);
    await advance(60_000);
    expect(pending).toHaveLength(1);
    render(shell());
    await advance(0);
    await act(async () => pending[1].reply(healthy));
    await act(async () => pending[0].reply(earlier));
    expect(useDeviceStore.getState().health).toEqual(healthy);
  });
});

import { StrictMode } from "react";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDeviceStore, type HealthStatus } from "../store/device-store";
import { Layout } from "./Layout";
import { SystemPage } from "./SystemPage";
import { SystemHealth } from "./SystemHealth";
import { SystemStatsPane } from "./panes/SystemStatsPane";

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
    useDeviceStore.getState().setHealth(null);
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
    await advance(9_999);
    expect(pending).toHaveLength(1);
    await act(async () => pending[0].reply(healthy));
    expect(screen.getByText("MQTT Connected")).toBeInTheDocument();
    expect(screen.getAllByText("27")).toHaveLength(2);
    await advance(20_000);
    expect(pending).toHaveLength(1);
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

  it("distinguishes an initial failure from a confirmed MQTT disconnect", async () => {
    render(shell());
    await advance(0);
    expect(screen.getByText("Checking MQTT")).toBeInTheDocument();
    await act(async () => pending[0].reply());
    expect(screen.getByText("MQTT status unavailable")).toBeInTheDocument();
    expect(screen.getByText("System health unavailable")).toBeInTheDocument();
    expect(screen.queryByText("MQTT Disconnected")).toBeNull();
    await advance(30_000);
    await act(async () => pending[1].reply(earlier));
    expect(screen.getByText("MQTT Disconnected")).toBeInTheDocument();
    expect(screen.getByText("disconnected")).toBeInTheDocument();
    expect(screen.queryByText(/unavailable/i)).toBeNull();
  });

  it("marks the last sample on failure across health indicators and recovers on the next tick", async () => {
    render(shell(false));
    await advance(0);
    await act(async () => pending[0].reply(healthy));
    await advance(30_000);
    await act(async () => pending[1].reply());
    expect(useDeviceStore.getState().health).toEqual(healthy);
    expect(screen.queryByText("MQTT Connected")).toBeNull();
    expect(screen.queryByText("connected")).toBeNull();
    expect(screen.getByText("MQTT status unavailable")).toBeInTheDocument();
    expect(screen.getAllByText("System health unavailable")).toHaveLength(2);
    expect(screen.getAllByText("27")).toHaveLength(2);
    expect(screen.getAllByText(new Date(healthy.timestamp).toLocaleString())).toHaveLength(3);
    await advance(30_000);
    await act(async () => pending[2].reply(healthy));
    expect(screen.getByText("MQTT Connected")).toBeInTheDocument();
    expect(screen.getByText("connected")).toBeInTheDocument();
    expect(screen.queryByText(/unavailable/i)).toBeNull();
  });

  it("expires a stalled refresh without waiting for a reply or the next poll", async () => {
    render(shell());
    await advance(0);
    await act(async () => pending[0].reply(healthy));
    await advance(39_999);
    expect(screen.getByText("MQTT Connected")).toBeInTheDocument();
    await advance(1);
    expect(pending[1].signal?.aborted).toBe(true);
    expect(screen.getByText("MQTT status unavailable")).toBeInTheDocument();
    await act(async () => pending[1].reply(healthy));
    expect(screen.queryByText("MQTT Connected")).toBeNull();
    await advance(20_000);
    await act(async () => pending[2].reply(earlier));
    expect(screen.getByText("MQTT Disconnected")).toBeInTheDocument();
  });

  it("discards a previous shell's successful sample and pending timeout", async () => {
    const view = render(shell());
    await advance(0);
    await act(async () => pending[0].reply(healthy));
    await advance(30_000);
    view.unmount();
    expect(pending[1].signal?.aborted).toBe(true);
    render(shell());
    await advance(0);
    expect(screen.getByText("Checking MQTT")).toBeInTheDocument();
    await act(async () => pending[2].reply(healthy));
    await act(async () => pending[1].reply());
    await advance(10_000);
    expect(screen.getByText("MQTT Connected")).toBeInTheDocument();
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

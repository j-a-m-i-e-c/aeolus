import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDeviceStore, type Device } from "../store/device-store";
import { DeviceDetail } from "./DeviceDetail";
import { DeviceCard } from "./DeviceCard";
import { SensorPanel } from "./SensorPanel";
import { RemoteReading } from "./RemoteReading";

const now = Date.UTC(2026, 11, 23);
function sensor(state: Record<string, unknown> = {}): Device {
  return {
    id: "aeolus-remote-north", name: "North tank", type: "sensor", integration: "aeolus-remote",
    lastSeen: now, capabilities: [],
    state: {
      stale: false, fetchedAt: now, sourceTime: now - 9_000, staleAfterMs: 10_000,
      data: { percent: 62, pump: false, nested: { hidden: "unmapped" } },
      lastKnown: { data: { token: "old-reading" } }, ...state,
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  useDeviceStore.setState({ wsConnected: true, devices: {} });
});
afterEach(() => {
  vi.useRealTimers();
  useDeviceStore.setState({ wsConnected: false, devices: {} });
});

describe("remote reading", () => {
  it("expires from measurement time without another device update and cancels on unmount", () => {
    const view = render(<RemoteReading device={sensor()} />);
    expect(screen.getByText("Recent sample")).toBeInTheDocument();
    expect(screen.getByText("62")).toBeInTheDocument();
    expect(screen.getByText("false")).toBeInTheDocument();
    expect(screen.queryByText(/unmapped|old-reading/)).toBeNull();
    act(() => vi.advanceTimersByTime(1001));
    expect(screen.getByText("Stale")).toBeInTheDocument();
    expect(screen.getByText("Last reading only")).toBeInTheDocument();
    view.rerender(<RemoteReading device={sensor({ sourceTime: null, data: 0 })} />);
    expect(screen.getByText("Recent fetch")).toBeInTheDocument();
    expect(screen.getByText("Sample time unknown")).toBeInTheDocument();
    expect(screen.getByText("0")).toBeInTheDocument();
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("honours stale responses and distinguishes clock problems, disconnection and missing times", () => {
    const view = render(<RemoteReading device={sensor({ stale: true, staleReason: "source-clock-ahead" })} />);
    expect(screen.getByText(/publisher clock/)).toBeInTheDocument();
    view.rerender(<RemoteReading device={sensor({ stale: true, sourceTime: null, staleReason: "no-source-time" })} />);
    expect(screen.getByText(/Required sample time missing/)).toBeInTheDocument();
    view.rerender(<RemoteReading device={sensor({ staleAfterMs: undefined })} />);
    expect(screen.getByText("Age unknown")).toBeInTheDocument();
    act(() => useDeviceStore.setState({ wsConnected: false }));
    view.rerender(<RemoteReading device={sensor()} />);
    expect(screen.getByText("Updates paused")).toBeInTheDocument();
    act(() => {
      vi.setSystemTime(now + 60_000);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(screen.getByText("Stale")).toBeInTheDocument();
  });

  it("never falls back to withdrawn data or raw diagnostics in any dashboard view", () => {
    const device = sensor({ stale: true, httpStatus: 404, error: "internal-detail", data: null, fetchedAt: null });
    useDeviceStore.setState({ devices: { [device.id]: device } });
    render(<><SensorPanel /><DeviceCard device={device} /><DeviceDetail deviceId={device.id} onClose={vi.fn()} /></>);
    expect(screen.getAllByText("Unavailable")).toHaveLength(3);
    expect(screen.getAllByText(/Route unavailable or access withdrawn/)).toHaveLength(3);
    expect(screen.getAllByText(device.id)).toHaveLength(3);
    expect(document.body.textContent).not.toMatch(/internal-detail|old-reading|\[object Object\]|Current State/);
    expect(screen.queryByText(/Turn On|Turn Off/)).toBeNull();
  });

  it("keeps overlapping names separate and labels a failed fetch as historical", () => {
    const north = sensor({ stale: true, httpStatus: 503 });
    const south = { ...sensor({ data: { percent: 12 } }), id: "aeolus-remote-south" };
    useDeviceStore.setState({ devices: { [north.id]: north, [south.id]: south } });
    render(<SensorPanel />);
    expect(screen.getByText(north.id)).toBeInTheDocument();
    expect(screen.getByText(south.id)).toBeInTheDocument();
    expect(screen.getByText("Stale")).toBeInTheDocument();
    expect(screen.getByText("Recent sample")).toBeInTheDocument();
    expect(screen.getByText("12")).toBeInTheDocument();
  });
});

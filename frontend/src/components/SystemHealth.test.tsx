// frontend/src/components/SystemHealth.test.tsx — Health summary render

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import type { HealthStatus } from "../store/device-store";

const { mockState } = vi.hoisted(() => ({
  mockState: { health: null as HealthStatus | null },
}));

vi.mock("../store/device-store", () => ({
  useDeviceStore: (selector: (s: typeof mockState) => unknown) => selector(mockState),
}));

import { SystemHealth } from "./SystemHealth";

function health(overrides: Partial<HealthStatus> = {}): HealthStatus {
  return {
    mqtt: "connected",
    deviceCount: 5,
    ruleCount: 3,
    uptime: 3661, // 1h 1m
    timestamp: "2024-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("SystemHealth", () => {
  beforeEach(() => {
    mockState.health = null;
  });

  it("renders nothing while health is unknown", () => {
    const { container } = render(<SystemHealth />);
    expect(container.querySelector("h2")).toBeNull();
  });

  it("renders device, rule, and uptime figures when health is present", () => {
    mockState.health = health();
    render(<SystemHealth />);
    expect(screen.getByText("System Health")).toBeInTheDocument();
    expect(screen.getByText("5")).toBeInTheDocument();
    expect(screen.getByText("3")).toBeInTheDocument();
    expect(screen.getByText("1h 1m")).toBeInTheDocument();
  });

  it("formats sub-hour uptime without an hour segment", () => {
    mockState.health = health({ uptime: 120 });
    render(<SystemHealth />);
    expect(screen.getByText("2m")).toBeInTheDocument();
  });
});

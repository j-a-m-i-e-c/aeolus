// frontend/src/components/ToastContainer.test.tsx — operator-action toast policy

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import type { MotionProps } from "framer-motion";
import type { AutomationEvent } from "../store/device-store";

vi.mock("../lib/auth-fetch", () => ({ authFetch: vi.fn() }));

const deviceState = vi.hoisted(() => ({ automationEvents: [] as AutomationEvent[] }));

vi.mock("../store/device-store", () => ({
  useDeviceStore: (selector: (s: typeof deviceState) => unknown) => selector(deviceState),
}));

vi.mock("framer-motion", () => ({
  AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
  m: new Proxy(
    {},
    {
      get: () =>
        function MotionEl({
          children,
          initial: _i,
          animate: _a,
          exit: _e,
          transition: _t,
          ...rest
        }: React.HTMLAttributes<HTMLDivElement> & MotionProps) {
          return <div {...rest}>{children}</div>;
        },
    },
  ),
}));

function event(overrides: Partial<AutomationEvent> = {}): AutomationEvent {
  return {
    ruleId: "r1",
    ruleName: "Water Management",
    topic: "ui/r1/transfer-500",
    deviceId: "ui-r1",
    timestamp: 1_700_000_000_000,
    ...overrides,
  };
}

async function loadContainer() {
  vi.resetModules();
  const mod = await import("./ToastContainer");
  return mod.ToastContainer;
}

describe("ToastContainer", () => {
  beforeEach(() => {
    deviceState.automationEvents = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders nothing when there are no automation events", async () => {
    const ToastContainer = await loadContainer();
    const { container } = render(<ToastContainer />);
    expect(container.querySelectorAll("button").length).toBe(0);
  });

  it("keeps one dismissible warning for incomplete command history without changing the HTTP outcome", async () => {
    const ToastContainer = await loadContainer();
    const { authFetch } = await import("../lib/auth-fetch");
    const { sendAction } = await import("../lib/api-client");
    const body = { success: true, commandHistoryRecorded: false, commandId: "private-id" };
    const failure = { success: false, commandHistoryRecorded: false, error: "private-details" };
    vi.mocked(authFetch).mockReset()
      .mockResolvedValueOnce(Response.json(body))
      .mockResolvedValueOnce(Response.json(body))
      .mockResolvedValueOnce(Response.json(failure, { status: 504 }));
    vi.useFakeTimers();
    render(<ToastContainer />);

    await act(async () => {
      await expect(sendAction("pump", "on")).resolves.toEqual(body);
      await sendAction("pump", "on");
    });
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent(/check device state before retrying/i);
    expect(screen.getByRole("alert")).not.toHaveTextContent("private-id");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss history warning" }));
    expect(screen.queryByRole("alert")).toBeNull();

    await act(async () => {
      await expect(sendAction("pump", "on")).rejects.toMatchObject({ status: 504, message: "private-details" });
    });
    expect(screen.getByRole("alert")).not.toHaveTextContent("private-details");
    expect(authFetch).toHaveBeenCalledTimes(3);
  });

  it("ignores ordinary actions, non-boolean values and unrelated responses", async () => {
    const ToastContainer = await loadContainer();
    const { authFetch } = await import("../lib/auth-fetch");
    const { sendAction, fetchDevice } = await import("../lib/api-client");
    vi.mocked(authFetch).mockReset()
      .mockResolvedValueOnce(Response.json({ success: true }))
      .mockResolvedValueOnce(Response.json({ success: true, commandHistoryRecorded: "false" }))
      .mockResolvedValueOnce(Response.json({ commandHistoryRecorded: false }));
    render(<ToastContainer />);
    await act(async () => {
      await sendAction("pump", "on");
      await sendAction("pump", "off");
      await fetchDevice("pump");
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows one brief toast for a direct UI action", async () => {
    deviceState.automationEvents = [event()];
    const ToastContainer = await loadContainer();
    render(<ToastContainer />);
    expect(screen.getByText("Water Management")).toBeInTheDocument();
    expect(screen.getByText("transfer 500")).toBeInTheDocument();
  });

  it("does not toast telemetry-driven automation executions", async () => {
    deviceState.automationEvents = [event({ topic: "sensor/farm/header-tank", deviceId: "header-tank" })];
    const ToastContainer = await loadContainer();
    render(<ToastContainer />);
    expect(screen.queryByText("Water Management")).not.toBeInTheDocument();
  });

  it("does not toast automation-event fan-out executions", async () => {
    deviceState.automationEvents = [event({ topic: "aeolus/events/source/mine/summary/atmosphere", deviceId: "automation-event" })];
    const ToastContainer = await loadContainer();
    render(<ToastContainer />);
    expect(screen.queryByText("Water Management")).not.toBeInTheDocument();
  });

  it("dismisses the toast when its close button is clicked", async () => {
    deviceState.automationEvents = [event()];
    const ToastContainer = await loadContainer();
    render(<ToastContainer />);
    fireEvent.click(screen.getByRole("button"));
    expect(screen.queryByText("Water Management")).not.toBeInTheDocument();
  });

  it("auto-dismisses operator feedback after 2.5 seconds", async () => {
    deviceState.automationEvents = [event()];
    const ToastContainer = await loadContainer();
    vi.useFakeTimers();
    render(<ToastContainer />);
    expect(screen.getByText("Water Management")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(2500);
    });
    expect(screen.queryByText("Water Management")).not.toBeInTheDocument();
  });
});

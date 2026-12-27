// frontend/src/components/EventLog.test.tsx — Automation event log

import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";

const mockEvents = [
  { ruleId: "r1", timestamp: 1_000_000, ruleName: "Rule A", topic: "sensor/temp", deviceId: "d1" },
];
const mockClearEvents = vi.fn();

vi.mock("../store/device-store", () => ({
  useDeviceStore: (sel: (s: { automationEvents: typeof mockEvents; clearAutomationEvents: typeof mockClearEvents }) => unknown) =>
    sel({ automationEvents: mockEvents, clearAutomationEvents: mockClearEvents }),
}));

import { EventLog } from "./EventLog";
import { EventLogPane } from "./panes/EventLogPane";
import { TabViewContext } from "./tabs/tab-view";

describe("EventLog", () => {
  it("renders events with rule name, topic, and device", () => {
    render(<EventLog />);
    expect(screen.getByText("Rule A")).toBeInTheDocument();
    expect(screen.getByText("sensor/temp")).toBeInTheDocument();
    expect(screen.getByText("d1")).toBeInTheDocument();
    expect(screen.getByText(/all projects you can access/)).toBeInTheDocument();
  });

  it("shows event count badge", () => {
    render(<EventLog />);
    expect(screen.getByText("1")).toBeInTheDocument();
  });

  it("scopes events and counts by project, and hides entries only in the current pane", () => {
    const log = (tabId: string, projectIds: string[]) => (
      <TabViewContext.Provider value={{ tabId, name: tabId,
        resources: { projectIds, deviceIds: [], homeProjectIds: [], collections: [], warnings: [] } }}>
        <EventLogPane config={{}} />
      </TabViewContext.Provider>
    );
    mockClearEvents.mockClear();
    mockEvents.push({ ...mockEvents[0], ruleId: "r2", ruleName: "Rule B" });
    try {
      const page = render(log("water", ["r1"]));
      expect(screen.getByText("1")).toBeInTheDocument();
      expect(screen.getByText("Rule A")).toBeInTheDocument();
      expect(screen.queryByText("Rule B")).toBeNull();
      fireEvent.click(screen.getByTitle("Hide current events in this pane"));
      expect(mockClearEvents).not.toHaveBeenCalled();
      expect(screen.queryByText("Rule A")).toBeNull();
      mockEvents.push({ ...mockEvents[0], ruleName: "New event" });
      page.rerender(log("water", ["r1"]));
      expect(screen.getByText("New event")).toBeInTheDocument();
      expect(screen.queryByText("Rule A")).toBeNull();
      page.rerender(log("water", []));
      expect(screen.queryByText("New event")).toBeNull();
      page.rerender(log("overview", ["r1", "r2"]));
      expect(screen.getByText("Rule A")).toBeInTheDocument();
      expect(screen.getByText("Rule B")).toBeInTheDocument();
    } finally {
      mockEvents.splice(1);
    }
  });

  it("hides a legacy tab’s events locally without clearing the shared stream", () => {
    mockClearEvents.mockClear();
    const page = render(
      <TabViewContext.Provider value={{ tabId: "legacy", name: "Legacy" }}>
        <EventLogPane config={{}} />
      </TabViewContext.Provider>,
    );
    fireEvent.click(screen.getByTitle("Hide current events in this pane"));
    expect(screen.queryByText("Rule A")).toBeNull();
    expect(mockClearEvents).not.toHaveBeenCalled();
    page.rerender(<EventLog />);
    expect(screen.getByText("Rule A")).toBeInTheDocument();
  });

  it("collapses and expands the log", () => {
    render(<EventLog />);
    // Initially expanded - events visible
    expect(screen.getByText("Rule A")).toBeInTheDocument();
    // Click to collapse
    fireEvent.click(screen.getByText("Event Log"));
    expect(screen.queryByText("Rule A")).not.toBeInTheDocument();
    // Click to expand again
    fireEvent.click(screen.getByText("Event Log"));
    expect(screen.getByText("Rule A")).toBeInTheDocument();
  });

  it("calls clearEvents when trash button is clicked", () => {
    render(<EventLog />);
    fireEvent.click(screen.getByTitle("Clear events"));
    expect(mockClearEvents).toHaveBeenCalled();
  });
});

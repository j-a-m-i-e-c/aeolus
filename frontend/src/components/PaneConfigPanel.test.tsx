// frontend/src/components/PaneConfigPanel.test.tsx — pane config slide-out: fields, save, close

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { PaneConfig } from "../types/dashboard";

const dashboardState = vi.hoisted(() => ({
  updatePaneConfig: vi.fn<(paneId: string, config: PaneConfig) => void>(),
}));

vi.mock("../store/dashboard-store", () => ({
  useDashboardStore: (selector: (s: typeof dashboardState) => unknown) => selector(dashboardState),
}));

import { PaneConfigPanel } from "./PaneConfigPanel";

function renderPanel(paneType: string, config: PaneConfig = {}, onClose = vi.fn()) {
  render(
    <PaneConfigPanel paneId="p1" paneType={paneType} config={config} onClose={onClose} />,
  );
  return onClose;
}

describe("PaneConfigPanel", () => {
  beforeEach(() => {
    dashboardState.updatePaneConfig.mockClear();
  });

  it("shows the pane display name in the header", () => {
    renderPanel("mqtt-inspector");
    expect(screen.getByText("Configure: MQTT Inspector")).toBeInTheDocument();
  });

  it("shows a no-config message for pane types without fields", () => {
    renderPanel("topic-tree");
    expect(
      screen.getByText("No configuration options for this pane type."),
    ).toBeInTheDocument();
  });

  it("shows a no-config message for the sensor-panel pane (room filter removed)", () => {
    renderPanel("sensor-panel");
    expect(
      screen.getByText("No configuration options for this pane type."),
    ).toBeInTheDocument();
  });

  it.each([
    ["automation", { ruleId: "water", ruleName: "Water Management" }],
    ["trigger-button", { triggerName: "start", label: "Transfer", payload: { litres: 500 } }],
    ["sensor-panel", { deviceType: "sensor" }],
  ] as const)("closes %s settings without writing over the binding", (type, config) => {
    const onClose = renderPanel(type, config);
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(dashboardState.updatePaneConfig).not.toHaveBeenCalled();
  });

  it("edits only the collection name", () => {
    renderPanel("data-collection", { collection: "temps", label: "Weather" });
    fireEvent.change(screen.getByPlaceholderText("e.g. temperatures"), {
      target: { value: "humidity" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save/i }));
    expect(dashboardState.updatePaneConfig).toHaveBeenCalledWith("p1", { collection: "humidity", label: "Weather" });
  });

  it.each([
    ["data-collection", { collection: "temps" }],
    ["mqtt-inspector", { topicPattern: "sensor/#" }],
  ] as const)("can clear a %s field without losing other settings", (type, fields) => {
    const original = Object.freeze({ ...fields, label: "Weather" });
    renderPanel(type, original);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "  " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(dashboardState.updatePaneConfig).toHaveBeenCalledWith("p1", { label: "Weather" });
  });

  it("removes the section filter when all sections are selected", () => {
    renderPanel("system-stats", { showSections: ["cpu", "temperature", "memory", "disk", "network"], label: "Host" });
    fireEvent.click(screen.getByLabelText("Host"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(dashboardState.updatePaneConfig).toHaveBeenCalledWith("p1", { label: "Host" });
  });

  it("saves mqtt-inspector topic pattern", () => {
    renderPanel("mqtt-inspector");
    fireEvent.change(screen.getByPlaceholderText("e.g. sensor/+/temperature"), {
      target: { value: "sensor/+/temp" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save/i }));
    expect(dashboardState.updatePaneConfig).toHaveBeenCalledWith("p1", {
      topicPattern: "sensor/+/temp",
    });
  });

  it("saves system-stats section selection when a subset is chosen", () => {
    renderPanel("system-stats");
    // Uncheck two sections so the selection is a proper subset.
    fireEvent.click(screen.getByLabelText("Cpu"));
    fireEvent.click(screen.getByLabelText("Disk"));
    fireEvent.click(screen.getByRole("button", { name: /Save/i }));
    const [, savedConfig] = dashboardState.updatePaneConfig.mock.calls[0];
    expect(savedConfig.showSections).toEqual(
      expect.arrayContaining(["host", "temperature", "memory", "network"]),
    );
    expect(savedConfig.showSections).not.toContain("cpu");
    expect(savedConfig.showSections).not.toContain("disk");
  });

  it("closes on a mousedown outside the panel", () => {
    const onClose = renderPanel("device-grid");
    fireEvent.mouseDown(document.body);
    expect(onClose).toHaveBeenCalled();
  });

  it("closes when Escape is pressed", () => {
    const onClose = renderPanel("device-grid");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("closes when Cancel is clicked", () => {
    const onClose = renderPanel("data-collection");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalled();
  });
});

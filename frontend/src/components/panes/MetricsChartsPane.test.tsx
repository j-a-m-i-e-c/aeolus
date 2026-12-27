// frontend/src/components/panes/MetricsChartsPane.test.tsx — data-store gating, loading, error, charts

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import type { PaneConfig } from "../../types/dashboard";
import type { MetricsHistoryState } from "../../store/metrics-history-store";

const { historyState, dataStoreState, startPolling, stopPolling, setTimeRange } =
  vi.hoisted(() => ({
    historyState: {} as Partial<MetricsHistoryState>,
    dataStoreState: { enabled: true, fetchConfig: vi.fn() },
    startPolling: vi.fn(),
    stopPolling: vi.fn(),
    setTimeRange: vi.fn(),
  }));
const { fetchConfig } = dataStoreState;

// Whole-store consumption (no selector).
vi.mock("../../store/metrics-history-store", () => ({
  useMetricsHistoryStore: () => historyState,
}));

// Selector-based consumption.
vi.mock("../../store/data-store-store", () => ({
  useDataStoreStore: (selector: (s: typeof dataStoreState) => unknown) => selector(dataStoreState),
}));

// Isolate charts + time range widget.
vi.mock("../TimeRangeSelector", () => ({
  TimeRangeSelector: () => <div data-testid="time-range" />,
}));
vi.mock("../MetricSparkline", () => ({
  MetricSparkline: ({ label, unit, currentValue }: { label: string; unit: string; currentValue?: number }) => (
    <div data-testid="sparkline" data-unit={unit} data-value={currentValue}>{label}</div>
  ),
}));

import { MetricsChartsPane } from "./MetricsChartsPane";

function renderPane() {
  return render(<MetricsChartsPane config={{} as PaneConfig} />);
}

describe("MetricsChartsPane", () => {
  beforeEach(() => {
    Object.assign(historyState, {
      timeRange: "1h",
      bounds: { from: 0, to: 3_600_000 },
      chartData: {},
      loading: false,
      error: null,
      setTimeRange,
      startPolling,
      stopPolling,
    } satisfies Partial<MetricsHistoryState>);
    dataStoreState.enabled = true;
    startPolling.mockClear();
    stopPolling.mockClear();
    fetchConfig.mockClear();
  });

  it("shows the disabled prompt when the data store is off", () => {
    dataStoreState.enabled = false;
    renderPane();
    expect(screen.getByText("Metrics history requires Data Store")).toBeInTheDocument();
    expect(fetchConfig).toHaveBeenCalled();
    expect(startPolling).not.toHaveBeenCalled();
  });

  it("shows the skeleton loading grid on the initial fetch", () => {
    historyState.loading = true;
    historyState.chartData = {};
    renderPane();
    expect(screen.getByText("Metrics History")).toBeInTheDocument();
    expect(document.querySelectorAll(".animate-pulse").length).toBeGreaterThan(0);
    expect(startPolling).toHaveBeenCalled();
  });

  it("shows an error state when the fetch fails with no data", () => {
    historyState.error = "history down";
    historyState.chartData = {};
    renderPane();
    expect(screen.getByText("Failed to load metrics history")).toBeInTheDocument();
    expect(screen.getByText("history down")).toBeInTheDocument();
  });

  it("renders one sparkline per chart definition when data is present", () => {
    historyState.chartData = {
      mqttMessageRate: { points: [{ timestamp: 1, value: 2 }], currentValue: 2 },
    };
    renderPane();
    const charts = screen.getAllByTestId("sparkline");
    expect(charts).toHaveLength(5);
    expect(screen.getByText("MQTT Message Rate")).toBeInTheDocument();
    expect(screen.getByText("Memory Usage")).toBeInTheDocument();
  });

  it("keeps live HTTP and automation rates in seconds", () => {
    historyState.chartData = {
      httpRequestRate: { points: [], currentValue: 0.5 },
      automationExecutionRate: { points: [], currentValue: 2 },
    };
    renderPane();
    expect(screen.getByText("HTTP Request Rate")).toHaveAttribute("data-unit", "req/s");
    expect(screen.getByText("Automation Execution Rate")).toHaveAttribute("data-unit", "/s");
  });

  it("labels each historical count per window and preserves MQTT rate units", () => {
    historyState.timeRange = "24h";
    historyState.chartData = {
      totalRequests: { points: [], currentValue: 30 },
      totalExecutions: { points: [], currentValue: 15 },
    };
    renderPane();
    expect(screen.getByText("HTTP Requests")).toHaveAttribute("data-unit", "per window");
    expect(screen.getByText("HTTP Requests")).toHaveAttribute("data-value", "30");
    expect(screen.getByText("Automation Runs")).toHaveAttribute("data-unit", "per window");
    expect(screen.getByText("Automation Runs")).toHaveAttribute("data-value", "15");
    expect(screen.getByText("MQTT Message Rate")).toHaveAttribute("data-unit", "msg/s");
  });

  it("keeps the shared read alive until the last pane closes", () => {
    const first = renderPane();
    const second = renderPane();
    first.unmount();
    expect(startPolling).toHaveBeenCalledTimes(1);
    expect(stopPolling).not.toHaveBeenCalled();
    second.unmount();
    expect(stopPolling).toHaveBeenCalledTimes(1);
  });
});

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HistoryEntry } from "../lib/api-client";
import { StateHistoryChart } from "./StateHistoryChart";

const NOW = Date.UTC(2026, 7, 12, 8, 10, 12);

function sample(minutesAgo: number, state: HistoryEntry["state"]): HistoryEntry {
  return { deviceId: "weather", timestamp: NOW - minutesAgo * 60_000, state };
}

function clock(entry: HistoryEntry) {
  return new Date(entry.timestamp).toLocaleTimeString([], {
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
}

// jsdom has no layout engine. Hover at a rendered marker's actual time coordinate.
function hover(marker: SVGCircleElement) {
  fireEvent.mouseMove(marker.ownerSVGElement!, {
    clientX: Number(marker.getAttribute("cx")),
    clientY: Number(marker.getAttribute("cy")),
  });
}

describe("StateHistoryChart", () => {
  let resize: (width: number) => void;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.stubGlobal("ResizeObserver", class {
      constructor(notify: (entries: { contentRect: { width: number } }[]) => void) {
        resize = (width) => notify([{ contentRect: { width } }]);
      }
      observe() {}
      disconnect() {}
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows the empty state without measurements, including timestamp-only and nonnumeric history", () => {
    const { rerender } = render(<StateHistoryChart data={[]} />);
    expect(screen.getByText("No history data")).toBeInTheDocument();
    rerender(<StateHistoryChart data={[
      sample(0, { timestamp: NOW, status: "idle", online: true }),
      sample(1, { temperature: null, humidity: NaN, pressure: Infinity }),
    ]} />);
    expect(screen.getByText("No history data")).toBeInTheDocument();
  });

  it("plots a genuine zero even if earlier samples are missing, null or strings", () => {
    const { container } = render(<StateHistoryChart data={[
      sample(4, { temperature: null }),
      sample(3, { temperature: "0" }),
      sample(2, {}),
      sample(1, { temperature: -Infinity }),
      sample(0, { temperature: 0, observedAt: NOW }),
    ]} />);
    expect(screen.getByText("temperature")).toBeInTheDocument();
    expect(screen.queryByText("observedAt")).not.toBeInTheDocument();
    const dots = container.querySelectorAll("circle");
    expect(dots).toHaveLength(1);
    expect(container.querySelector("path")).toBeNull();
    hover(dots[0]);
    expect(screen.getByText("temperature:")).toBeInTheDocument();
    expect(screen.getByText("0.0")).toBeInTheDocument();
  });

  it("spaces unordered readings by elapsed time and reports the hovered sample's time and value", () => {
    const middle = sample(30, { temperature: 2.25 });
    const readings = [sample(0, { temperature: 4 }), sample(40, { temperature: 0 }), middle];
    const { container } = render(<StateHistoryChart data={readings} />);
    const svg = container.querySelector("svg")!;
    expect(screen.getByText("40m ago")).toBeInTheDocument();
    expect(screen.getByText("now")).toBeInTheDocument();
    const dots = [...svg.querySelectorAll("circle")];
    expect(dots).toHaveLength(3);
    const [start, second, end] = dots.map(dot => Number(dot.getAttribute("cx")));
    expect(end).toBeGreaterThan(start);
    expect((second - start) / (end - start)).toBeCloseTo(0.25);
    hover(dots[1]);
    expect(screen.getByText(clock(middle))).toBeInTheDocument();
    expect(screen.getByText("2.3")).toBeInTheDocument();
    fireEvent.mouseLeave(svg);
    expect(screen.queryByText("temperature:")).not.toBeInTheDocument();
    expect(screen.queryByText(clock(middle))).not.toBeInTheDocument();
    expect(readings[0].timestamp).toBe(NOW);
  });

  it("plots sparse readings at their positions on a fixed window and leaves distant hover areas empty", () => {
    const bounds = { from: NOW - 60 * 60_000, to: NOW };
    const rows = [sample(45, { temperature: 10 }), sample(15, { temperature: 20 })];
    const { container, rerender } = render(<StateHistoryChart data={rows} bounds={bounds} />);
    const svg = container.querySelector("svg")!;
    const axis = svg.querySelector("line")!;
    const left = Number(axis.getAttribute("x1"));
    const right = Number(axis.getAttribute("x2"));
    const dots = [...svg.querySelectorAll("circle")];
    expect(dots.map(dot => (Number(dot.getAttribute("cx")) - left) / (right - left))).toEqual([0.25, 0.75]);
    const labels = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    expect(screen.getByText(labels.format(bounds.from))).toBeVisible();
    expect(screen.getByText(labels.format(bounds.to))).toBeVisible();
    for (const clientX of [left, (left + right) / 2, right]) {
      hover(dots[0]);
      expect(screen.getByText(clock(rows[0]))).toBeVisible();
      fireEvent.mouseMove(svg, { clientX });
      expect(screen.queryByText("temperature:")).not.toBeInTheDocument();
    }
    hover(dots[1]);
    expect(screen.getByText("20.0")).toBeVisible();
    rerender(<StateHistoryChart data={rows} bounds={{ from: NOW - 86_400_000, to: NOW }} />);
    expect(screen.queryByText("temperature:")).not.toBeInTheDocument();
  });

  it("places an isolated sample near its real endpoint and distinguishes an empty window", () => {
    const bounds = { from: NOW - 60 * 60_000, to: NOW };
    const { container, rerender } = render(<StateHistoryChart data={[]} bounds={bounds} />);
    expect(screen.getByText("No retained snapshots in this range")).toBeVisible();
    rerender(<StateHistoryChart data={[sample(0, { status: "idle" })]} bounds={bounds} />);
    expect(screen.getByText("No numeric readings in this range")).toBeVisible();
    rerender(<StateHistoryChart data={[sample(0, { temperature: 4 })]} bounds={bounds} />);
    const dot = container.querySelector("circle")!;
    expect(dot.getAttribute("cx")).toBe(container.querySelector("line")!.getAttribute("x2"));
    hover(dot);
    expect(screen.getByText("4.0")).toBeVisible();
  });

  it("only inspects the selected measurements, skipping unavailable fields", () => {
    const { container } = render(<StateHistoryChart fields={["humidity", "wind"]} data={[
      sample(120, { temperature: 34, humidity: 51.25 }),
      sample(0, { temperature: 35, humidity: 59, wind: null }),
    ]} />);
    expect(screen.getByText("2h ago")).toBeInTheDocument();
    expect(screen.queryByText("temperature")).not.toBeInTheDocument();
    expect(container.querySelectorAll("circle")).toHaveLength(2);
    hover(container.querySelector("circle")!);
    expect(screen.getByText("humidity:")).toBeInTheDocument();
    expect(screen.getByText("51.3")).toBeInTheDocument();
    expect(screen.queryByText("wind:")).not.toBeInTheDocument();
  });

  it("keeps refreshed readings visible and hoverable after a resize", () => {
    const { container, rerender } = render(<StateHistoryChart data={[]} />);
    const last = sample(0, { temperature: 0.25 });
    rerender(<StateHistoryChart data={[sample(60, { temperature: -0.5 }), last]} />);
    act(() => {
      resize(340);
      vi.advanceTimersByTime(500);
    });
    expect(container.querySelector("svg")).toHaveAttribute("width", "340");
    const dots = container.querySelectorAll("circle");
    expect(dots).toHaveLength(2);
    expect(dots[1]).toHaveAttribute("opacity", "1");
    expect(Number(dots[1].getAttribute("cx"))).toBeLessThan(340);
    hover(dots[1]);
    expect(screen.getByText(clock(last))).toBeInTheDocument();
    expect(screen.getByText("temperature:")).toBeInTheDocument();
  });

  it("combines fields recorded at the same instant without borrowing readings across a gap", () => {
    const during = sample(15, { temperature: null, humidity: 56.25 });
    const { container } = render(<StateHistoryChart data={[
      sample(30, { temperature: 2.25 }),
      during,
      sample(15, { wind: 0 }),
      sample(0, { temperature: 22.25 }),
    ]} />);
    const dots = [...container.querySelectorAll("circle")]
      .sort((a, b) => Number(a.getAttribute("cx")) - Number(b.getAttribute("cx")));
    hover(dots[1]);
    expect(screen.getByText(clock(during))).toBeInTheDocument();
    expect(screen.getByText("humidity:")).toBeInTheDocument();
    expect(screen.getByText("56.3")).toBeInTheDocument();
    expect(screen.getByText("wind:")).toBeInTheDocument();
    expect(screen.getByText("0.0")).toBeInTheDocument();
    expect(screen.queryByText("temperature:")).not.toBeInTheDocument();
  });

  it("hides the preceding readout over a missing sample and resumes at the next reading", () => {
    const { container } = render(<StateHistoryChart data={[
      sample(30, { temperature: 2.25 }),
      sample(15, { temperature: null }),
      sample(0, { temperature: 32.25 }),
    ]} />);
    const [left, right] = container.querySelectorAll("circle");
    hover(left);
    expect(screen.getByText("2.3")).toBeInTheDocument();
    fireEvent.mouseMove(container.querySelector("svg")!, {
      clientX: (Number(left.getAttribute("cx")) + Number(right.getAttribute("cx"))) / 2,
    });
    expect(screen.queryByText("temperature:")).not.toBeInTheDocument();
    hover(right);
    expect(screen.getByText("32.3")).toBeInTheDocument();
  });

  it("steps through observed times, groups simultaneous values and skips gaps by keyboard", () => {
    const bounds = { from: NOW - 60 * 60_000, to: NOW };
    const early = sample(45, { temperature: 2.25 });
    const latest = sample(5, { humidity: 56 });
    const { rerender } = render(<StateHistoryChart bounds={bounds} data={[
      latest, sample(5, { wind: 0 }), sample(30, { humidity: null }), early,
    ]} />);
    const chart = screen.getByRole("slider", { name: "Device history readings" });
    fireEvent.focus(chart);
    expect(chart).toHaveAttribute("aria-valuemax", "2");
    expect(chart.getAttribute("aria-valuetext")).toMatch(/humidity 56.*wind 0/);
    expect(screen.queryByText("temperature:")).toBeNull();
    fireEvent.keyDown(chart, { key: "ArrowDown" });
    expect(chart).toHaveAttribute("aria-valuenow", "1");
    expect(chart.getAttribute("aria-valuetext")).toContain(clock(early));
    expect(screen.getByText("2.25")).toBeVisible();
    act(() => resize(300));
    expect(screen.getByText("temperature:")).toBeVisible();
    fireEvent.keyDown(chart, { key: "ArrowUp" });
    expect(chart.getAttribute("aria-valuetext")).toContain(clock(latest));
    rerender(<StateHistoryChart bounds={bounds} data={[sample(2, { humidity: 62 })]} />);
    expect(chart.getAttribute("aria-valuetext")).toContain("humidity 62");
    expect(screen.queryByText("wind:")).toBeNull();
    fireEvent.blur(chart);
    expect(screen.queryByText("humidity:")).toBeNull();
    rerender(<StateHistoryChart bounds={bounds} data={[]} />);
    expect(screen.queryByRole("slider")).toBeNull();
  });

  it("clears the previous readout on selection changes and history refresh", () => {
    const rows = [sample(30, { temperature: 2.25, humidity: 51 })];
    const { container, rerender } = render(<StateHistoryChart data={rows} fields={["temperature"]} />);
    hover(container.querySelector("circle")!);
    expect(screen.getByText("temperature:")).toBeInTheDocument();
    rerender(<StateHistoryChart data={rows} fields={["humidity"]} />);
    expect(screen.queryByText("temperature:")).not.toBeInTheDocument();
    hover(container.querySelector("circle")!);
    expect(screen.getByText("humidity:")).toBeInTheDocument();
    rerender(<StateHistoryChart data={[sample(0, { pressure: 1010 })]} />);
    expect(screen.getByText("pressure")).toBeInTheDocument();
    expect(screen.queryByText("humidity:")).not.toBeInTheDocument();
  });

  it.each([
    [1e16, 1e16 + 2], // Repeatedly adding a fractional tick to 1e16 stalls.
    [-Number.MAX_VALUE, Number.MAX_VALUE],
  ])("plots distinct, finite positions for readings %s and %s", (low, high) => {
    const { container } = render(<StateHistoryChart data={[
      sample(60, { total: low }), sample(0, { total: high }),
    ]} />);
    const positions = [...container.querySelectorAll("circle")].map(dot => Number(dot.getAttribute("cy")));
    expect(positions).toHaveLength(2);
    expect(positions.every(Number.isFinite)).toBe(true);
    expect(positions[0]).toBeGreaterThan(positions[1]);
  });
});

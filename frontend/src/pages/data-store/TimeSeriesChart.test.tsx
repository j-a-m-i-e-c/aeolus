import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

const store = vi.hoisted(() => ({
  timeRange: "24h",
  setTimeRange: vi.fn(),
}));

vi.mock("../../store/data-store-store", async () => {
  const actual = await vi.importActual<typeof import("../../store/data-store-store")>("../../store/data-store-store");
  return {
    ...actual,
    useDataStoreStore: (selector: (s: typeof store) => unknown) => selector(store),
  };
});

import { TimeSeriesChart } from "./TimeSeriesChart";

describe("TimeSeriesChart", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => vi.unstubAllGlobals());

  it("does not treat a payload timestamp as a numeric measurement series", () => {
    render(
      <TimeSeriesChart
        records={[
          {
            id: 1,
            collection: "tank-levels",
            timestamp: 1_700_000_000_000,
            tags: {},
            payload: { timestamp: 1_700_000_000_000, header: 58, shedCatchment: 72 },
          },
          {
            id: 2,
            collection: "tank-levels",
            timestamp: 1_700_000_300_000,
            tags: {},
            payload: { timestamp: 1_700_000_300_000, header: 60, shedCatchment: 71 },
          },
        ]}
      />,
    );

    expect(screen.getByRole("button", { name: /header/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /shedCatchment/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^timestamp$/i })).not.toBeInTheDocument();
  });

  /** Two readings `days` apart, at the same clock time each day. */
  function spanningRecords(days: number) {
    const start = Date.UTC(2026, 7, 12, 8, 0, 0); // 12 Aug 2026, 08:00
    return [
      { id: 1, collection: "c", timestamp: start, tags: {}, payload: { header: 58 } },
      { id: 2, collection: "c", timestamp: start + days * 86_400_000, tags: {}, payload: { header: 60 } },
    ];
  }

  it.each([
    [0.3, 0.1 + 0.2],
    [-Number.MAX_VALUE, Number.MAX_VALUE],
  ])("plots distinct finite positions for observations %s and %s", (low, high) => {
    const [first, last] = spanningRecords(1);
    const { container } = render(<TimeSeriesChart records={[
      { ...first, payload: { value: low } },
      { ...last, payload: { value: high } },
    ]} />);
    const positions = [...container.querySelectorAll("circle")].map(point => Number(point.getAttribute("cy")));
    expect(positions).toHaveLength(2);
    expect(positions.every(Number.isFinite)).toBe(true);
    expect(positions[0]).toBeGreaterThan(positions[1]);
  });

  it("measures a narrow chart when data arrives and after a range change", () => {
    let width = 320;
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor(private resize: (entries: { contentRect: { width: number } }[]) => void) {}
      observe() { this.resize([{ contentRect: { width } }]); }
      disconnect = disconnect;
    });

    const { container, rerender } = render(<TimeSeriesChart records={[]} loading />);
    rerender(<TimeSeriesChart records={spanningRecords(1)} />);
    expect(container.querySelector("svg")).toHaveAttribute("width", "320");
    rerender(<TimeSeriesChart records={[]} loading />);
    expect(disconnect).toHaveBeenCalledOnce();
    width = 280;
    rerender(<TimeSeriesChart records={spanningRecords(7)} />);
    expect(container.querySelector("svg")).toHaveAttribute("width", "280");
  });

  it("distinguishes a partial window from a sampled range and retires old totals during loading", () => {
    const records = spanningRecords(1);
    const sampling = { from: records[0].timestamp, to: records[1].timestamp, bucketMs: 3_600_000 };
    const { rerender } = render(<TimeSeriesChart records={records} total={48} />);
    expect(screen.getByText("Showing 2 of 48 observations over 24 hours")).toBeInTheDocument();

    rerender(<TimeSeriesChart records={records} total={48} sampling={sampling} />);
    expect(screen.getByText(/2 points sampled across 24 hours.*one per 1 hour of 48 observations/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "7d" }));
    expect(store.setTimeRange).toHaveBeenCalledWith("7d");
    rerender(<TimeSeriesChart records={records} total={48} sampling={sampling} loading />);
    expect(screen.getByText("Loading observations…")).toBeInTheDocument();
    expect(screen.queryByText(/48 observations/)).not.toBeInTheDocument();
  });

  it("exposes range, series and sampling state and skips loading or hidden measurements", () => {
    const rows = spanningRecords(1);
    const { rerender } = render(<TimeSeriesChart records={[]} loading />);
    const range = screen.getByRole("button", { name: "24h", pressed: true });
    expect(screen.getByRole("button", { name: "7d", pressed: false })).toBeEnabled();
    expect(screen.queryByRole("slider")).toBeNull();

    const sampling = { from: rows[0].timestamp, to: rows[1].timestamp, bucketMs: 3_600_000 };
    rerender(<TimeSeriesChart records={rows} sampling={sampling} total={48} />);
    expect(range).toBeInTheDocument();
    const field = screen.getByRole("button", { name: "header", pressed: true });
    expect(screen.getByRole("slider", { name: "Collection readings" }))
      .toHaveAccessibleDescription(/2 points sampled across 24 hours.*48 observations/);
    fireEvent.click(field);
    expect(field).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("slider")).toBeNull();
    fireEvent.click(field);
    expect(screen.getByRole("slider")).toHaveAttribute("aria-valuemax", "2");
    rerender(<TimeSeriesChart records={rows} loading />);
    expect(screen.queryByRole("slider")).toBeNull();
    expect(screen.queryByText(/48 observations/)).toBeNull();
  });

  it.each(["keyboard", "pointer"])("clears %s inspection when the user leaves during a refresh", mode => {
    const rows = spanningRecords(1);
    const { rerender } = render(<TimeSeriesChart records={rows} />);
    const chart = screen.getByRole("slider");
    if (mode === "keyboard") fireEvent.focus(chart);
    else fireEvent.mouseMove(chart, { clientX: 560, clientY: 90 });
    expect(screen.getByText("header:")).toBeVisible();
    rerender(<TimeSeriesChart records={rows} loading />);
    if (mode === "keyboard") fireEvent.blur(chart);
    else fireEvent.mouseLeave(chart);
    rerender(<TimeSeriesChart records={rows} />);
    expect(screen.queryByText("header:")).toBeNull();
  });

  it("inspects visible timestamps by keyboard and retains the same instant when new data arrives", () => {
    const [first, last] = spanningRecords(1);
    const middle = { ...first, timestamp: first.timestamp + 1000, payload: { pressure: 7.456 } };
    const rows = [last, middle, { ...middle, payload: { wind: 0 } }, first];
    const { rerender } = render(<TimeSeriesChart records={rows} />);
    const chart = screen.getByRole("slider");
    const press = (key: string) => fireEvent.keyDown(chart, { key });
    fireEvent.focus(chart);
    expect(chart).toHaveAttribute("aria-valuemax", "3");
    expect(chart).toHaveAttribute("aria-valuenow", "3");
    expect(chart.getAttribute("aria-valuetext")).toContain("header 60");
    press("ArrowLeft");
    const selected = chart.getAttribute("aria-valuetext");
    expect(selected).toMatch(/pressure 7\.456.*wind 0/);
    expect(selected).not.toContain("header");
    expect(screen.getByText("7.456")).toBeVisible();

    rerender(<TimeSeriesChart records={[{ ...first, timestamp: first.timestamp - 10 }, ...rows]} />);
    expect(chart).toHaveAttribute("aria-valuenow", "3");
    expect(chart.getAttribute("aria-valuetext")).toEqual(selected);
    press("Home");
    press("ArrowLeft");
    expect(chart).toHaveAttribute("aria-valuenow", "1");
    press("End");
    expect(chart).toHaveAttribute("aria-valuenow", "4");
    press("Escape");
    expect(screen.queryByText("header:")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "header" }));
    expect(chart).toHaveAttribute("aria-valuemax", "1");
    press("ArrowRight");
    expect(chart.getAttribute("aria-valuetext")).toEqual(selected);
    fireEvent.blur(chart);
    expect(screen.queryByText("wind:")).toBeNull();
  });

  it("shows the nearest observation for visible series when records arrive newest first", () => {
    const records = spanningRecords(1).reverse().map((r) => ({
      ...r, payload: { ...r.payload, pressure: 25 },
    }));
    const { container } = render(<TimeSeriesChart records={records} />);
    const chart = container.querySelector("svg")!;
    const pressure = screen.getByRole("button", { name: "pressure" });
    fireEvent.click(pressure);
    fireEvent.mouseMove(chart, { clientX: 60, clientY: 90 });
    expect(screen.getByText("58.00")).toBeInTheDocument();
    expect(screen.queryByText("pressure:")).not.toBeInTheDocument();

    fireEvent.click(pressure);
    fireEvent.mouseMove(chart, { clientX: 560, clientY: 90 });
    expect(screen.getByText("60.00")).toBeInTheDocument();
    expect(screen.getByText("25.00")).toBeInTheDocument();
    fireEvent.mouseLeave(chart);
    expect(screen.queryByText("header:")).not.toBeInTheDocument();
  });

  it("labels only fields observed at the selected time, including simultaneous samples", () => {
    const [first, last] = spanningRecords(1);
    const records = [
      first,
      { ...last, payload: { pressure: 15.34 } },
      { ...last, id: 3, payload: { flow: 7.32 } },
    ];
    const { container } = render(<TimeSeriesChart records={records} />);
    const chart = container.querySelector("svg")!;
    fireEvent.mouseMove(chart, { clientX: 560, clientY: 90 });
    expect(screen.getByText("15.34")).toBeInTheDocument();
    expect(screen.getByText("7.32")).toBeInTheDocument();
    expect(screen.queryByText("header:")).not.toBeInTheDocument();

    fireEvent.mouseMove(chart, { clientX: 60, clientY: 90 });
    expect(screen.getByText("58.00")).toBeInTheDocument();
    expect(screen.queryByText("pressure:")).not.toBeInTheDocument();
    expect(screen.queryByText("flow:")).not.toBeInTheDocument();
  });

  it("updates a stationary hover when observations or visible series change", () => {
    const records = spanningRecords(1);
    const { container, rerender } = render(<TimeSeriesChart records={records} />);
    fireEvent.mouseMove(container.querySelector("svg")!, { clientX: 560, clientY: 90 });
    expect(screen.getByText("60.00")).toBeInTheDocument();

    rerender(<TimeSeriesChart records={records} loading />);
    expect(screen.queryByText("header:")).not.toBeInTheDocument();
    rerender(<TimeSeriesChart records={[{ ...records[1], payload: { pressure: 22.4 } }]} />);
    expect(screen.queryByText("60.00")).not.toBeInTheDocument();
    expect(screen.getByText("22.40")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "pressure" }));
    expect(screen.queryByText("pressure:")).not.toBeInTheDocument();
  });

  // A time-only axis label on a multi-day range renders as "8:00 AM" repeated with
  // nothing to say which day each tick is. Harmless while the chart only drew the
  // newest few hours; misleading once the range is actually honoured.
  it("labels the axis with dates once the span exceeds a day", () => {
    const { container } = render(<TimeSeriesChart records={spanningRecords(30)} />);
    const labels = Array.from(container.querySelectorAll("text")).map((n) => n.textContent ?? "");

    expect(labels.some((l) => /\b(Aug|Sep)\b/.test(l))).toBe(true);
    // No tick may be a bare clock time, which is what lost the date.
    expect(labels.some((l) => /^\d{1,2}:\d{2}(\s?[AP]M)?$/.test(l.trim()))).toBe(false);
  });

  it("keeps relative labels for a span inside a day", () => {
    const now = Date.now();
    const records = [
      { id: 1, collection: "c", timestamp: now - 6 * 3_600_000, tags: {}, payload: { header: 58 } },
      { id: 2, collection: "c", timestamp: now, tags: {}, payload: { header: 60 } },
    ];
    const { container } = render(<TimeSeriesChart records={records} />);
    const labels = Array.from(container.querySelectorAll("text")).map((n) => n.textContent ?? "");

    expect(labels.some((l) => /ago|now/.test(l))).toBe(true);
    expect(labels.some((l) => /\b(Aug|Sep|Jan)\b/.test(l))).toBe(false);
  });
});

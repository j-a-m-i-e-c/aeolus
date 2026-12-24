import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDataStoreStore, type DataStoreConfig } from "../../store/data-store-store";
import { useMetricsHistoryStore } from "../../store/metrics-history-store";
import { MetricsChartsPane } from "./MetricsChartsPane";

const now = Date.UTC(2026, 11, 24, 12);
const minute = 60_000;
const card = (name: string) => screen.getByRole("figure", { name });
const rows = (records: unknown[]) => Response.json({ records, total: records.length });

function endpoints(name: string) {
  return [...card(name).querySelectorAll("time")].map(t => Date.parse(t.dateTime));
}

async function mount(read: (url: string) => Response | Promise<Response>) {
  const config: DataStoreConfig = {
    enabled: true, maxStorageMb: 500, maxRecordsPerCollection: 100_000, maxCollections: 50,
  };
  vi.stubGlobal("fetch", async (url: string) =>
    url.endsWith("/config") ? Response.json(config) : read(url));
  await act(async () => { render(<MetricsChartsPane config={{}} />); });
}

describe("metrics history observations", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    useDataStoreStore.setState(useDataStoreStore.getInitialState());
    useMetricsHistoryStore.setState(useMetricsHistoryStore.getInitialState());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("distinguishes an unavailable settings read from disabled storage", async () => {
    let send!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { send = resolve; });
    const fetch = vi.fn(() => pending);
    vi.stubGlobal("fetch", fetch);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    render(<MetricsChartsPane config={{}} />);
    expect(screen.getByRole("status")).toHaveTextContent("Checking Data Store");
    await act(async () => send(new Response(null, { status: 403 })));
    expect(screen.getByRole("alert")).toHaveTextContent("Could not read Data Store settings");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("leaves the first 50 minutes of a pruned hour blank and locates each chart independently", async () => {
    const records = Array.from({ length: 21 }, (_, i) => ({
      timestamp: now - i * 30_000,
      payload: { memoryUsageMb: 120, eventLoopLagMs: i === 12 ? 0 : null },
    }));
    await mount(url => rows(url.includes("system") ? records : []));
    const memory = card("Memory Usage");
    expect(within(memory).getByText("120 MiB")).toBeInTheDocument();
    const plot = within(memory).getByRole("img", { name: /21 samples · 10 min span/ });
    expect(endpoints("Memory Usage")).toEqual([now - 60 * minute, now]);
    // 300px SVG with 12px side margins. Each measured time has its own mark.
    const marks = plot.querySelector("path")!.getAttribute("d")!;
    const times = [...marks.matchAll(/M([\d.]+),/g)].map(match => Number(match[1]));
    expect(times).toHaveLength(21);
    expect(times[0]).toBeCloseTo(12 + 276 * 5 / 6);
    expect(times.at(-1)).toBe(288);

    const lag = card("Event Loop Lag");
    expect(within(lag).getByText("1 sample")).toBeInTheDocument();
    expect(lag.querySelector("path")?.getAttribute("d")).toMatch(/^M260\.4,/);
    expect(within(lag).getByText("0 ms")).toBeInTheDocument();
    expect(within(card("HTTP Request Rate")).getByText("No samples in this range")).toBeInTheDocument();
  });

  it("shows other charts while one is slow, then its failure separately from an empty series", async () => {
    let release!: (response: Response) => void;
    const pending = new Promise<Response>(done => { release = done; });
    await mount(url => url.includes("%3Ahttp/") ? pending : rows([]));
    expect(within(card("HTTP Request Rate")).getByText("Loading…")).toBeInTheDocument();
    expect(within(card("Memory Usage")).getByText("No samples in this range")).toBeInTheDocument();
    await act(async () => release(new Response(null, { status: 503 })));
    expect(screen.getByRole("alert")).toHaveTextContent("Some metrics collections");
    expect(within(card("HTTP Request Rate")).getByText("Data unavailable")).toBeInTheDocument();
  });

  it("places sampled history by window end and flags partial and legacy coverage", async () => {
    await mount(url => {
      if (!url.includes("history%3Ahttp")) return rows([]);
      const records = [
        { timestamp: now, payload: {
          timestamp: now - minute, totalRequests: 3,
          coverage: {
            windowStart: now - 6 * minute, firstSampleAt: now - 3 * minute,
            lastSampleAt: now - 2 * minute, sampleCount: 3, status: "partial",
          },
          spikes: { requestRate: { at: now, value: 99 } },
        } },
        { timestamp: now - 90 * minute, payload: { timestamp: now - 91 * minute, totalRequests: 2 } },
      ];
      return Response.json({ records, total: 1800, sampling: { bucketMs: 100, from: now - 30 * 86400_000, to: now } });
    });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "30d" })); });
    const http = card("HTTP Requests");
    expect(endpoints("HTTP Requests")).toEqual([now - 30 * 86400_000, now]);
    expect(http).toHaveTextContent("3 per window");
    expect(http).toHaveTextContent("2 window ends · 1 h 30 min span");
    expect(http).toHaveTextContent("1 partial · 1 with unknown coverage");
    expect(http).toHaveTextContent(/Sampled from 1,?800 records/);
    expect(http.querySelector("circle")).toBeNull();
    expect(http).not.toHaveTextContent("req/s");
    const details = http.querySelector("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect(within(http).getByRole("table")).toHaveTextContent("3 samples");
    expect(endpoints("HTTP Requests")).toContain(now - 3 * minute);
    expect(endpoints("HTTP Requests")).toContain(now - 2 * minute);
  });

  it("scales valid peaks and spikes with the requested axis and exposes their exact readings", async () => {
    let width = 300;
    const observers = new Set<() => void>();
    vi.stubGlobal("ResizeObserver", class {
      constructor(private notify: (entries: { contentRect: { width: number } }[]) => void) {}
      resize = () => this.notify([{ contentRect: { width } }]);
      observe() { observers.add(this.resize); }
      disconnect() { observers.delete(this.resize); }
    });
    await mount(url => url.includes("history%3Amqtt") ? rows([{
      timestamp: now,
      payload: {
        avgMessagesPerSec: 3, peakMessagesPerSec: 9,
        spikes: { messagesReceivedRate: { at: now - 3 * 60 * minute, value: 9 } },
      },
    }]) : rows([]));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "6h" })); });
    const mqtt = card("MQTT Message Rate");
    const spike = mqtt.querySelector("circle")!;
    expect(spike).toHaveAttribute("cx", "150");
    width = 500;
    act(() => { observers.forEach(resize => resize()); });
    expect(spike).toHaveAttribute("cx", "250");
    expect(spike.querySelector("title")).toHaveTextContent("9 msg/s");
    expect(mqtt.querySelector("path[stroke='#5CE1E6']")).toHaveAttribute("d", "M488,8h0");
    const details = mqtt.querySelector("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect(within(mqtt).getByRole("columnheader", { name: "Peak" })).toBeInTheDocument();
    expect(within(mqtt).getByRole("cell", { name: "9" })).toBeInTheDocument();
    expect(within(mqtt).getByRole("region")).toHaveTextContent(/Spike at .*9 msg\/s/);
  });
});

// frontend/src/components/panes/StateHistoryPane.tsx — Dashboard pane for device state history

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LineChart, RefreshCw, Trash2 } from "lucide-react";
import type { PaneConfig } from "../../types/dashboard";
import { useDeviceStore } from "../../store/device-store";
import { fetchDeviceHistory, clearDeviceHistory, clearAllDeviceHistory, type HistoryEntry, type HistoryWindow } from "../../lib/api-client";
import { StateHistoryChart } from "../StateHistoryChart";

interface StateHistoryPaneConfig {
  deviceId?: string;
  timeRange?: keyof typeof TIME_RANGES;
}

const TIME_RANGES = { "15m": 15 * 60_000, "1h": 3_600_000, "6h": 6 * 3_600_000, "24h": 24 * 3_600_000 };
const RANGE_LIMIT = 500;
const EMPTY_HISTORY: HistoryEntry[] = [];

function SnapshotTime({ at }: { at: number }) {
  const date = new Date(at);
  return <time dateTime={date.toISOString()}>{date.toLocaleString([], {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
  })}</time>;
}

interface Props {
  config: PaneConfig;
  paneId?: string;
  /** Only the pinned Data page opts in. Never read this from saved pane config. */
  manageHistory?: boolean;
}

export function StateHistoryPane({ config, manageHistory = false }: Props) {
  const paneConfig = config as PaneConfig & StateHistoryPaneConfig;
  const devices = useDeviceStore((s) => s.devices);
  const deviceList = useMemo(() => Object.values(devices), [devices]);

  const [requestedDeviceId, setRequestedDeviceId] = useState<string>(
    paneConfig.deviceId ?? "",
  );
  // Keep the requested ID through a registry refresh, but never show or
  // clear its history under a selector that cannot identify the device.
  const selectedDeviceId = Object.hasOwn(devices, requestedDeviceId) ? requestedDeviceId : "";
  const [timeRange, setTimeRange] = useState<keyof typeof TIME_RANGES>(
    paneConfig.timeRange ?? "1h",
  );
  const [snapshot, setSnapshot] = useState<{ entries: HistoryEntry[]; bounds: HistoryWindow } | null>(null);
  const history = snapshot?.entries ?? EMPTY_HISTORY;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeRead = useRef<AbortController | null>(null);
  const selection = useRef<{ deviceId: string } | null>(null);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);

  useLayoutEffect(() => {
    setRequestedDeviceId(paneConfig.deviceId ?? "");
    setTimeRange(paneConfig.timeRange ?? "1h");
  }, [paneConfig.deviceId, paneConfig.timeRange]);

  // Auto-select only for an unbound pane.
  useEffect(() => {
    if (!requestedDeviceId && deviceList.length > 0) {
      setRequestedDeviceId(current => current || deviceList[0].id);
    }
  }, [requestedDeviceId, deviceList]);

  // A refresh may overlap an older poll even without a selection change.
  const loadHistory = useCallback(async () => {
    if (!selectedDeviceId) {
      setLoading(false);
      return;
    }
    activeRead.current?.abort();
    const request = new AbortController();
    activeRead.current = request;
    setLoading(true);
    setError(null);
    try {
      const to = Date.now();
      const bounds = { from: to - (TIME_RANGES[timeRange] ?? TIME_RANGES["1h"]), to, rangeLimit: RANGE_LIMIT };
      const data = await fetchDeviceHistory(selectedDeviceId, bounds, request.signal);
      // Keep the previous plot on its old axis until the new read completes.
      // Older servers support from/to but ignore the optional range limit.
      if (request.signal.aborted) return;
      const entries = data.filter(row => row.timestamp >= bounds.from && row.timestamp <= to).slice(0, RANGE_LIMIT);
      setSnapshot({ entries, bounds });
    } catch (err) {
      if (request.signal.aborted) return;
      setError((err as Error).message);
      setSnapshot(null);
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }, [selectedDeviceId, timeRange]);

  // Clear the previous selection before the browser paints its new label.
  useLayoutEffect(() => {
    selection.current = { deviceId: selectedDeviceId };
    setClearError(null);
    setSnapshot(null);
    setError(null);
    void loadHistory();
    const interval = selectedDeviceId ? setInterval(() => { void loadHistory(); }, 30_000) : undefined;
    return () => {
      clearInterval(interval);
      activeRead.current?.abort();
      selection.current = null;
    };
  }, [selectedDeviceId, loadHistory]);

  const selectedDevice = selectedDeviceId ? devices[selectedDeviceId] : null;

  const handleClear = async (scope: "device" | "all") => {
    if (!manageHistory || clearing || (scope === "device" && !selectedDeviceId)) return;
    const name = selectedDevice?.name ?? selectedDeviceId;
    const target = scope === "all" ? "ALL devices" : `${name} (${selectedDeviceId})`;
    if (!confirm(`Clear the entire history for ${target} across all tabs? This cannot be undone.`)) return;
    // Deletes affect every range for their target. Navigation must neither
    // cancel a confirmed delete nor clear an unrelated device's chart.
    const origin = selection.current;
    setClearError(null);
    setClearing(true);
    try {
      if (scope === "all") await clearAllDeviceHistory();
      else await clearDeviceHistory(selectedDeviceId);
      if (!selection.current || (scope === "device" && selection.current.deviceId !== selectedDeviceId)) return;
      activeRead.current?.abort();
      setLoading(false);
      setError(null);
      setSnapshot(null);
    } catch (err) {
      if (selection.current === origin) {
        const detail = err instanceof Error ? err.message : "Check your connection.";
        setClearError(`Could not confirm history deletion. ${detail} Check the history before trying again.`);
      }
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="flex flex-col h-full gap-3">
      {/* Controls bar */}
      <div className="flex items-center gap-3 flex-wrap">
        {/* Device selector */}
        <select
          aria-label="History device"
          value={selectedDeviceId}
          onChange={(e) => setRequestedDeviceId(e.target.value)}
          className="max-w-full bg-[#1A2330] text-[#E6EDF3] text-sm border border-[#2A3441] rounded-lg px-3 py-1.5 outline-none focus:border-[#3BA4FF] transition-colors duration-200"
          style={{ fontFamily: "Inter, sans-serif" }}
        >
          <option value="">Select device…</option>
          {deviceList.map((d) => (
            <option key={d.id} value={d.id}>
              {manageHistory ? `${d.name} (${d.id})` : d.name}
            </option>
          ))}
        </select>

        {/* Time range selector */}
        <div className="flex items-center rounded-lg border border-[#2A3441] overflow-hidden">
          {(Object.keys(TIME_RANGES) as Array<keyof typeof TIME_RANGES>).map(range => (
            <button
              key={range}
              onClick={() => setTimeRange(range)}
              aria-pressed={timeRange === range}
              className="px-3 py-1.5 text-xs font-medium transition-all duration-200"
              style={{
                fontFamily: "Inter, sans-serif",
                background: timeRange === range ? "#3BA4FF" : "transparent",
                color: timeRange === range ? "#0B0F14" : "#9AA6B2",
              }}
            >
              {range}
            </button>
          ))}
        </div>

        {/* Refresh button */}
        <button
          onClick={() => { void loadHistory(); }}
          disabled={loading || !selectedDeviceId}
          className="p-1.5 rounded-lg border border-[#2A3441] text-[#9AA6B2] hover:text-[#E6EDF3] hover:border-[#3BA4FF] transition-all duration-200 disabled:opacity-50"
          title="Refresh"
        >
          <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
        </button>

        <div className="flex-1" />

        {/* Device type badge */}
        {selectedDevice && (
          <span
            className="text-[10px] uppercase tracking-wider px-2 py-0.5 rounded-full border border-[#2A3441]"
            style={{ color: "#6B7785", fontFamily: "Inter, sans-serif" }}
          >
            {selectedDevice.type}
          </span>
        )}
      </div>

      {history.length > 0 && !error && (
        <p className="text-xs text-[#A7B6C5]">
          {history.length === RANGE_LIMIT && "Showing the latest "}{history.length} retained {history.length === 1 ? "snapshot" : "snapshots"} ·{" "}
          <SnapshotTime at={history[history.length - 1].timestamp} />
          {history.length > 1 && <> – <SnapshotTime at={history[0].timestamp} /></>}
          {history.length === RANGE_LIMIT && " · Earlier snapshots may be omitted."}
        </p>
      )}

      {/* Chart area */}
      <div className="flex-1 min-h-0 relative">
        {!selectedDeviceId ? (
          <div className="flex flex-col items-center justify-center h-full gap-2 rounded-xl" style={{ background: "#0B0F14" }}>
            <LineChart size={32} className="text-[#6B7785]" />
            <span className="text-sm text-[#6B7785]">Select a device to view history</span>
          </div>
        ) : error ? (
          <div className="flex items-center justify-center h-full rounded-xl" style={{ background: "#0B0F14" }}>
            <span className="text-sm text-[#EF4444]">{error}</span>
          </div>
        ) : (
          <StateHistoryChart data={history} bounds={snapshot?.bounds} height={240} />
        )}
      </div>

      {manageHistory && (
        <section className="space-y-2 border-t border-[#30363D] pt-4">
          <h3 className="font-semibold text-[#E6EDF3]">Clear device history</h3>
          <p className="text-sm text-[#A7B6C5]">
            This permanently removes device snapshots for every time range across all tabs.
            Collections and automation records stay intact.
          </p>
          {clearError && <p role="alert" className="text-sm text-[#FCA5A5]">{clearError}</p>}
          <div className="flex flex-wrap gap-3">
            {selectedDevice && history.length > 0 && (
              <button
                onClick={() => { void handleClear("device"); }}
                disabled={clearing}
                title={`Clear history for ${selectedDevice.name}`}
                className="flex items-center gap-2 rounded-lg border border-[#6B7785] px-3 py-2 text-sm text-[#E6EDF3] hover:border-[#EF4444] disabled:opacity-50"
              >
                <Trash2 size={14} /> Clear history for selected device
              </button>
            )}
            <button
              onClick={() => { void handleClear("all"); }}
              disabled={clearing}
              className="rounded-lg border border-[#EF4444] px-3 py-2 text-sm text-[#FCA5A5] hover:bg-[#EF4444]/10 disabled:opacity-50"
            >
              Clear history for all devices
            </button>
          </div>
        </section>
      )}
    </div>
  );
}

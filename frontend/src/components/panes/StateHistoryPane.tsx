// frontend/src/components/panes/StateHistoryPane.tsx — Dashboard pane for device state history

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LineChart, RefreshCw, Trash2 } from "lucide-react";
import type { PaneConfig } from "../../types/dashboard";
import { useDeviceStore } from "../../store/device-store";
import { fetchDeviceHistory, clearDeviceHistory, clearAllDeviceHistory, type HistoryEntry } from "../../lib/api-client";
import { StateHistoryChart } from "../StateHistoryChart";

interface StateHistoryPaneConfig {
  deviceId?: string;
  timeRange?: "15m" | "1h" | "6h" | "24h";
}

const TIME_RANGES: { label: string; value: StateHistoryPaneConfig["timeRange"] }[] = [
  { label: "15m", value: "15m" },
  { label: "1h", value: "1h" },
  { label: "6h", value: "6h" },
  { label: "24h", value: "24h" },
];

function timeRangeToLimit(range: StateHistoryPaneConfig["timeRange"]): number {
  switch (range) {
    case "15m": return 30;
    case "1h": return 60;
    case "6h": return 100;
    case "24h": return 200;
    default: return 60;
  }
}

interface Props {
  config: PaneConfig;
  paneId?: string;
}

export function StateHistoryPane({ config }: Props) {
  const paneConfig = config as PaneConfig & StateHistoryPaneConfig;
  const devices = useDeviceStore((s) => s.devices);
  const deviceList = useMemo(() => Object.values(devices), [devices]);

  const [requestedDeviceId, setRequestedDeviceId] = useState<string>(
    paneConfig.deviceId ?? "",
  );
  // Keep the requested ID through a registry refresh, but never show or
  // clear its history under a selector that cannot identify the device.
  const selectedDeviceId = Object.hasOwn(devices, requestedDeviceId) ? requestedDeviceId : "";
  const [timeRange, setTimeRange] = useState<StateHistoryPaneConfig["timeRange"]>(
    paneConfig.timeRange ?? "1h",
  );
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeRead = useRef<AbortController | null>(null);
  const selection = useRef<{ deviceId: string } | null>(null);
  const [clearing, setClearing] = useState(false);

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
      const limit = timeRangeToLimit(timeRange);
      const data = await fetchDeviceHistory(selectedDeviceId, limit, request.signal);
      if (!request.signal.aborted) setHistory(data);
    } catch (err) {
      if (request.signal.aborted) return;
      setError((err as Error).message);
      setHistory([]);
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }, [selectedDeviceId, timeRange]);

  // Clear the previous selection before the browser paints its new label.
  useLayoutEffect(() => {
    selection.current = { deviceId: selectedDeviceId };
    setHistory([]);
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
    if (clearing || (scope === "device" && !selectedDeviceId)) return;
    const name = selectedDevice?.name ?? selectedDeviceId;
    const message = scope === "all"
      ? "Clear history for ALL devices? This cannot be undone."
      : `Clear all history for ${name}?`;
    if (!confirm(message)) return;
    // Deletes affect every range for their target. Navigation must neither
    // cancel a confirmed delete nor clear an unrelated device's chart.
    const origin = selection.current;
    setClearing(true);
    try {
      if (scope === "all") await clearAllDeviceHistory();
      else await clearDeviceHistory(selectedDeviceId);
      if (!selection.current || (scope === "device" && selection.current.deviceId !== selectedDeviceId)) return;
      activeRead.current?.abort();
      setLoading(false);
      setError(null);
      setHistory([]);
    } catch (err) {
      if (selection.current === origin) setError((err as Error).message);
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
          className="bg-[#1A2330] text-[#E6EDF3] text-sm border border-[#2A3441] rounded-lg px-3 py-1.5 outline-none focus:border-[#3BA4FF] transition-colors duration-200"
          style={{ fontFamily: "Inter, sans-serif" }}
        >
          <option value="">Select device…</option>
          {deviceList.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>

        {/* Time range selector */}
        <div className="flex items-center rounded-lg border border-[#2A3441] overflow-hidden">
          {TIME_RANGES.map((tr) => (
            <button
              key={tr.value}
              onClick={() => setTimeRange(tr.value)}
              className="px-3 py-1.5 text-xs font-medium transition-all duration-200"
              style={{
                fontFamily: "Inter, sans-serif",
                background: timeRange === tr.value ? "#3BA4FF" : "transparent",
                color: timeRange === tr.value ? "#0B0F14" : "#9AA6B2",
              }}
            >
              {tr.label}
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

        {/* Clear device history */}
        {selectedDeviceId && history.length > 0 && (
          <button
            onClick={() => { void handleClear("device"); }}
            disabled={clearing}
            className="p-1.5 rounded-lg border border-[#2A3441] text-[#9AA6B2] hover:text-[#EF4444] hover:border-[#EF4444] transition-all duration-200"
            title={`Clear history for ${selectedDevice?.name ?? selectedDeviceId}`}
          >
            <Trash2 size={14} />
          </button>
        )}

        {/* Spacer pushes clear-all to the right */}
        <div className="flex-1" />

        {/* Clear all history */}
        <button
          onClick={() => { void handleClear("all"); }}
          disabled={clearing}
          className="text-[10px] px-2 py-1 rounded-lg border border-[#2A3441] text-[#6B7785] hover:text-[#EF4444] hover:border-[#EF4444] transition-all duration-200"
          style={{ fontFamily: "Inter, sans-serif" }}
        >
          Clear All
        </button>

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
          <StateHistoryChart data={history} height={240} />
        )}
      </div>
    </div>
  );
}
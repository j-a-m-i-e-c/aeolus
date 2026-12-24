// frontend/src/components/panes/MetricsChartsPane.tsx — Dashboard pane displaying metrics history sparkline charts

import { useEffect, useState } from "react";
import { BarChart3, Database } from "lucide-react";
import type { PaneConfig } from "../../types/dashboard";
import { useMetricsHistoryStore } from "../../store/metrics-history-store";
import { useDataStoreStore } from "../../store/data-store-store";
import { TimeRangeSelector } from "../TimeRangeSelector";
import { MetricSparkline } from "../MetricSparkline";

interface Props {
  config: PaneConfig;
  paneId?: string;
}

/** Chart definitions mapping metric keys to display labels and units */
const COMMON_CHARTS = [
  { key: "mqttMessageRate", label: "MQTT Message Rate", unit: "msg/s" },
  { key: "memoryUsageMb", label: "Memory Usage", unit: "MiB" },
  { key: "eventLoopLagMs", label: "Event Loop Lag", unit: "ms" },
] as const;

const LIVE_CHARTS = [
  ...COMMON_CHARTS,
  { key: "automationExecutionRate", label: "Automation Execution Rate", unit: "/s" },
  { key: "httpRequestRate", label: "HTTP Request Rate", unit: "req/s" },
] as const;

const HISTORY_CHARTS = [
  ...COMMON_CHARTS,
  { key: "totalExecutions", label: "Automation Runs", unit: "per window" },
  { key: "totalRequests", label: "HTTP Requests", unit: "per window" },
] as const;

// Every instance displays the same store. Closing one pane must not
// invalidate the current request for another pane on the dashboard.
let mountedPanes = 0;

export function MetricsChartsPane({ config: _config, paneId: _paneId }: Props) {
  const { timeRange, chartData, bounds, loading, error, setTimeRange, startPolling, stopPolling } =
    useMetricsHistoryStore();
  const charts = timeRange === "1h" ? LIVE_CHARTS : HISTORY_CHARTS;

  const dataStoreEnabled = useDataStoreStore((s) => s.enabled);
  const configUnknown = useDataStoreStore((s) => s.config === null);
  const [checking, setChecking] = useState(configUnknown);
  const fetchDataStoreConfig = useDataStoreStore((s) => s.fetchConfig);

  // Fetch DataStore config on mount to know if it's enabled
  useEffect(() => {
    let mounted = true;
    const check = async () => {
      await fetchDataStoreConfig();
      if (mounted) setChecking(false);
    };
    void check();
    return () => { mounted = false; };
  }, [fetchDataStoreConfig]);

  useEffect(() => {
    if (!dataStoreEnabled) return;
    mountedPanes++;
    if (mountedPanes === 1) startPolling();
    return () => {
      mountedPanes--;
      if (mountedPanes === 0) stopPolling();
    };
  }, [dataStoreEnabled, startPolling, stopPolling]);

  // A missing or unauthorized settings read does not establish that storage is off.
  if (configUnknown) {
    return checking
      ? <p role="status" className="p-4 text-sm text-[#A7B6C5]">Checking Data Store settings…</p>
      : <p role="alert" className="p-4 text-sm text-amber-300">Could not read Data Store settings.</p>;
  }

  if (!dataStoreEnabled) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-3 p-6">
        <Database size={32} className="text-[#6B7785]" />
        <span
          className="text-sm text-[#9AA6B2] text-center"
          style={{ fontFamily: "Inter, sans-serif" }}
        >
          Metrics history requires Data Store
        </span>
      </div>
    );
  }

  const hasResults = Object.keys(chartData).length > 0;
  return (
    <div className="flex h-full flex-col gap-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-medium text-[#E6EDF3]">
          <BarChart3 size={16} aria-hidden="true" /> Metrics History
        </h2>
        <TimeRangeSelector value={timeRange} onChange={setTimeRange} />
      </div>

      {error && (
        <div role="alert" className="text-sm text-amber-300">
          {!hasResults && <p>Failed to load metrics history</p>}
          <p>{error}</p>
        </div>
      )}
      {hasResults && (
        <p className="text-xs text-[#A7B6C5]">
          {timeRange === "1h"
            ? "Live samples"
            : "Window ends · blue shows averages or counts, cyan shows peaks and red marks spikes"}
          {" · "}Blank intervals have no plotted observations. Expand a chart for exact readings.
        </p>
      )}
      <div aria-busy={loading} className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,max(17rem,30%)),1fr))] gap-4">
        {loading && !hasResults ? (
          <>
            <span role="status" className="sr-only">Loading metrics history</span>
            {charts.map(def => (
              <div key={def.key} aria-hidden="true" className="h-40 animate-pulse rounded-lg bg-[#121821]" />
            ))}
          </>
        ) : hasResults && bounds && charts.map(def => {
          const data = chartData[def.key];
          return (
            <MetricSparkline
              key={def.key}
              label={def.label}
              unit={def.unit}
              history={timeRange !== "1h"}
              bounds={bounds}
              unavailable={!data ? (loading ? "Loading…" : "Data unavailable") : undefined}
              data={data?.points ?? []}
              peakData={data?.peakPoints}
              spikes={data?.spikes}
              currentValue={data?.currentValue}
              sampledFrom={data?.sampledFrom}
            />
          );
        })}
      </div>
    </div>
  );
}

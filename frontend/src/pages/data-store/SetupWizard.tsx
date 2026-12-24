// frontend/src/pages/data-store/SetupWizard.tsx — Setup wizard for enabling the Data Store

import { StorageConflict } from "./StorageConflict";
import { useState, useEffect, useId } from "react";
import { Database, HardDrive, Settings, Check, Info, Cpu, Share2 } from "lucide-react";
import { useDataStoreStore, validStorageLimits, type StorageLimits } from "../../store/data-store-store";
import { useReadOnlyDemo } from "../../hooks/useReadOnlyDemo";
import { API_URL } from "../../lib/env";
import { authFetch } from "../../lib/auth-fetch";

// ---- Types ----

interface SystemInfo {
  diskAvailableGb: number;
  totalRamGb: number;
  currentDbSizeMb: number;
}

// ---- Tier-based defaults ----

function getRecommendedDefaults(diskGb: number): StorageLimits {
  if (diskGb < 8) {
    return { maxStorageMb: 200, maxRecordsPerCollection: 50000, maxCollections: 50 };
  }
  if (diskGb <= 32) {
    return { maxStorageMb: 500, maxRecordsPerCollection: 100000, maxCollections: 50 };
  }
  return { maxStorageMb: 2000, maxRecordsPerCollection: 500000, maxCollections: 50 };
}

function getTierLabel(diskGb: number): string {
  if (diskGb < 8) return "Constrained (< 8 GB free)";
  if (diskGb <= 32) return "Standard (8–32 GB free)";
  return "Generous (> 32 GB free)";
}

export function SetupWizard() {
  // A disabled store can still have limits saved by another administrator.
  // A new revision must not silently inherit a previous revision's proposal.
  const revision = useDataStoreStore(s => s.config?.revision);
  return <SetupForm key={revision} />;
}

function SetupForm() {
  const id = useId();
  const readOnly = useReadOnlyDemo();
  const current = useDataStoreStore(s => s.config);
  const read = useDataStoreStore(s => s.configRead);
  const write = useDataStoreStore(s => s.configWrite);
  const saveConfig = useDataStoreStore(s => s.saveConfig);
  const fetchConfig = useDataStoreStore(s => s.fetchConfig);
  const setup = write?.operation === "enable" ? write : null;
  const enabling = setup?.status === "pending";
  const locked = !current || current.enabled || read !== "ready" || write?.status === "pending";

  // System info — fetched from stats or use placeholders
  const [systemInfo, setSystemInfo] = useState<SystemInfo>({
    diskAvailableGb: 16,
    totalRamGb: 4,
    currentDbSizeMb: 12,
  });

  const [config, setConfig] = useState<StorageLimits>(() => ({
    ...(current?.revision && validStorageLimits(current) ? current : getRecommendedDefaults(systemInfo.diskAvailableGb)),
    ...(locked && setup?.status !== "conflict" && setup?.changes),
  }));
  const valid = validStorageLimits(config);

  // Try to fetch system info from stats endpoint on mount
  useEffect(() => {
    const controller = new AbortController();
    async function loadSystemInfo() {
      try {
        const res = await authFetch(`${API_URL}/api/data-store/stats`, { signal: controller.signal });
        if (res.ok) {
          const stats = await res.json();
          if (!controller.signal.aborted && Number.isFinite(stats?.estimatedStorageMb)) {
            setSystemInfo((prev) => ({
              ...prev,
              currentDbSizeMb: stats.estimatedStorageMb,
            }));
          }
        }
      } catch {
        // Stats endpoint may not be available yet — use placeholders
      }
    }
    void loadSystemInfo();
    return () => controller.abort();
  }, []);

  const handleEnable = () => {
    if (!current || readOnly || locked || !valid) return;
    void saveConfig(current, config, "enable");
  };

  const tierLabel = getTierLabel(systemInfo.diskAvailableGb);

  return (
    <div className="max-w-2xl mx-auto py-8 px-4 space-y-6">
      {/* Header */}
      <div className="text-center space-y-3">
        <div className="w-14 h-14 rounded-xl bg-primary/10 flex items-center justify-center mx-auto">
          <Database size={28} className="text-primary" />
        </div>
        <h1 className="text-2xl font-bold text-[#E6EDF3]">Record historical observations</h1>
        <p className="text-sm text-[#6B7785] max-w-md mx-auto">
          Set storage limits, then Aeolus can keep time-series Collections on this device.
        </p>
      </div>

      {/* Explanation card. This is deliberately about history ONLY: Shared Automation
          State is a separate, core facility already available and needing no setup. */}
      <div className="bg-[#161B22] border border-[#30363D] rounded-xl p-5 space-y-3">
        <div className="flex items-center gap-2">
          <Info size={16} className="text-primary" />
          <h2 className="text-sm font-semibold text-[#E6EDF3]">What this enables</h2>
        </div>
        <p className="text-xs text-[#9AA6B2] leading-relaxed">
          Collections record observations over time — energy readings, irrigation logs, sensor
          history — with timestamps, tags, aggregation queries and charts. Because history
          accumulates without bound, it needs retention and storage limits before it starts, which
          is why it is off until you configure it.
        </p>
        <div className="rounded-lg border border-[#30363D] bg-[#0D1117] px-3 py-2.5">
          <div className="flex items-center gap-2 text-xs font-semibold text-[#E6EDF3]">
            <Share2 size={13} className="text-[#3BA4FF]" /> Shared Automation State is already available
          </div>
          <p className="mt-1 text-xs leading-relaxed text-[#6B7785]">
            Durable current values that automations share need no setup and are not affected by
            this. Use Collections when you want the history as well as the latest value.
          </p>
        </div>
        <p className="text-xs text-[#6B7785] leading-relaxed">
          Retention policies automatically prune old records to keep storage manageable. You can
          configure per-collection retention or rely on the global storage limit.
        </p>
      </div>

      {/* System info card */}
      <div className="bg-[#161B22] border border-[#30363D] rounded-xl p-5 space-y-4">
        <div className="flex items-center gap-2">
          <Settings size={16} className="text-[#9AA6B2]" />
          <h2 className="text-sm font-semibold text-[#E6EDF3]">System Information</h2>
        </div>
        <div className="grid grid-cols-3 gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-1.5">
              <HardDrive size={12} className="text-[#6B7785]" />
              <span className="text-[10px] text-[#6B7785] uppercase tracking-wider">Disk Available</span>
            </div>
            <p className="text-lg font-semibold text-[#E6EDF3]">{systemInfo.diskAvailableGb} GB</p>
          </div>
          <div className="space-y-1">
            <div className="flex items-center gap-1.5">
              <Cpu size={12} className="text-[#6B7785]" />
              <span className="text-[10px] text-[#6B7785] uppercase tracking-wider">Total RAM</span>
            </div>
            <p className="text-lg font-semibold text-[#E6EDF3]">{systemInfo.totalRamGb} GB</p>
          </div>
          <div className="space-y-1">
            <div className="flex items-center gap-1.5">
              <Database size={12} className="text-[#6B7785]" />
              <span className="text-[10px] text-[#6B7785] uppercase tracking-wider">Current DB</span>
            </div>
            <p className="text-lg font-semibold text-[#E6EDF3]">{systemInfo.currentDbSizeMb} MB</p>
          </div>
        </div>
        <div className="text-xs text-[#6B7785]">
          Detected tier: <span className="text-primary font-medium">{tierLabel}</span>
        </div>
      </div>

      {/* Configuration form card */}
      <div className="bg-[#161B22] border border-[#30363D] rounded-xl p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-[#E6EDF3]">Storage Configuration</h2>
          <button
            disabled={locked}
            onClick={() => setConfig(getRecommendedDefaults(systemInfo.diskAvailableGb))}
            className="text-[10px] text-primary hover:text-primary/80 transition-colors"
          >
            Reset to recommended
          </button>
        </div>

        <div className="space-y-4">
          {/* Max Storage */}
          <div className="space-y-1.5">
            <label htmlFor={`${id}-maxStorageMb`} className="text-[10px] text-[#6B7785] uppercase tracking-wider block">
              Maximum Storage (MB)
            </label>
            <input
              id={`${id}-maxStorageMb`}
              disabled={locked}
              type="number"
              min={0}
              step="any"
              max={10000}
              value={config.maxStorageMb}
              onChange={(e) =>
                setConfig((prev) => ({ ...prev, maxStorageMb: Number(e.target.value) || 0 }))
              }
              className="w-full text-sm bg-[#0D1117] border border-[#30363D] rounded-lg px-3 py-2 text-[#E6EDF3] font-mono focus:outline-none focus:border-primary transition-colors"
            />
            <p className="text-[10px] text-[#6B7785]">
              Approximate disk budget for history. As it fills, the oldest records are evicted across collections.
            </p>
          </div>

          {/* Max Records Per Collection */}
          <div className="space-y-1.5">
            <label htmlFor={`${id}-maxRecordsPerCollection`} className="text-[10px] text-[#6B7785] uppercase tracking-wider block">
              Max Records Per Collection
            </label>
            <input
              id={`${id}-maxRecordsPerCollection`}
              disabled={locked}
              type="number"
              min={1}
              max={10000000}
              value={config.maxRecordsPerCollection}
              onChange={(e) =>
                setConfig((prev) => ({
                  ...prev,
                  maxRecordsPerCollection: Number(e.target.value) || 0,
                }))
              }
              className="w-full text-sm bg-[#0D1117] border border-[#30363D] rounded-lg px-3 py-2 text-[#E6EDF3] font-mono focus:outline-none focus:border-primary transition-colors"
            />
            <p className="text-[10px] text-[#6B7785]">
              When exceeded, oldest records are automatically evicted (FIFO) to make room for new writes.
            </p>
          </div>

          {/* Max Collections */}
          <div className="space-y-1.5">
            <label htmlFor={`${id}-maxCollections`} className="text-[10px] text-[#6B7785] uppercase tracking-wider block">
              Max Collections
            </label>
            <input
              id={`${id}-maxCollections`}
              disabled={locked}
              type="number"
              min={1}
              max={1000}
              value={config.maxCollections}
              onChange={(e) =>
                setConfig((prev) => ({ ...prev, maxCollections: Number(e.target.value) || 0 }))
              }
              className="w-full text-sm bg-[#0D1117] border border-[#30363D] rounded-lg px-3 py-2 text-[#E6EDF3] font-mono focus:outline-none focus:border-primary transition-colors"
            />
            <p className="text-[10px] text-[#6B7785]">
              Maximum number of named collections that can be created.
            </p>
          </div>
        </div>
      </div>

      {readOnly && <p className="text-xs text-[#72B7E6]">Public demo. You can explore storage settings without enabling history.</p>}
      {!valid && <p role="alert" className="text-xs text-amber-300">
        Enter a positive storage limit up to 10,000 MB, 1 to 10,000,000 whole records per collection and 1 to 1,000 whole collections.
      </p>}
      <StorageConflict />
      {read === "loading" && <p role="status">Refreshing configuration…</p>}
      {read === "failed" && (
        <p role="alert" className="text-xs text-amber-300">
          {setup?.status === "confirmed" && "Historical Collections enabled. "}
          {setup?.status === "unknown" && "Could not confirm whether historical Collections were enabled. "}
          Could not refresh the configuration. Check the current settings before making another change.{" "}
          <button className="underline" onClick={() => { void fetchConfig(); }}>Refresh configuration</button>
        </p>
      )}
      {read === "ready" && setup && setup.status !== "conflict" && !enabling && !current?.enabled && (
        <p role="alert" className="text-xs text-amber-300">
          {setup.status === "forbidden" && "You do not have permission to enable historical Collections."}
          {setup.status === "refused" && "The server refused to enable historical Collections."}
          {setup.status === "unknown" && "Could not confirm the change. The current configuration shows history is disabled."}
          {setup.status === "confirmed" && "The server accepted setup, but the current configuration shows history is disabled."}
        </p>
      )}

      {/* Enable button */}
      <button
        onClick={handleEnable}
        disabled={locked || !valid || readOnly}
        className="w-full flex items-center justify-center gap-2 bg-primary hover:bg-primary/90 text-white rounded-lg px-4 py-3 text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {enabling ? (
          <>
            <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
            Enabling…
          </>
        ) : (
          <>
            <Check size={16} />
            Enable historical Collections
          </>
        )}
      </button>
    </div>
  );
}

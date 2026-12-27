// frontend/src/pages/data-store/DataExplorer.tsx — The Data page: Collections,
// Shared Automation State, Device History, Storage Settings
//
// Device history and Shared Automation State are independent of Collections.
//
//   Collections               optional historical observations, retention-bounded
//   Shared Automation State   durable current values automations share — always available
//   Device History            site-wide device snapshots and removal (admins)
//   Storage Settings          configuration for historical Collections
//
// Collections leads because it is what an operator usually came for: records,
// charts, exports. Shared Automation State is mostly machine-to-machine
// coordination that a human inspects occasionally rather than browses.
//
// It is called "Shared Automation State" rather than "Shared State" because
// Aeolus already has Automation State — the private per-automation store — and
// naming them as siblings is what makes the distinction legible: one is private
// to an automation, the other is shared between them. "Shared State" alone never
// said shared between what. The sandbox global stays `shared` and the route stays
// `/api/shared-state`; ADR-0016 §4.2 already settled that code and storage names
// need not drive the product vocabulary.
//
// Shared Automation State is NOT a storage mode of the Data Store. It is core
// state that happens to be persisted in the same database.

import { lazy, Suspense, useEffect, useState } from "react";
import {
  Database,
  Layers,
  History,
  Settings,
  Share2,
  AlertTriangle,
  AlertCircle,
  LockKeyhole,
} from "lucide-react";
import { useAuthStore } from "../../store/auth-store";
import { useDataStoreStore } from "../../store/data-store-store";
import { ESTIMATED_BYTES_PER_RECORD } from "./history-budget";
import { CollectionsTab } from "./CollectionsTab";
import { SharedStateExplorer } from "./SharedStateExplorer";
import { HistoryMeasurement } from "./HistoryMeasurement";
import { SettingsPanel } from "./SettingsPanel";
import { SetupWizard } from "./SetupWizard";
import { useReadOnlyDemo } from "../../hooks/useReadOnlyDemo";

type Tab = "collections" | "shared-state" | "device-history" | "storage";

// Keep the chart out of the initial dashboard bundle.
const DeviceHistory = lazy(async () => {
  const pane = await import("../../components/panes/StateHistoryPane").catch(() => null);
  return { default: pane?.StateHistoryPane ?? HistoryUnavailable };
});

function HistoryUnavailable() {
  return <p role="alert">Device history could not load. Check your connection and reload the page.</p>;
}

export function DataExplorer() {
  const readOnly = useReadOnlyDemo();
  const admin = useAuthStore(s => s.user?.role === "admin");
  // Lands on Collections, the reason most operators opened this page. When history
  // is off this shows its own enable prompt, which is a useful first thing to see
  // rather than a dead end — and the amber dot on the tab says so before you click.
  const [selectedTab, setActiveTab] = useState<Tab>("collections");
  const manageHistory = admin && !readOnly;
  const activeTab = selectedTab === "device-history" && !manageHistory ? "collections" : selectedTab;

  const fetchStats = useDataStoreStore((s) => s.fetchStats);
  const fetchCollections = useDataStoreStore((s) => s.fetchCollections);
  const fetchSharedStateBuckets = useDataStoreStore((s) => s.fetchSharedStateBuckets);
  const selectCollection = useDataStoreStore((s) => s.selectCollection);
  const stats = useDataStoreStore((s) => s.stats);
  const enabled = useDataStoreStore((s) => s.enabled);

  // Entering the Data page always lands on its home view. `selectedCollection`
  // lives in a module-level store that outlives this route, so without an
  // explicit reset, navigating to another tab and back would silently restore
  // the last-viewed collection detail instead of the collections list.
  useEffect(() => {
    selectCollection(null);
    // The store owns the requests, including their error and staleness checks.
    void fetchStats();
    void fetchCollections();
    void fetchSharedStateBuckets();
  }, [selectCollection, fetchStats, fetchCollections, fetchSharedStateBuckets]);

  // Determine storage warning level
  const storagePercent = stats?.storagePercent ?? 0;
  const storageWarning =
    storagePercent >= 95
      ? "critical"
      : storagePercent >= 80
        ? "warning"
        : "normal";

  const tabs: { id: Tab; label: string; icon: React.ReactNode }[] = [
    { id: "collections", label: "Collections", icon: <Layers size={14} /> },
    { id: "shared-state", label: "Shared Automation State", icon: <Share2 size={14} /> },
  ];
  if (manageHistory) tabs.push({ id: "device-history", label: "Device History", icon: <History size={14} /> });
  tabs.push({ id: "storage", label: "Storage Settings", icon: <Settings size={14} /> });

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-[#E6EDF3]">Data</h1>
          <p className="mt-1 text-sm text-[#6B7785]">
            The history your automations record, and the current values they share with each other.
          </p>
        </div>
      </div>

      {readOnly && (
        <div className="flex items-start gap-3 rounded-xl border border-[#31506A] bg-[#0D1822] px-4 py-3">
          <LockKeyhole size={17} className="mt-0.5 shrink-0 text-[#72B7E6]" />
          <div>
            <div className="text-xs font-semibold uppercase tracking-[0.12em] text-[#8CC9F0]">
              Public demo · read only
            </div>
            <p className="mt-1 text-xs leading-relaxed text-[#8B9AAA]">
              Aeolus keeps historical measurements and shared current values locally on the edge device.
              Open Storage Settings to explore the history budget and record limits without saving changes.
            </p>
          </div>
        </div>
      )}

      {/* Summary Bar */}
      <div className="bg-[#161B22] border border-[#30363D] rounded-xl p-4">
        {/* Ordered to match the tabs: the history figures, then the shared values. */}
        <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
          {/* Collections */}
          <div className="space-y-1">
            <div className="flex items-center gap-1.5">
              <Layers size={12} className="text-[#6B7785]" />
              <span className="text-[10px] text-[#6B7785] uppercase tracking-wider">
                Collections
              </span>
            </div>
            <p className="text-lg font-semibold text-[#E6EDF3]">
              {stats?.totalCollections ?? 0}
            </p>
          </div>

          {/* Records */}
          <div className="space-y-1">
            <div className="flex items-center gap-1.5">
              <Database size={12} className="text-[#6B7785]" />
              <span className="text-[10px] text-[#6B7785] uppercase tracking-wider">
                Records
              </span>
            </div>
            <p className="text-lg font-semibold text-[#E6EDF3]">
              {stats?.totalRecords?.toLocaleString() ?? 0}
            </p>
          </div>

          {/* Shared values */}
          <div className="space-y-1">
            <div className="flex items-center gap-1.5">
              <Share2 size={12} className="text-[#6B7785]" />
              <span className="text-[10px] text-[#6B7785] uppercase tracking-wider">
                Shared Values
              </span>
            </div>
            <p className="text-lg font-semibold text-[#E6EDF3]">
              {stats?.totalBucketEntries ?? 0}
            </p>
          </div>

          {/* Historical storage usage. Shared Automation State is bounded by its
              own per-value and total-entry limits, not by this budget, so it is
              deliberately not counted here. */}
          <div className="col-span-2 space-y-1.5">
            <div className="flex items-center gap-1.5">
              {storageWarning === "critical" ? (
                <AlertCircle size={12} className="text-[#EF4444]" />
              ) : storageWarning === "warning" ? (
                <AlertTriangle size={12} className="text-[#F59E0B]" />
              ) : (
                <Database size={12} className="text-[#6B7785]" />
              )}
              <span className="text-[10px] text-[#6B7785] uppercase tracking-wider">
                Estimated history budget
              </span>
            </div>
            {!enabled ? (
              <p className="text-[10px] text-[#6B7785]">Not recording Collections</p>
            ) : stats && Number.isFinite(stats.estimatedStorageMb) && Number.isFinite(stats.maxStorageMb) ? (
              <>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#0D1117]">
                  <div
                    className={`h-full rounded-full transition-all ${
                      storageWarning === "critical"
                        ? "bg-[#EF4444]"
                        : storageWarning === "warning"
                          ? "bg-[#F59E0B]"
                          : "bg-primary"
                    }`}
                    style={{ width: `${Math.min(100, storagePercent)}%` }}
                  />
                </div>
                <p className="text-[10px] text-[#6B7785]">
                  {stats.estimatedStorageMb.toFixed(1)} MB of {stats.maxStorageMb} MB · {ESTIMATED_BYTES_PER_RECORD} bytes per record
                </p>
              </>
            ) : (
              <p className="text-[10px] text-[#6B7785]">Estimate unavailable</p>
            )}
          </div>
        </div>
      </div>

      {/* Tab Switcher */}
      <div className="flex flex-wrap items-center gap-1 bg-[#161B22] border border-[#30363D] rounded-lg p-1">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
              activeTab === tab.id
                ? "bg-primary text-white"
                : "text-[#9AA6B2] hover:text-[#E6EDF3] hover:bg-[#0D1117]"
            }`}
          >
            {tab.icon}
            {tab.label}
            {/* An amber dot marks the optional feature that is switched off, so the
                empty Collections tab reads as a choice rather than a fault. */}
            {tab.id === "collections" && !enabled && (
              <span className="ml-0.5 h-1.5 w-1.5 rounded-full bg-[#F59E0B]" title="Historical Collections are not enabled" />
            )}
          </button>
        ))}
      </div>

      {/* Tab Content */}
      {activeTab === "collections" && (
        <CollectionsTab onConfigure={() => setActiveTab("storage")} />
      )}
      {activeTab === "shared-state" && <SharedStateExplorer />}
      {activeTab === "device-history" && (
        <section className="space-y-4 rounded-xl border border-[#30363D] bg-[#161B22] p-4">
          <h2 className="text-lg font-semibold text-[#E6EDF3]">Device History</h2>
          <Suspense fallback={<p role="status">Loading device history…</p>}>
            <DeviceHistory config={{}} manageHistory />
          </Suspense>
        </section>
      )}
      {/* Storage is where historical accumulation is configured: the setup flow
          before it is enabled, the live limits afterwards. */}
      {activeTab === "storage" && (
        <>
          {admin && !readOnly && <HistoryMeasurement />}
          {enabled ? <SettingsPanel /> : <SetupWizard />}
        </>
      )}
    </div>
  );
}

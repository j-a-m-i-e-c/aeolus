// frontend/src/pages/data-store/CollectionList.tsx — Card grid of collections with creation form

import { ESTIMATED_BYTES_PER_RECORD } from "./history-budget";
import { useMemo, type Ref } from "react";
import {
  Plus,
  Clock,
  Database,
  Calendar,
  HardDrive,
  X,
  Activity,
} from "lucide-react";
import { useDataStoreStore } from "../../store/data-store-store";
import { createBlocked, useCollectionCreateStore } from "../../store/collection-create-store";
import { useReadOnlyDemo } from "../../hooks/useReadOnlyDemo";

/** Collections with this prefix are system/internal (observability) */
const SYSTEM_COLLECTION_PREFIX = "_metrics:";

/**
 * Format retention days into a human-readable string.
 * Handles fractional days (e.g., 0.00694 days = 10 minutes).
 */
function formatRetention(retentionDays: number | null): string {
  if (!retentionDays) return "Forever";

  const totalMinutes = Math.round(retentionDays * 24 * 60);

  if (totalMinutes < 60) return `${totalMinutes}m retention`;
  if (totalMinutes < 1440) return `${Math.round(totalMinutes / 60)}h retention`;
  return `${Math.round(retentionDays)}d retention`;
}

export function CollectionList({ cardRef, returnTo, onOpen }: {
  cardRef?: Ref<HTMLButtonElement>;
  returnTo?: string;
  onOpen?: () => void;
}) {
  const readOnly = useReadOnlyDemo();
  const collections = useDataStoreStore((s) => s.collections);
  const selectCollection = useDataStoreStore((s) => s.selectCollection);
  const fetchCollections = useDataStoreStore((s) => s.fetchCollections);

  const openCollection = (name: string) => {
    onOpen?.();
    selectCollection(name);
  };

  const replaced = useDataStoreStore(s => s.replacedCollection);
  const listRead = useDataStoreStore((s) => s.collectionsRead);
  const { draft, attempt, open, close, edit, submit, dismiss } = useCollectionCreateStore();
  const creating = attempt?.status === "pending";
  const name = draft?.name.trim() ?? "";
  const duplicate = collections.some(row => row.name === name);
  const refreshButton = (
    <button className="text-[#5CE1E6]" disabled={listRead === "loading"} onClick={() => { void fetchCollections(); }}>
      Refresh collections
    </button>
  );

  // Split collections into user and system (observability)
  const { userCollections, systemCollections } = useMemo(() => {
    const systemCols = collections.filter((c) =>
      c.name.startsWith(SYSTEM_COLLECTION_PREFIX),
    );
    const userCols = collections.filter(
      (c) => !c.name.startsWith(SYSTEM_COLLECTION_PREFIX),
    );
    return {
      userCollections: userCols,
      systemCollections: systemCols,
    };
  }, [collections]);

  function formatTimestamp(ts: number | null): string {
    if (!ts) return "—";
    const diff = Date.now() - ts;
    const mins = Math.floor(diff / 60_000);
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    return `${days}d ago`;
  }

  function estimateSize(recordCount: number): string {
    const bytes = recordCount * ESTIMATED_BYTES_PER_RECORD;
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  /** Strip the _metrics: prefix for cleaner display in the observability section */
  function _formatSystemName(name: string): string {
    return name.replace(SYSTEM_COLLECTION_PREFIX, "");
  }

  return (
    <div className="space-y-6">
      {replaced && (
        <p role="alert" className="text-xs text-amber-300">
          The collection “{replaced}” was removed or replaced. Your change was not applied. Review the current list.
        </p>
      )}
      {/* Header with New Collection button */}
      <div className="flex items-center justify-between">
        <p className="text-sm text-[#6B7785]">
          Time-series collections store timestamped records that accumulate over time. Use them to log sensor readings, track energy usage, or record any data you want to query and chart by time range.
        </p>
        {!readOnly && (
          <button
            onClick={open}
            className="flex items-center gap-1.5 bg-primary hover:bg-primary/90 text-white rounded-lg px-3 py-1.5 text-xs font-medium transition-colors"
          >
            <Plus size={14} />
            New Collection
          </button>
        )}
      </div>

      {listRead === "failed" && (
        <div role="alert" className="space-y-2 text-xs text-[#E6EDF3]">
          <p>Could not refresh collections. The list may be outdated.</p>
          {refreshButton}
        </div>
      )}

      {!readOnly && attempt && (
        <div className="space-y-2 text-xs text-[#E6EDF3]">
          {creating && <p role="status">Creating “{attempt.name}”…</p>}
          {attempt.status === "confirmed" && <p role="status">Created “{attempt.name}”.</p>}
          {attempt.status === "refused" && (
            <p role="alert">Could not create “{attempt.name}”. <span>{attempt.message}</span></p>
          )}
          {attempt.status === "unknown" && (
            <p role="alert">Could not confirm creation of “{attempt.name}”. Check the collection list before trying again.</p>
          )}
          {!creating && (
            <div className="flex gap-4 text-[#5CE1E6]">
              {attempt.status !== "refused" && listRead !== "failed" && refreshButton}
              <button disabled={listRead !== "ready" && attempt.status !== "refused"} onClick={dismiss}>
                {attempt.status === "unknown" ? "I’ve checked the list" : "Dismiss"}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Creation form */}
      {!readOnly && draft && (
        <div className="bg-[#161B22] border border-[#30363D] rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-[#E6EDF3]">
              Create Collection
            </h3>
            <button
              aria-label="Close collection form"
              onClick={close}
              className="text-[#6B7785] hover:text-[#E6EDF3] transition-colors"
            >
              <X size={16} />
            </button>
          </div>

          <div className="space-y-3">
            <div className="space-y-1.5">
              <label htmlFor="collection-name" className="text-[10px] text-[#6B7785] uppercase tracking-wider block">
                Name
              </label>
              <input
                type="text"
                id="collection-name"
                value={draft.name}
                onChange={(e) => edit("name", e.target.value)}
                placeholder="e.g. energy-daily"
                className="w-full text-sm bg-[#0D1117] border border-[#30363D] rounded-lg px-3 py-2 text-[#E6EDF3] placeholder:text-[#6B7785] focus:outline-none focus:border-primary transition-colors"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="collection-description" className="text-[10px] text-[#6B7785] uppercase tracking-wider block">
                Description (optional)
              </label>
              <input
                type="text"
                id="collection-description"
                value={draft.description}
                onChange={(e) => edit("description", e.target.value)}
                placeholder="What this collection stores"
                className="w-full text-sm bg-[#0D1117] border border-[#30363D] rounded-lg px-3 py-2 text-[#E6EDF3] placeholder:text-[#6B7785] focus:outline-none focus:border-primary transition-colors"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="collection-retentionDays" className="text-[10px] text-[#6B7785] uppercase tracking-wider block">
                Retention (days, leave empty for forever)
              </label>
              <input
                type="number"
                id="collection-retentionDays"
                value={draft.retentionDays}
                onChange={(e) => edit("retentionDays", e.target.value)}
                placeholder="e.g. 30"
                min={1}
                className="w-full text-sm bg-[#0D1117] border border-[#30363D] rounded-lg px-3 py-2 text-[#E6EDF3] placeholder:text-[#6B7785] focus:outline-none focus:border-primary transition-colors"
              />
            </div>
          </div>

          {duplicate && (
            <p className="text-xs text-[#9AA6B2]">
              That name is already in the collection list.{" "}
              {listRead !== "failed" && (!attempt || attempt.status === "refused") && refreshButton}
            </p>
          )}
          <button
            onClick={() => { void submit(); }}
            disabled={duplicate || createBlocked(attempt, name)}
            className="flex items-center gap-1.5 bg-primary hover:bg-primary/90 text-white rounded-lg px-4 py-2 text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {creating ? (
              <div className="w-3 h-3 border-2 border-white/30 border-t-white rounded-full animate-spin" />
            ) : (
              <Plus size={14} />
            )}
            Create
          </button>
        </div>
      )}

      {/* ─── User Collections ─────────────────────────────────────────────── */}
      {userCollections.length === 0 ? listRead === "ready" && (
        <div className="bg-[#161B22] border border-[#30363D] rounded-xl p-8 text-center">
          <Database size={32} className="text-[#6B7785] mx-auto mb-3" />
          <p className="text-sm text-[#6B7785]">
            {attempt && attempt.status !== "refused"
              ? "No user collections are currently listed."
              : "No collections yet. Create one to start storing time-series data."}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {userCollections.map((col) => (
            <button
              key={col.name}
              ref={col.name === returnTo ? cardRef : undefined}
              onClick={() => openCollection(col.name)}
              className="bg-[#161B22] border border-[#30363D] rounded-xl p-4 text-left transition-colors group hover:border-primary/50"
            >
              <div className="flex items-start justify-between mb-2">
                <h3 className="text-sm font-semibold text-[#E6EDF3] group-hover:text-primary transition-colors truncate">
                  {col.name}
                </h3>
              </div>

              {col.description && (
                <p className="text-xs text-[#6B7785] mb-3 line-clamp-2">
                  {col.description}
                </p>
              )}

              <div className="grid grid-cols-2 gap-2 text-[10px]">
                <div className="flex items-center gap-1 text-[#9AA6B2]">
                  <Database size={10} className="text-[#6B7785]" />
                  <span>{col.recordCount.toLocaleString()} records</span>
                </div>
                <div className="flex items-center gap-1 text-[#9AA6B2]">
                  <Clock size={10} className="text-[#6B7785]" />
                  <span>{formatRetention(col.retentionDays)}</span>
                </div>
                <div className="flex items-center gap-1 text-[#9AA6B2]">
                  <Calendar size={10} className="text-[#6B7785]" />
                  <span>{formatTimestamp(col.newestRecord)}</span>
                </div>
                <div className="flex items-center gap-1 text-[#9AA6B2]">
                  <HardDrive size={10} className="text-[#6B7785]" />
                  <span>Estimated {estimateSize(col.recordCount)}</span>
                </div>
              </div>
            </button>
          ))}
        </div>
      )}

      {/* ─── Observability Collections ────────────────────────────────────── */}
      {systemCollections.length > 0 && (
        <div className="space-y-3">
          <div className="flex items-center gap-2 pt-2 border-t border-[#30363D]/50">
            <Activity size={14} className="text-[#5CE1E6]" />
            <h3 className="text-xs font-semibold text-[#9AA6B2] uppercase tracking-wider">
              Observability
            </h3>
            <span className="text-[10px] text-[#6B7785]">
              Auto-managed metrics collections
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-2">
            {(() => {
              // Group live + history pairs into single cards by category
              const categories = new Map<string, { live?: typeof systemCollections[0]; history?: typeof systemCollections[0] }>();
              for (const col of systemCollections) {
                const stripped = col.name.replace(SYSTEM_COLLECTION_PREFIX, "");
                const isLive = stripped.startsWith("live:");
                const category = stripped.replace(/^(live|history):/, "");
                if (!categories.has(category)) categories.set(category, {});
                const entry = categories.get(category)!;
                if (isLive) entry.live = col;
                else entry.history = col;
              }

              return Array.from(categories.entries()).map(([category, { live, history }]) => {
                const totalRecords = (live?.recordCount ?? 0) + (history?.recordCount ?? 0);
                const liveRetention = live ? formatRetention(live.retentionDays) : null;
                const newestTs = Math.max(live?.newestRecord ?? 0, history?.newestRecord ?? 0) || null;

                return (
                  <button
                    key={category}
                    ref={returnTo && (history?.name === returnTo || live?.name === returnTo) ? cardRef : undefined}
                    onClick={() => openCollection(history?.name ?? live?.name ?? "")}
                    className="bg-[#161B22]/70 border border-[#30363D]/50 rounded-lg p-3 text-left transition-colors group hover:border-[#5CE1E6]/30 hover:bg-[#161B22]"
                  >
                    <div className="flex items-center gap-1.5 mb-1.5">
                      <Activity size={10} className="text-[#5CE1E6] shrink-0" />
                      <h4 className="text-xs font-medium text-[#9AA6B2] group-hover:text-[#5CE1E6] transition-colors truncate">
                        {category}
                      </h4>
                    </div>

                    <div className="flex items-center justify-between text-[9px] text-[#6B7785]">
                      <span>{totalRecords.toLocaleString()} records</span>
                      <span>{liveRetention ?? "Forever"}</span>
                    </div>
                    {newestTs && (
                      <div className="text-[9px] text-[#6B7785] mt-1">
                        Last: {formatTimestamp(newestTs)}
                      </div>
                    )}
                  </button>
                );
              });
            })()}
          </div>
        </div>
      )}
    </div>
  );
}

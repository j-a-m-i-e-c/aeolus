// frontend/src/pages/data-store/SettingsPanel.tsx — View and edit DataStore configuration

import { StorageConflict } from "./StorageConflict";
import { useId, useState } from "react";
import { Settings, AlertTriangle, Check } from "lucide-react";
import {
  changedLimits, useDataStoreStore, validStorageLimits,
  type DataStoreConfig, type StorageLimits,
} from "../../store/data-store-store";
import { useReadOnlyDemo } from "../../hooks/useReadOnlyDemo";

export function SettingsPanel() {
  const readOnly = useReadOnlyDemo();
  const config = useDataStoreStore(s => s.config);
  const read = useDataStoreStore(s => s.configRead);
  const write = useDataStoreStore(s => s.configWrite);
  const saveConfig = useDataStoreStore(s => s.saveConfig);
  const fetchConfig = useDataStoreStore(s => s.fetchConfig);
  const id = useId();
  const [draft, setDraft] = useState<Partial<StorageLimits> | null>(null);
  const [review, setReview] = useState<DataStoreConfig | null>(null);
  if (!config) return null;

  const locked = write?.status === "pending" || read !== "ready";
  const refused = write?.status === "refused" || write?.status === "forbidden";
  const edits = draft ?? (refused ? write.changes : {});
  const limits = { ...config, ...edits };
  const { maxStorageMb, maxRecordsPerCollection, maxCollections } = limits;
  const valid = validStorageLimits(limits);
  const hasChanges = Object.keys(changedLimits(config, limits)).length > 0;
  const canSave = hasChanges && valid && !readOnly && !locked;
  const differs = write && Object.keys(changedLimits(config, { ...config, ...write.changes })).length > 0;

  const edit = (key: keyof StorageLimits, value: number) => {
    const next = { ...edits, [key]: value };
    if (value === config[key]) delete next[key];
    setDraft(next);
    setReview(null);
  };

  const apply = () => {
    if (!canSave || review !== config) return;
    setReview(null);
    setDraft(null);
    void saveConfig(review, limits);
  };

  return (
    <div className="space-y-4 max-w-xl">
      <div className="space-y-1">
        <p className="text-sm text-[#9AA6B2]">
          Storage is disabled on a fresh install until these safeguards are chosen.
        </p>
        <p className="text-xs text-[#6B7785]">
          Set an overall disk budget, a per-collection record ceiling and a collection count. FIFO eviction removes the oldest time-series records as either limit fills.
        </p>
        {readOnly && <p className="text-xs text-[#72B7E6]">Public demo: change the fields to explore the configuration. Nothing here can be saved.</p>}
      </div>

      {write?.status === "pending" && <p role="status">Saving configuration…</p>}
      <StorageConflict />
      {read === "loading" && <p role="status">Refreshing configuration…</p>}
      {read === "failed" && (
        <p role="alert" className="text-xs text-amber-300">
          {write?.status === "confirmed" && "Configuration saved. "}
          {write?.status === "unknown" && "Could not confirm the change. "}
          Could not refresh the configuration. The displayed values may be out of date.{" "}
          <button className="underline" onClick={() => { void fetchConfig(); }}>Refresh configuration</button>
        </p>
      )}
      {read === "ready" && write?.status === "unknown" && (
        <p role="alert" className="text-xs text-amber-300">Could not confirm the change. Check the refreshed limits before making another change.</p>
      )}
      {read === "ready" && write?.status === "confirmed" && differs && (
        <p role="alert" className="text-xs text-amber-300">The server acknowledged the change, but the current limits differ. Review them before saving again.</p>
      )}
      {refused && !draft && (
        <p role="alert" className="text-xs text-amber-300">
          {write.status === "forbidden" ? "You do not have permission to change storage limits." : "The server refused the configuration change."}
        </p>
      )}

      {/* Configuration form */}
      <div className="bg-[#161B22] border border-[#30363D] rounded-xl p-5 space-y-4">
        <div className="flex items-center gap-2">
          <Settings size={16} className="text-[#9AA6B2]" />
          <h3 className="text-sm font-semibold text-[#E6EDF3]">
            Storage Configuration
          </h3>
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
              value={maxStorageMb}
              onChange={(e) => edit("maxStorageMb", Number(e.target.value))}
              className="w-full text-sm bg-[#0D1117] border border-[#30363D] rounded-lg px-3 py-2 text-[#E6EDF3] font-mono focus:outline-none focus:border-primary transition-colors"
            />
            <p className="text-[10px] text-[#6B7785]">
              Approximate disk budget for time-series history. The oldest records are
              evicted globally as this budget fills.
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
              value={maxRecordsPerCollection}
              onChange={(e) => edit("maxRecordsPerCollection", Number(e.target.value))}
              className="w-full text-sm bg-[#0D1117] border border-[#30363D] rounded-lg px-3 py-2 text-[#E6EDF3] font-mono focus:outline-none focus:border-primary transition-colors"
            />
            <p className="text-[10px] text-[#6B7785]">
              When exceeded, oldest records are automatically evicted (FIFO).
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
              value={maxCollections}
              onChange={(e) => edit("maxCollections", Number(e.target.value))}
              className="w-full text-sm bg-[#0D1117] border border-[#30363D] rounded-lg px-3 py-2 text-[#E6EDF3] font-mono focus:outline-none focus:border-primary transition-colors"
            />
            <p className="text-[10px] text-[#6B7785]">
              Maximum number of named collections that can be created.
            </p>
          </div>
        </div>

        {!valid && (
          <p role="alert" className="text-xs text-amber-300">
            Enter a positive storage limit up to 10,000 MB, 1 to 10,000,000 whole records per collection and 1 to 1,000 whole collections.
          </p>
        )}

        {/* Save button */}
        <div className="flex items-center gap-3">
          <button
            onClick={() => setReview(config)}
            disabled={!canSave}
            className="flex items-center gap-1.5 bg-primary hover:bg-primary/90 text-white rounded-lg px-4 py-2 text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Check size={14} />
            {readOnly ? "Demo preview · not saved" : "Save Changes"}
          </button>
          {write?.status === "confirmed" && !locked && !differs && !hasChanges && (
            <span role="status" className="text-xs text-[#22C55E]">
              Configuration updated successfully
            </span>
          )}
        </div>
      </div>

      {/* Confirmation dialog */}
      {canSave && review === config && (
        <div className="bg-[#F59E0B]/5 border border-[#F59E0B]/20 rounded-xl p-4 space-y-3">
          <div className="flex items-start gap-2">
            <AlertTriangle size={16} className="text-[#F59E0B] mt-0.5 shrink-0" />
            <div className="space-y-2">
              <p className="text-sm text-[#E6EDF3] font-medium">
                Confirm Configuration Change
              </p>
              <p className="text-xs text-[#9AA6B2]">
                Changing these settings takes effect immediately:
              </p>
              <ul className="text-xs text-[#9AA6B2] space-y-1 ml-4 list-disc">
                {maxStorageMb !== config.maxStorageMb && (
                  <li>
                    Storage limit:{" "}
                    <span className="text-[#6B7785]">{config.maxStorageMb} MB</span>
                    {" → "}
                    <span className="text-[#E6EDF3]">{maxStorageMb} MB</span>
                    {maxStorageMb < config.maxStorageMb && (
                      <span className="text-[#F59E0B]">
                        {" "}(reducing may evict the oldest records on the next write)
                      </span>
                    )}
                  </li>
                )}
                {maxRecordsPerCollection !== config.maxRecordsPerCollection && (
                  <li>
                    Records per collection:{" "}
                    <span className="text-[#6B7785]">
                      {config.maxRecordsPerCollection?.toLocaleString()}
                    </span>
                    {" → "}
                    <span className="text-[#E6EDF3]">
                      {maxRecordsPerCollection.toLocaleString()}
                    </span>
                    {maxRecordsPerCollection < config.maxRecordsPerCollection && (
                      <span className="text-[#F59E0B]">
                        {" "}(existing collections may trigger FIFO eviction)
                      </span>
                    )}
                  </li>
                )}
                {maxCollections !== config.maxCollections && (
                  <li>
                    Max collections:{" "}
                    <span className="text-[#6B7785]">{config.maxCollections}</span>
                    {" → "}
                    <span className="text-[#E6EDF3]">{maxCollections}</span>
                  </li>
                )}
              </ul>
            </div>
          </div>

          <div className="flex items-center gap-2 ml-6">
            <button
              onClick={apply}
              className="flex items-center gap-1.5 bg-primary hover:bg-primary/90 text-white rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50"
            >
              <Check size={14} />
              Apply Changes
            </button>
            <button
              onClick={() => setReview(null)}
              className="text-[#9AA6B2] hover:text-[#E6EDF3] border border-[#30363D] rounded-lg px-3 py-1.5 text-xs transition-colors"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

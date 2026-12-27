// frontend/src/components/panes/DataCollectionPane.tsx — Live view of one Data Store collection.
//
// Reads config.collection, fetches its recent records, and appends new records
// live via the per-collection realtime signal in the data-store store (fed by
// the scoped data-store-write WebSocket events). Each pane is independent, so
// multiple collections can be shown on the same dashboard.

import { useEffect, useState } from "react";
import { useTabView } from "../tabs/tab-view";
import { Database } from "lucide-react";
import type { PaneConfig } from "../../types/dashboard";
import { useConfigurationInvalidationStore } from "../../store/configuration-invalidation-store";
import { useDataStoreStore, type DataRecord } from "../../store/data-store-store";
import { insertRecord, mergeRecords } from "../../store/data-store-snapshot";
import { authFetch } from "../../lib/auth-fetch";
import { API_URL } from "../../lib/env";

const LIMIT = 25;

interface Props {
  config: PaneConfig;
}

export function DataCollectionPane({ config }: Props) {
  const selection = useTabView()?.resources;
  const reconnect = useConfigurationInvalidationStore(s => selection ? s.reconcileSequence : 0);
  const collection = typeof config.collection === "string" ? config.collection : "";
  if (!collection) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-2 text-secondary text-sm">
        <Database size={20} className="opacity-60" />
        <span>Configure a collection to display its records.</span>
      </div>
    );
  }

  const generation = selection?.collections.find(c => c.name === collection)?.generation;
  if (selection && generation === undefined) {
    return <p className="p-3 text-sm text-secondary">Collection unavailable here. Ask an admin to check Tab resources and your access.</p>;
  }
  // A different collection owns a fresh view, including its very first render.
  return <CollectionRecords key={JSON.stringify([collection, generation, reconnect])} collection={collection} generation={generation} />;
}

function isRecord(row: DataRecord, collection: string): boolean {
  return row?.collection === collection && Number.isSafeInteger(row.id) && row.id > 0 &&
    Number.isFinite(row.timestamp) && Number.isFinite(new Date(row.timestamp).getTime()) &&
    row.payload !== null && typeof row.payload === "object" && !Array.isArray(row.payload) &&
    row.tags !== null && typeof row.tags === "object" && !Array.isArray(row.tags) &&
    Object.values(row.tags).every(value => typeof value === "string");
}

interface View {
  records: DataRecord[];
  status: "loading" | "ready" | "error";
  blocked: boolean;
}

function CollectionRecords({ collection, generation }: { collection: string; generation?: number }) {
  const [view, setView] = useState<View>({ records: [], status: "loading", blocked: false });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const request = new AbortController();
    const { signal } = request;

    // Observe each delivery, including multiple writes in one React batch.
    // Never replay the store's latest record from before this request.
    const unsubscribe = useDataStoreStore.subscribe((next, previous) => {
      const event = next.paneInvalidation;
      if (event && event !== previous.paneInvalidation && (event.type === "reset" || event.collection === collection)) {
        request.abort();
        setView(current => generation !== undefined || event.type === "reset" || current.blocked
          ? { records: [], status: "error", blocked: true }
          : { records: [], status: "ready", blocked: false });
        return;
      }
      const row = next.latestRecordByCollection[collection];
      if (row === previous.latestRecordByCollection[collection] || !isRecord(row, collection)) return;
      setView(current => {
        if (current.blocked && current.status !== "loading") return current;
        if (current.records.some(existing => existing.id === row.id)) return current;
        return { ...current, records: insertRecord(current.records, row, LIMIT) };
      });
    });

    async function load() {
      const res = await authFetch(
        `${API_URL}/api/data-store/collections/${encodeURIComponent(collection)}/records?limit=${LIMIT}${generation ? `&tabGeneration=${generation}` : ""}`,
        { signal },
      );
      if (signal.aborted) return;
      if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 409) {
        setView({ records: [], status: "error", blocked: true });
        return;
      }
      if (!res.ok) throw new Error("Records unavailable");
      const data = await res.json();
      if (signal.aborted) return;
      // This is the unsampled first page. A partial response cannot establish an empty collection.
      if (!Array.isArray(data?.records) || !Number.isSafeInteger(data.total) ||
          data.records.length !== Math.min(data.total, LIMIT) ||
          !data.records.every((row: DataRecord) => isRecord(row, collection))) {
        throw new Error("Invalid collection snapshot");
      }

      const unique = new Map<number, DataRecord>();
      for (const row of data.records) unique.set(row.id, row);
      const records = [...unique.values()].sort((a, b) => b.timestamp - a.timestamp).slice(0, LIMIT);
      const snapshot = { records, total: data.total };
      setView(current => ({
        records: mergeRecords(snapshot, current.records, LIMIT).records,
        status: "ready", blocked: false,
      }));
    }

    void load().catch(() => {
      if (!signal.aborted) setView(current => ({ ...current, status: "error", blocked: !!generation || current.blocked }));
    });
    return () => {
      unsubscribe();
      request.abort();
    };
  }, [collection, generation, attempt]);

  const retry = () => {
    setView(current => ({ ...current, records: [], status: "loading" }));
    setAttempt(value => value + 1);
  };
  const records = view.blocked || (generation && view.status !== "ready") ? [] : view.records;

  return (
    <div className="h-full flex flex-col">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-[#2A3441] text-sm font-medium text-[#E6EDF3]">
        <Database size={14} className="text-primary" />
        <span className="truncate">{collection}</span>
        {(view.status === "ready" || records.length > 0) && (
          <span className="ml-auto text-xs text-secondary">{records.length} recent</span>
        )}
      </div>
      <div className="flex-1 overflow-auto">
        {view.status === "error" && (
          <div role="alert" className="p-3 text-sm text-amber-300">
            {generation ? "Check the collection link in Tab resources and your access." : "Unable to load recent records."}
            <button type="button" className="ml-2 underline" onClick={retry}>Retry</button>
          </div>
        )}
        {view.status === "loading" && records.length === 0 ? (
          <div className="p-3 text-sm text-secondary">Loading…</div>
        ) : records.length === 0 ? (
          view.status === "ready" && <div className="p-3 text-sm text-secondary">No records yet.</div>
        ) : (
          <table className="w-full text-xs">
            <tbody>
              {records.map((record) => (
                <tr key={record.id} className="border-b border-[#1E2733] align-top">
                  <td className="px-3 py-1.5 whitespace-nowrap text-secondary">
                    {new Date(record.timestamp).toLocaleTimeString()}
                  </td>
                  <td className="px-3 py-1.5 font-mono text-[#9AA6B2] break-all">
                    {JSON.stringify(record.payload)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

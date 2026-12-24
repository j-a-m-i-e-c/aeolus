import { useEffect, useRef, useState } from "react";
import { authFetch } from "../../lib/auth-fetch";
import { API_URL } from "../../lib/env";
import { useAuthStore } from "../../store/auth-store";
import { useDataStoreStore, type CollectionMetadata } from "../../store/data-store-store";

function downloadCsv(blob: Blob, name: string) {
  const link = document.createElement("a");
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = `${name}.csv`;
  try {
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    // Let the browser start the download before releasing its backing storage.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function isSelected(name: string, createdAt: number, generation?: number) {
  const { selectedCollection, collections } = useDataStoreStore.getState();
  return selectedCollection === name && collections.some(row =>
    row.name === name && row.createdAt === createdAt && row.generation === generation);
}

export function useCollectionExport({ name, createdAt, generation }: CollectionMetadata) {
  const session = useAuthStore(state => state.session);
  const pending = useRef<AbortController | null>(null);
  const [status, setStatus] = useState<"idle" | "pending" | "busy" | "error">("idle");

  useEffect(() => {
    function cancel() {
      pending.current?.abort();
      pending.current = null;
      setStatus("idle");
    }
    // Observe even a selection away and back within one React render. Ordinary
    // token renewals and new observations keep the original download alive.
    const stopAuth = useAuthStore.subscribe((next, prev) => {
      if (next.session !== prev.session) cancel();
    });
    const stopSelection = useDataStoreStore.subscribe(() => {
      if (pending.current && !isSelected(name, createdAt, generation)) cancel();
    });
    return () => {
      stopAuth();
      stopSelection();
      pending.current?.abort();
      pending.current = null;
    };
  }, [name, createdAt, generation]);

  async function exportCsv() {
    if (pending.current || session !== useAuthStore.getState().session || !isSelected(name, createdAt, generation)) return;
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    setStatus("pending");
    try {
      // A navigation cannot attach the dashboard's bearer token.
      const response = await authFetch(`${API_URL}/api/data-store/collections/${encodeURIComponent(name)}/export`, {
        cache: "no-store", signal,
      });
      if (signal.aborted) return;
      const type = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
      if (response.status === 503 && type === "application/json") {
        const problem: unknown = await response.json();
        if (signal.aborted) return;
        if (problem && typeof problem === "object" && "code" in problem && problem.code === "CSV_EXPORT_BUSY") {
          setStatus("busy");
          return;
        }
      }
      if (response.status !== 200 || type !== "text/csv") throw new Error("Expected a CSV download");
      const blob = await response.blob();
      if (signal.aborted) return;
      if (!blob.size) throw new Error("Missing CSV header");
      downloadCsv(blob, name);
      setStatus("idle");
    } catch {
      if (!signal.aborted) {
        controller.abort();
        setStatus("error");
      }
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }

  return { exportCsv, status };
}

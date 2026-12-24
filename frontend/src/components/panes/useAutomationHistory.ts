import { useEffect, useState } from "react";
import { authFetch } from "../../lib/auth-fetch";
import { API_URL } from "../../lib/env";
import type { ExecutionEntry } from "./custom/types";

type View = "custom" | "structured" | "activity";
type History = { view: View; entries: ExecutionEntry[]; error: boolean };

function isHistory(value: unknown, ruleId: string): value is ExecutionEntry[] {
  return Array.isArray(value) && value.every((entry: ExecutionEntry) =>
    entry?.ruleId === ruleId && typeof entry.id === "string" &&
    typeof entry.ruleName === "string" && typeof entry.ruleType === "string" &&
    typeof entry.triggerTopic === "string" && Number.isFinite(entry.duration) &&
    Number.isFinite(entry.timestamp) && Number.isFinite(new Date(entry.timestamp).getTime()) &&
    (entry.success === undefined || typeof entry.success === "boolean") &&
    (entry.failureReason === undefined || typeof entry.failureReason === "string") &&
    Array.isArray(entry.actions) && entry.actions.every(action =>
      typeof action?.type === "string" && typeof action.target === "string" &&
      typeof action.success === "boolean" && (action.error === undefined || typeof action.error === "string")
    ),
  );
}

/** The pane and its active visualization share one history request per poll. */
export function useAutomationHistory(ruleId: string, view: View | null, liveTime?: number) {
  const [history, setHistory] = useState<History | null>(null);
  const [lastFired, setLastFired] = useState<number | null>(null);

  useEffect(() => {
    if (liveTime !== undefined) setLastFired(previous => Math.max(previous ?? 0, liveTime));
  }, [liveTime]);

  useEffect(() => {
    // Returning from edit or a different visualization needs a fresh
    // snapshot, even if no data arrived while the other view was active.
    setHistory(null);
    if (!view) return;
    let pending: AbortController | null = null;
    // Only the iframe needs a ten-entry snapshot. Its later polls update
    // lastFired without replacing that snapshot with a single execution.
    let needsSnapshot = view === "custom";
    const fail = () => {
      if (view === "activity") setHistory({ view, entries: [], error: true });
    };

    const read = async (signal: AbortSignal) => {
      const limit = needsSnapshot ? 10 : view === "activity" ? 5 : 1;
      try {
        const query = new URLSearchParams({ ruleId, limit: String(limit) });
        const response = await authFetch(`${API_URL}/api/automations/history?${query}`, { signal });
        if (signal.aborted) return;
        if (!response.ok) return fail();
        const entries: unknown = await response.json();
        if (signal.aborted) return;
        if (!isHistory(entries, ruleId)) return fail();
        if (needsSnapshot || view === "activity") {
          setHistory({ view, entries, error: false });
          needsSnapshot = false;
        }
        const time = entries[0]?.timestamp;
        if (time !== undefined) setLastFired(previous => Math.max(previous ?? 0, time));
      } catch {
        if (!signal.aborted) fail();
      } finally {
        pending = null;
      }
    };

    function poll() {
      if (pending) {
        // A read still running at the next tick has missed its window.
        // Abort it and wait for settlement, even if the transport ignores abort.
        if (!pending.signal.aborted) {
          pending.abort();
          fail();
        }
        return;
      }
      pending = new AbortController();
      void read(pending.signal);
    }

    poll();
    const interval = setInterval(poll, 10_000);
    return () => {
      clearInterval(interval);
      pending?.abort();
    };
  }, [ruleId, view]);

  const current = history?.view === view ? history : null;
  return { lastFired, entries: current?.entries ?? null, error: current?.error ?? false };
}

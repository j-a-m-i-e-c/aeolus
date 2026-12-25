import { useEffect, useRef, useState } from "react";
import { authFetch } from "../../lib/auth-fetch";
import { API_URL } from "../../lib/env";
import { useAuthStore } from "../../store/auth-store";

interface Measurement {
  asOf: number;
  rows: number;
  payloadBytes: number;
  tagBytes: number;
}

function valid(value: Measurement | null): value is Measurement {
  return !!value && [value.asOf, value.rows, value.payloadBytes, value.tagBytes, value.payloadBytes + value.tagBytes]
    .every(n => Number.isSafeInteger(n) && n >= 0) && Number.isFinite(new Date(value.asOf).getTime());
}

export function HistoryMeasurement() {
  const pending = useRef<AbortController | null>(null);
  const [result, setResult] = useState<"idle" | "pending" | "error" | Measurement>("idle");

  function cancel() {
    pending.current?.abort();
    pending.current = null;
    setResult("idle");
  }

  useEffect(() => {
    const unsubscribe = useAuthStore.subscribe((next, previous) => {
      if (next.session !== previous.session) cancel();
    });
    return () => {
      unsubscribe();
      pending.current?.abort();
    };
  }, []);

  async function measure() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setResult("pending");
    try {
      const response = await authFetch(`${API_URL}/api/data-store/stats/history-json`, {
        cache: "no-store", signal: controller.signal,
      });
      const body: Measurement | null = response.status === 200 ? await response.json() : null;
      if (!controller.signal.aborted) setResult(valid(body) ? body : "error");
    } catch {
      if (!controller.signal.aborted) setResult("error");
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }

  return (
    <div className="max-w-xl space-y-2 rounded-xl border border-[#30363D] bg-[#161B22] p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-[#E6EDF3]">Stored history JSON</h3>
        <button
          type="button"
          className="rounded-lg border border-[#30363D] px-3 py-1.5 text-xs font-medium text-[#8CC9F0] hover:bg-[#21262D]"
          onClick={result === "pending" ? cancel : () => { void measure(); }}
        >
          {result === "pending" ? "Cancel measurement" : "Measure stored JSON"}
        </button>
      </div>
      <p className="text-xs leading-relaxed text-[#9AA6B2]">
        Count UTF-8 bytes in payloads and tags across all collections. This excludes Shared State and database
        overhead. Disk usage differs. Measuring leaves the history budget and eviction rules unchanged.
      </p>
      <div role="status" className="text-xs text-[#E6EDF3]">
        {result === "pending" && "Measuring stored JSON…"}
        {typeof result === "object" && (
          <>
            <p className="font-semibold">{(result.payloadBytes + result.tagBytes).toLocaleString()} bytes · {result.rows.toLocaleString()} records</p>
            <p>Payloads {result.payloadBytes.toLocaleString()} bytes · Tags {result.tagBytes.toLocaleString()} bytes</p>
            <p className="text-[#9AA6B2]">As of <time dateTime={new Date(result.asOf).toISOString()}>{new Date(result.asOf).toLocaleString()}</time></p>
          </>
        )}
      </div>
      {result === "error" && <p role="alert" className="text-xs text-amber-300">Could not measure stored JSON. Try again later.</p>}
    </div>
  );
}

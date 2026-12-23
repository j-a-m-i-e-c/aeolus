import { useEffect, useReducer } from "react";
import { useDeviceStore, type Device } from "../store/device-store";

const MAX_STALE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 120_000;

function timestamp(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value < 8.64e15 ? value : null;
}

// A successful request may carry an old measurement. Never extend the lifetime
// of a reading because a peer's clock is slightly ahead of the fetch clock.
function expiry(state: Device["state"]) {
  const fetched = timestamp(state.fetchedAt);
  const source = timestamp(state.sourceTime);
  const limit = state.staleAfterMs;
  if (!fetched || (state.sourceTime != null && !source) ||
    typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0 || limit > MAX_STALE_MS) return null;
  return Math.min(fetched, source ?? fetched) + limit;
}

function useExpired(deadline: number | null) {
  const [, update] = useReducer(n => n + 1, 0);
  const now = Date.now();
  const expired = deadline !== null && now > deadline;
  useEffect(() => {
    if (deadline === null || expired || deadline - now > MAX_STALE_MS + MAX_CLOCK_SKEW_MS) return;
    const timer = window.setTimeout(update, deadline - now + 1);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [deadline, expired, now]);
  return expired;
}

function preview(data: unknown, fields: unknown) {
  if (Array.isArray(fields) && fields.length) {
    return fields.slice(0, 6).map((field, index) => {
      if (!field || typeof field.label !== "string") return null;
      const value = typeof field.value === "string" ? field.value : null;
      return (
        <div key={index} className="min-w-0">
          <dt className="truncate text-[11px] text-[#9AA6B2]">{field.label}</dt>
          <dd className="break-words font-mono text-sm text-[#E6EDF3]">
            {value === null ? "Unavailable" : value + (typeof field.unit === "string" && field.unit ? " " + field.unit : "")}
          </dd>
        </div>
      );
    });
  }
  const entries: [string, unknown][] = typeof data === "object" && data !== null ? Object.entries(data) : [["", data]];
  return entries.filter(([, value]) => ["number", "boolean", "string"].includes(typeof value))
    .slice(0, 6).map(([key, value]) => (
      <div key={key} className="min-w-0">
        {key && <dt className="truncate text-[11px] text-[#9AA6B2]">{key.slice(0, 64)}</dt>}
        <dd className="break-words font-mono text-sm text-[#E6EDF3]">{String(value).slice(0, 120)}</dd>
      </div>
    ));
}

export function RemoteReading({ device }: { device: Device }) {
  const connected = useDeviceStore(s => s.wsConnected && s.snapshotReady);
  const { state } = device;
  const source = timestamp(state.sourceTime);
  const fetched = timestamp(state.fetchedAt);
  const deadline = expiry(state);
  const expired = useExpired(deadline);
  const refused = typeof state.httpStatus === "number" && state.httpStatus >= 300 && state.httpStatus < 500 && state.httpStatus !== 429;
  const available = !refused && state.data != null && fetched !== null;
  const stale = state.stale !== false || expired;
  const uncertain = !deadline || (fetched !== null && fetched > Date.now() + MAX_CLOCK_SKEW_MS);
  const label = !available ? "Unavailable" : stale ? "Stale" : uncertain ? "Age unknown"
    : !connected ? "Updates paused" : source ? "Recent sample" : "Recent fetch";
  const recent = available && !stale && !uncertain && connected;
  const fields = available ? preview(state.data, state.displayFields) : [];
  return (
    <div className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-[11px]">
        <span className={recent ? "text-accent" : "text-amber-200"}>{label}</span>
        <span className="text-[#9AA6B2]">Remote · read only</span>
      </div>
      {state.staleReason === "never-fetched" && <p className="text-xs text-[#9AA6B2]">Awaiting first reading</p>}
      {state.httpStatus === 404 && <p className="text-xs text-amber-200">Route unavailable or access withdrawn</p>}
      {state.staleReason === "source-clock-ahead" && <p className="text-xs text-amber-200">Check the publisher clock</p>}
      {state.staleReason === "no-source-time" && <p className="text-xs text-amber-200">Required sample time missing</p>}
      {available && !recent && <p className="text-xs text-[#9AA6B2]">Last reading only</p>}
      {fields.length > 0 && <dl className="grid grid-cols-2 gap-2">{fields}</dl>}
      {available && !fields.length && <p className="text-xs text-[#9AA6B2]">No simple fields to display</p>}
      <div className="space-y-0.5 text-[11px] text-[#9AA6B2]">
        {available && <p>{source ? "Sampled " + new Date(source).toLocaleString() : "Sample time unknown"}</p>}
        {available && <p>Fetched {new Date(fetched).toLocaleString()}</p>}
        <p className="break-all font-mono">{device.id}</p>
      </div>
    </div>
  );
}

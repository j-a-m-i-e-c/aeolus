import { useSyncExternalStore } from "react";
import { isReportTimeout } from "../lib/device-reporting";
import type { Device } from "../store/device-store";

// One clock for all visible devices. Hidden tabs can miss ticks, so always
// calculate from the actual receipt time and refresh when the tab returns.
const listeners = new Set<() => void>();
let timer: number;
function tick() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    timer = window.setInterval(tick, 1000);
    document.addEventListener("visibilitychange", tick);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    }
  };
}

function age(seconds: number) {
  if (seconds < 60) return seconds + "s";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m";
  if (seconds < 86400) return Math.floor(seconds / 3600) + "h";
  return Math.floor(seconds / 86400) + "d";
}

function LastReport({ at, timeout, remote }: { at: number; timeout?: number; remote: boolean }) {
  const elapsed = useSyncExternalStore(subscribe, () => Math.max(0, Math.floor((Date.now() - at) / 1000)));
  const overdue = isReportTimeout(timeout) && elapsed >= timeout;
  return (
    <>
      <span title={new Date(at).toLocaleString()}>
        {remote ? "Last successful fetch" : "Last live report"} {age(elapsed)} ago
      </span>
      {isReportTimeout(timeout) && (
        <span className={overdue ? "text-amber-200" : "text-accent"}>{overdue ? "Overdue" : "Reporting"}</span>
      )}
    </>
  );
}

export function ReportAge({ device, id }: { device: Device; id?: string }) {
  const { lastReportAt, reportTimeoutSeconds, integration } = device;
  return (
    <span id={id} className="flex flex-wrap gap-x-2 text-xs text-secondary tabular-nums">
      {typeof lastReportAt === "number" && Number.isFinite(lastReportAt)
        ? <LastReport at={lastReportAt} timeout={reportTimeoutSeconds} remote={integration === "aeolus-remote"} />
        : "No report yet"}
    </span>
  );
}

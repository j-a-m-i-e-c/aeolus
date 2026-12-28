// frontend/src/components/Layout.tsx — Main application shell.

import { useEffect, useState } from "react";
import { fetchHealth } from "../lib/api-client";
import { Menu, Search, TriangleAlert, X } from "lucide-react";
import { Sidebar } from "./Sidebar";
import { DemoBanner } from "./DemoBanner";
import { MachineAccessBanner } from "./MachineAccessBanner";
import { AeolusLogo } from "./AeolusLogo";
import { AeolusWordmark } from "./AeolusWordmark";
import { useDeviceStore } from "../store/device-store";
import { useDashboardStore } from "../store/dashboard-store";

const HEALTH_POLL_MS = 30_000;
const HEALTH_TIMEOUT_MS = 10_000;

export function Layout({ children, onSearchDevices }: { children: React.ReactNode; onSearchDevices?: () => void }) {
  const deviceSearch = onSearchDevices && (
    <button type="button" aria-label="Search devices" title="Search devices (Ctrl+K or ⌘K)" onClick={onSearchDevices}
      className="ml-auto shrink-0 inline-flex items-center justify-center w-10 h-10 rounded-lg text-secondary hover:text-primary hover:bg-elevated">
      <Search size={19} aria-hidden="true" />
    </button>
  );
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const setHealth = useDeviceStore((s) => s.setHealth);
  const markHealthUnavailable = useDeviceStore((s) => s.markHealthUnavailable);

  // One authenticated shell feeds every health indicator, even across route changes.
  useEffect(() => {
    let cancelPoll: (() => void) | undefined;
    const poll = async () => {
      cancelPoll?.();
      const request = new AbortController();
      const { signal } = request;
      // A stalled fetch or body read may never reject, even after abort.
      const timeout = window.setTimeout(() => {
        request.abort();
        markHealthUnavailable();
      }, HEALTH_TIMEOUT_MS);
      cancelPoll = () => {
        window.clearTimeout(timeout);
        request.abort();
      };
      try {
        const health = await fetchHealth(signal);
        if (!signal.aborted) setHealth(health);
      } catch {
        if (!signal.aborted) markHealthUnavailable();
      } finally {
        window.clearTimeout(timeout);
      }
    };
    // Strict Mode replays mount effects. Skip the discarded mount's request.
    let mounted = true;
    queueMicrotask(() => { if (mounted) void poll(); });
    const timer = window.setInterval(() => { void poll(); }, HEALTH_POLL_MS);
    return () => {
      mounted = false;
      window.clearInterval(timer);
      cancelPoll?.();
      setHealth(null);
    };
  }, [setHealth, markHealthUnavailable]);

  const dataWriteWarning = useDeviceStore((s) => s.dataWriteWarning);
  const layoutConflict = useDashboardStore((s) => s.layoutConflict);
  const layoutSaveFailed = useDashboardStore((s) => s.layoutSaveFailed);
  const canRetry = useDashboardStore((s) => !s.layoutConflict && s.layoutRevision != null);
  const persistLayout = useDashboardStore((s) => s.persistLayout);
  const resetLayout = useDashboardStore((s) => s.resetLayout);

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background">
      <div className="shrink-0"><DemoBanner /></div>
      <MachineAccessBanner />
      {dataWriteWarning && (
        <div role="alert" className="shrink-0 flex items-center gap-3 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs leading-5 text-amber-100">
          <TriangleAlert size={16} aria-hidden="true" className="shrink-0 text-amber-300" />
          <span className="min-w-0 flex-1">
            <strong>Some automation data was not saved.</strong> Actions may already have run. Check Data Store limits and logs.
          </span>
          <button
            type="button"
            aria-label="Dismiss data write warning"
            onClick={() => useDeviceStore.getState().setDataWriteWarning(false)}
            className="shrink-0 rounded-md p-2 hover:bg-amber-400/10"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      )}
      {(layoutConflict || layoutSaveFailed) && (
        <div role="alert" className="shrink-0 flex items-center justify-between gap-3 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-100">
          <span>
            {layoutConflict ? "The dashboard changed in another browser." : "Could not confirm the layout was saved."}
            {" "}Your changes are still in this tab. Reloading discards unsaved layout changes.
          </span>
          <button type="button" onClick={() => canRetry ? persistLayout() : void resetLayout()} className="shrink-0 rounded-md border border-amber-400/40 px-3 py-1 font-medium hover:bg-amber-400/10">
            {canRetry ? "Retry save" : "Reload latest layout"}
          </button>
        </div>
      )}
      <div className="md:hidden shrink-0 z-40 h-14 px-3 flex items-center gap-3 border-b border-[#2A3441] bg-surface/95 backdrop-blur">
        <button type="button" onClick={() => setMobileNavOpen(true)} className="w-10 h-10 inline-flex items-center justify-center rounded-lg border border-[#2A3441] text-[#9AA6B2] hover:text-[#E6EDF3] hover:bg-elevated/60 transition-colors" aria-label="Open navigation" aria-expanded={mobileNavOpen}>
          <Menu size={19} />
        </button>
        <AeolusLogo size={30} />
        <AeolusWordmark compact />
        {deviceSearch}
      </div>

      <div className="flex flex-1 min-h-0">
        <Sidebar deviceSearch={deviceSearch} mobileOpen={mobileNavOpen} onClose={() => setMobileNavOpen(false)} />
        {mobileNavOpen && <button type="button" className="md:hidden fixed inset-0 z-40 bg-black/60" onClick={() => setMobileNavOpen(false)} aria-label="Close navigation" />}
        <main className="flex-1 min-w-0 p-2.5 sm:p-4 md:p-6 overflow-auto">{children}</main>
      </div>
    </div>
  );
}

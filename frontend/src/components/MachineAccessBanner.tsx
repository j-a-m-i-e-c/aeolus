// frontend/src/components/MachineAccessBanner.tsx — persistent admin warning while
// machine access is suspended (H3a).
//
// Shown to admins on every page while Project API callers are refused because the
// server cannot confirm that earlier revocations still hold. It reads the status when
// the app opens, when the window regains focus and after a recovery; it does not poll.
// "Review" opens the same recovery view as the Endpoints section. Public-demo sessions
// never see it: the management routes are closed to them.

import { useCallback, useEffect, useState } from "react";
import { ShieldAlert } from "lucide-react";
import { PUBLIC_DEMO } from "../lib/env";
import { fetchMachineAccess, type MachineAccessRecoveryResult, type MachineAccessStatus } from "../lib/project-api";
import { useAuthStore } from "../store/auth-store";
import { MACHINE_ACCESS_CHANGED, notifyMachineAccessChanged, recoveryOutcome } from "../lib/machine-access";
import { MachineAccessRecovery } from "./endpoints/MachineAccessRecovery";
import { Button, Notice, Overlay } from "./endpoints/ui";

export function MachineAccessBanner() {
  const isAdmin = useAuthStore((state) => state.user?.role === "admin");
  const [status, setStatus] = useState<MachineAccessStatus | null>(null);
  const [open, setOpen] = useState(false);
  const [outcome, setOutcome] = useState<string | null>(null);
  const enabled = isAdmin && !PUBLIC_DEMO;

  const read = useCallback(async () => {
    try {
      setStatus(await fetchMachineAccess());
    } catch {
      // Not shown when the status cannot be read; Endpoints reports its own errors.
    }
  }, []);

  useEffect(() => {
    if (!enabled) return undefined;
    void read();
    const onChange = () => void read();
    window.addEventListener("focus", onChange);
    window.addEventListener(MACHINE_ACCESS_CHANGED, onChange);
    return () => {
      window.removeEventListener("focus", onChange);
      window.removeEventListener(MACHINE_ACCESS_CHANGED, onChange);
    };
  }, [enabled, read]);

  if (!enabled) return null;

  const onRecovered = (result: MachineAccessRecoveryResult) => {
    setStatus(result.status);
    setOutcome(recoveryOutcome(result));
    notifyMachineAccessChanged();
  };

  return (
    <>
      {status?.suspended && (
        <div role="alert" className="shrink-0 flex flex-wrap items-center justify-between gap-3 border-b border-[#EF4444]/35 bg-[#EF4444]/10 px-4 py-2 text-xs text-[#FECACA]">
          <span className="inline-flex items-center gap-2">
            <ShieldAlert size={14} className="shrink-0" />
            <span><strong>Project API access is suspended.</strong> API clients are refused and approved event deliveries are paused.</span>
          </span>
          <Button tone="danger" onClick={() => { setOutcome(null); setOpen(true); }}>Review</Button>
        </div>
      )}
      {open && status && (
        <Overlay>
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onKeyDown={(event) => { if (event.key === "Escape") setOpen(false); }}>
            <div role="dialog" aria-modal="true" aria-label="Machine access" className="w-full max-w-lg space-y-4 rounded-xl border border-[#2A3441] bg-[#10161F] p-5 shadow-xl">
              {outcome ? <Notice tone="ok">{outcome}</Notice> : status.suspended ? <MachineAccessRecovery status={status} onRecovered={onRecovered} /> : <Notice tone="ok">{status.explanation}</Notice>}
              <div className="flex justify-end"><Button onClick={() => setOpen(false)}>Close</Button></div>
            </div>
          </div>
        </Overlay>
      )}
    </>
  );
}

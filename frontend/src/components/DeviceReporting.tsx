import { useId, useState } from "react";
import { usePendingAction } from "../hooks/usePendingAction";
import { ApiRequestError, fetchDevice, saveReportTimeout } from "../lib/api-client";
import { isReportTimeout, MAX_REPORT_TIMEOUT_SECONDS } from "../lib/device-reporting";
import { useAuthStore } from "../store/auth-store";
import { useTabView } from "./tabs/tab-view";
import { useDeviceStore, type Device } from "../store/device-store";
import { ReportAge } from "./ReportAge";

type Draft = { value: string; expected: number | null };

function TimeoutEditor({ device }: { device: Device }) {
  const current = device.reportTimeoutSeconds ?? null;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [warning, setWarning] = useState("");
  const { pending, run } = usePendingAction();
  const hintId = useId();
  const changed = draft !== null && draft.expected !== current;

  function save(seconds: number | null) {
    if (!draft || changed || (seconds !== null && !isReportTimeout(seconds))) return;
    const session = useAuthStore.getState().session;
    const { expected } = draft;
    function apply(value: number | null) {
      if (useAuthStore.getState().session === session) {
        useDeviceStore.getState().setReportTimeout(device.id, value, expected);
      }
    }
    setWarning("");
    run(async () => {
      try {
        const result = await saveReportTimeout(device.id, seconds, expected);
        if (result.deviceId !== device.id || result.reportTimeoutSeconds !== seconds) throw new Error();
        apply(result.reportTimeoutSeconds);
        setDraft(null);
      } catch (error) {
        if (!(error instanceof ApiRequestError) || error.status !== 409) throw error;
        // Refresh only the setting. A full device replacement could roll back
        // live readings that arrived during the edit.
        try {
          const latest = await fetchDevice(device.id);
          const timeout = latest.reportTimeoutSeconds ?? null;
          if (latest.id !== device.id || (timeout !== null && !isReportTimeout(timeout))) throw new Error();
          apply(timeout);
          setWarning("The timeout changed elsewhere. Review the current setting before editing again.");
        } catch {
          setWarning("The timeout changed elsewhere. Reload the page to check the latest setting.");
        }
        setDraft(null);
      }
    }, error => {
      if (error instanceof ApiRequestError && error.status === 403) {
        setWarning("Only admins can change this timeout. Sign in as an admin to try again.");
      } else {
        setWarning("Could not confirm the timeout. Check your connection and reload the page.");
      }
    });
  }

  return (
    <>
      {!draft ? (
        <button type="button" className="py-1 text-accent hover:underline" disabled={pending}
          onClick={() => { setWarning(""); setDraft({ value: current?.toString() ?? "", expected: current }); }}>
          Edit timeout
        </button>
      ) : (
        <form className="space-y-2" onSubmit={event => { event.preventDefault(); save(Number(draft.value)); }}>
          <label className="flex flex-wrap items-center gap-2">
            Timeout (seconds)
            <input type="number" min={1} max={MAX_REPORT_TIMEOUT_SECONDS} step={1} required autoFocus
              aria-describedby={hintId} disabled={pending || changed} value={draft.value}
              className="w-28 rounded-md border border-[#30363D] bg-surface px-2 py-1.5 text-[#E6EDF3]"
              onChange={event => setDraft({ ...draft, value: event.target.value })} />
          </label>
          <p id={hintId}>Choose 1 to 31,536,000 whole seconds. Allow longer than the usual gap between reports.</p>
          {changed && !pending && <p role="alert" className="text-amber-200">
            The timeout changed elsewhere. Cancel and reopen the editor to use the latest setting.
          </p>}
          <div className="flex flex-wrap items-center gap-3">
            <button type="submit" disabled={pending || changed || !isReportTimeout(Number(draft.value)) || Number(draft.value) === current}
              className="rounded-md bg-primary/20 px-2.5 py-2 text-primary disabled:opacity-50">
              Save timeout
            </button>
            {draft.expected !== null && <button type="button" className="py-2 text-amber-200 disabled:opacity-50"
              disabled={pending || changed} onClick={() => save(null)}>Turn off timeout</button>}
            <button type="button" disabled={pending} className="py-2"
              onClick={() => { setDraft(null); setWarning(""); }}>Cancel</button>
          </div>
        </form>
      )}
      {pending && <p role="status">Checking timeout…</p>}
      {warning && <p role="alert" className="text-amber-200">{warning}</p>}
    </>
  );
}

export function DeviceReporting({ device }: { device: Device }) {
  const isAdmin = useAuthStore(s => s.user?.role === "admin");
  const tab = useTabView();
  const timeout = device.reportTimeoutSeconds;
  return (
    <section aria-label="Live reports" className="bg-background rounded-xl p-4 mb-4 space-y-2 text-xs text-secondary">
      <h3 className="font-semibold uppercase tracking-wider">Live reports</h3>
      <ReportAge device={device} />
      {device.integration === "aeolus-remote" && <p>A successful fetch can still contain older measurements. Check the sample time below.</p>}
      <p role="status">{timeout ? `Timeout ${timeout} second${timeout === 1 ? "" : "s"}` : "Timeout off"}</p>
      {isAdmin && (tab
        ? <p>To change the device timeout for the whole site, open System and search for this device. For one reading here, use Tab resources.</p>
        : <TimeoutEditor key={device.id} device={device} />)}
    </section>
  );
}

// Execution history is high-volume diagnostic data with configurable retention.
// Command evidence is retained indefinitely; there is deliberately no UI to prune it.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, Check, History } from "lucide-react";
import { authFetch } from "../../lib/auth-fetch";
import { useReadOnlyDemo } from "../../hooks/useReadOnlyDemo";

const API_URL = import.meta.env.VITE_API_URL || `http://${window.location.hostname}:3001`;
const MIN_RETENTION_DAYS = 1;
const MAX_RETENTION_DAYS = 3650;
const REQUEST_TIMEOUT_MS = 30_000;
type Days = number | null;
type Change = { executionHistoryDays: Days; expectedExecutionHistoryDays: Days };
type Status =
  | { kind: "loading" | "ready" | "saving" | "saved" }
  | { kind: "refused" | "reload"; message: string };

function validDays(value: unknown): value is Days {
  return value === null || (typeof value === "number" && Number.isInteger(value) &&
    value >= MIN_RETENTION_DAYS && value <= MAX_RETENTION_DAYS);
}

const description = "One entry per automation execution, including the trigger, outcome and duration.";
export function HistoryRetentionCard() {
  const readOnly = useReadOnlyDemo();
  const [saved, setSaved] = useState<Days | undefined>(undefined);
  const [days, setDays] = useState("7");
  const [forever, setForever] = useState(false);
  const warningId = useId();
  const [confirmation, setConfirmation] = useState<"idle" | "open" | "cancelled">("idle");
  const confirming = confirmation === "open";
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const pending = useRef<AbortController | null>(null);

  // Only a successful read establishes a baseline after a missing receipt.
  // Preserve the operator's proposal on refresh and recompute the deletion warning.
  const request = useCallback(async (intent: "load" | "refresh" | Change) => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    const write = typeof intent === "object";
    setConfirmation("idle");
    setStatus({ kind: write ? "saving" : "loading" });

    const failure: Status = { kind: "reload", message: write
      ? "Could not confirm the change. It may already have taken effect. Refresh retention before saving again."
      : "History retention settings could not be loaded." };
    const timer = setTimeout(() => {
      pending.current = null;
      controller.abort();
      setStatus(failure);
    }, REQUEST_TIMEOUT_MS);
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });

    try {
      const res = await authFetch(`${API_URL}/api/system/retention`, write
        ? { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(intent), signal }
        : { cache: "no-store", signal });
      if (signal.aborted) return;
      if (write && res.status === 409) {
        setStatus({ kind: "reload", message: "History retention changed elsewhere. Refresh retention to review your change." });
        return;
      }
      if (write && res.status >= 400 && res.status < 500 && res.status !== 408) {
        const body = await res.json().catch(() => null);
        if (!signal.aborted) setStatus({ kind: "refused", message: typeof body?.error === "string" && body.error
          ? body.error : "The server refused this change." });
        return;
      }
      const value: unknown = res.status === 200 ? (await res.json())?.executionHistoryDays : undefined;
      if (signal.aborted) return;
      if (!validDays(value) || (write && value !== intent.executionHistoryDays)) {
        setStatus(failure);
        return;
      }
      setSaved(value);
      if (intent !== "refresh") {
        setForever(value === null);
        setDays(String(value ?? 7));
      }
      setStatus({ kind: write ? "saved" : "ready" });
    } catch {
      if (!signal.aborted) setStatus(failure);
    } finally {
      clearTimeout(timer);
      if (pending.current === controller) pending.current = null;
    }
  }, []);

  useEffect(() => {
    void request("load");
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [request]);

  const alert = "message" in status && <div className="space-y-2">
    <p role="alert" className="text-sm text-[#FCA5A5]">{status.message}</p>
    {status.kind === "reload" && <button type="button" className="text-sm text-[#5CE1E6] underline"
      onClick={() => void request(saved === undefined ? "load" : "refresh")}>Refresh retention</button>}
  </div>;
  if (saved === undefined) {
    return <div className="bg-surface border border-[#2A3441] rounded-xl p-4 space-y-2"><Header />
      {alert || <p className="text-sm text-[#9AA6B2]">Loading…</p>}
    </div>;
  }
  const parsed = Number(days);
  const valid = forever || (/^\d+$/.test(days.trim()) && validDays(parsed));
  const next = forever ? null : parsed;
  const shortens = next !== null && (saved === null || next < saved);
  const locked = status.kind === "loading" || status.kind === "saving" || status.kind === "reload";
  const canSave = !readOnly && !locked && valid && next !== saved;
  const edit = (value: string | boolean) => {
    if (locked || pending.current) return;
    if (typeof value === "string") setDays(value);
    else setForever(value);
    setConfirmation("idle");
    setStatus({ kind: "ready" });
  };
  const save = () => {
    if (!canSave || pending.current) return;
    if (shortens && !confirming) { setConfirmation("open"); return; }
    void request({ executionHistoryDays: next, expectedExecutionHistoryDays: saved });
  };
  return <div className="bg-surface border border-[#2A3441] rounded-xl p-4 space-y-4">
    <div><Header />
      <p className="text-xs text-[#6B7785]">Execution logs are kept for seven days by default. Completed command evidence is preserved indefinitely and is not affected by this setting.</p>
      {readOnly && <p className="text-xs text-[#72B7E6] mt-1">Public demo: changes here cannot be saved.</p>}
    </div>
    <div className="space-y-1.5">
      {!locked && <p className="text-sm text-[#E6EDF3]">Current setting keeps execution logs {saved === null ? "forever" : `for ${saved} day${saved === 1 ? "" : "s"}`}.</p>}
      <label htmlFor="retention-execution" className="text-xs text-[#6B7785] uppercase tracking-wider block">Execution history</label>
      <div className="flex flex-wrap items-center gap-3">
        <input id="retention-execution" type="number" min={1} max={3650} step={1} value={days}
          disabled={forever || locked} aria-invalid={!valid} onChange={(e) => edit(e.target.value)}
          className="w-24 text-sm bg-background border border-[#2A3441] rounded-lg px-3 py-1.5 text-[#E6EDF3] font-mono" />
        <span className="text-xs text-[#6B7785]">days</span>
        <label className="flex items-center gap-1.5 text-xs text-[#9AA6B2] cursor-pointer">
          <input type="checkbox" disabled={locked} checked={forever} onChange={(e) => edit(e.target.checked)} className="accent-primary" />
          Keep forever
        </label>
      </div>
      <p className="text-xs text-[#6B7785]">{description}</p>
      {!valid && <p className="text-xs text-[#EF4444]">Enter a whole number of days from 1 to 3650.</p>}
      {forever && <p className="text-xs text-[#F59E0B]">Kept forever, these logs grow without limit.</p>}
    </div>
    {confirming && canSave && <div className="bg-[#F59E0B]/5 border border-[#F59E0B]/20 rounded-lg p-3 flex items-start gap-2">
      <AlertTriangle size={14} className="text-[#F59E0B] mt-0.5 shrink-0" />
      <div className="space-y-2"><p id={warningId} className="text-xs text-[#E6EDF3]">
        Saving immediately removes execution logs older than {next} day{next === 1 ? "" : "s"}. This cannot be undone. Command evidence is not deleted.
      </p><div className="flex items-center gap-2">
        <button type="button" aria-describedby={warningId} onClick={save} className="bg-[#F59E0B]/20 text-[#F59E0B] border border-[#F59E0B]/30 rounded-lg px-3 py-1.5 text-xs font-medium">Delete older logs and save</button>
        <button type="button" autoFocus aria-describedby={warningId} onClick={() => setConfirmation("cancelled")} className="text-xs text-[#9AA6B2] border border-[#2A3441] rounded-lg px-3 py-1.5">Cancel</button>
      </div></div>
    </div>}
    {alert}
    {(!confirming || !canSave) && <div className="flex items-center gap-3">
      <button type="button" autoFocus={confirmation === "cancelled"} onClick={save} disabled={!canSave}
        className="flex items-center gap-1.5 bg-primary hover:bg-primary/90 text-white rounded-lg px-4 py-2 text-xs font-medium disabled:opacity-50">
        <Check size={14} />{readOnly ? "Demo preview · not saved" : "Save"}
      </button>
      <span aria-live="polite" className="text-sm text-[#9AA6B2]">
        {status.kind === "saving" && "Saving…"}
        {status.kind === "loading" && "Refreshing…"}
        {status.kind === "saved" && "Saved and applied"}
      </span>
    </div>}
  </div>;
}
function Header() {
  return <div className="flex items-center gap-2 mb-2"><History size={14} className="text-primary" />
    <span className="text-sm font-semibold text-[#9AA6B2] uppercase tracking-wider">History retention</span>
  </div>;
}

// frontend/src/components/endpoints/MachineAccessRecovery.tsx — review and recover
// suspended machine access (H3a).
//
// Machine access (Project API keys and grants) is suspended when the server cannot
// confirm that access revoked earlier is still revoked: a restored database, a replaced
// keyring, or a damaged record of revocations. Every caller with a valid key and grant
// then gets 503. Recovery revokes every key and grant and lifts the suspension; nothing
// is restored, so new keys and grants must be issued afterwards.
//
// Shown in the Endpoints section and from the admin banner. The server checks the
// confirmation and the admin role; this only explains and asks.

import { useId, useState } from "react";
import { ShieldAlert } from "lucide-react";
import { recoverMachineAccess, type MachineAccessRecoveryResult, type MachineAccessStatus } from "../../lib/project-api";
import { plural } from "../../lib/machine-access";
import { Button, Notice } from "./ui";

const messageOf = (error: unknown) => (error instanceof Error ? error.message : "The request failed");

export interface MachineAccessRecoveryProps {
  status: MachineAccessStatus;
  /** Called after a successful recovery, with what it did. */
  onRecovered: (result: MachineAccessRecoveryResult) => void;
}

export function MachineAccessRecovery({ status, onRecovered }: MachineAccessRecoveryProps) {
  const [understood, setUnderstood] = useState(false);
  const [replaceRecord, setReplaceRecord] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const understoodId = useId();
  const replaceId = useId();
  const discard = status.recovery === "discard-untrusted-journal";
  const ready = understood && (!discard || replaceRecord) && !busy;
  const { credentials, grants, eventApprovals } = status.invalidates;

  const recover = async () => {
    setBusy(true);
    setError(null);
    try {
      onRecovered(await recoverMachineAccess(discard && replaceRecord));
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 text-[11px] leading-relaxed text-[#B9C4CF]">
      <div className="flex items-start gap-2">
        <ShieldAlert size={14} className="mt-0.5 shrink-0 text-[#FCA5A5]" />
        <div className="space-y-1">
          <p className="font-semibold text-[#E6EDF3]">Project API access is suspended</p>
          <p>{status.explanation}</p>
          <p>Until it is recovered, every API client with a valid key and grant gets <strong>503</strong>, and no endpoint handler runs. Approved event deliveries are paused. Dashboard sign-in has a separate recovery process.</p>
          {status.reapplied !== null && status.reapplied > 0 && (
            <p>{plural(status.reapplied, "earlier revocation")} {status.reapplied === 1 ? "was" : "were"} applied to the restored database again.</p>
          )}
        </div>
      </div>

      {status.reason === "journal-unwritable" ? null : <>
      <div className="rounded-md border border-[#2A3441] bg-[#0B0F14] px-3 py-2">
        <p className="font-semibold text-[#E6EDF3]">Recovery revokes all machine access</p>
        <p>
          {plural(credentials, "API key")} and {plural(grants, "grant")} will be revoked permanently. Client records are kept.
          Issue new keys, grant routes again and update each consumer, including Aeolus Remote connectors.
        </p>
        <p className="mt-1">
          Recovery will withdraw {plural(eventApprovals, "event subscription approval")}.
          {eventApprovals > 0 && " To resume delivery, open Events → Bindings on each receiving project, bind the producer again and review and approve the contract."}
        </p>
        {status.reason === "initialisation-required" && (
          <p className="mt-1 text-[#9AA6B2]">
            Only if you trust every current key, grant and event approval, an administrator can keep them by running this command with the backend stopped.{" "}
            <code className="font-mono">aeolus-secrets access-init --db &lt;path&gt; --trust-current-state</code>.
          </p>
        )}
      </div>

      <label htmlFor={understoodId} className="flex items-start gap-2">
        <input id={understoodId} type="checkbox" checked={understood} onChange={(event) => setUnderstood(event.target.checked)} disabled={busy} className="mt-0.5" />
        <span>I understand that every Project API key and grant will be revoked and every event subscription approval withdrawn.</span>
      </label>
      {discard && (
        <label htmlFor={replaceId} className="flex items-start gap-2">
          <input id={replaceId} type="checkbox" checked={replaceRecord} onChange={(event) => setReplaceRecord(event.target.checked)} disabled={busy} className="mt-0.5" />
          <span>Replace the record of revocations, which cannot be trusted. The old record is kept beside the new one, not deleted.</span>
        </label>
      )}

      {error && <Notice tone="error">{error}</Notice>}
      <div className="flex flex-wrap items-center gap-2">
        <Button tone="danger" onClick={() => void recover()} disabled={!ready}>
          {busy ? "Recovering…" : "Revoke all machine access and resume"}
        </Button>
        <span className="text-[10px] text-[#7E8A98]">
          Or, with the backend stopped: <code className="font-mono">aeolus-secrets access-recovery --db &lt;path&gt;{discard ? " --discard-untrusted-journal" : ""}</code>
        </span>
      </div>
      </>}
    </div>
  );
}


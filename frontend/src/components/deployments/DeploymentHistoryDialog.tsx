// frontend/src/components/deployments/DeploymentHistoryDialog.tsx — an automation's
// deployment history (F2-D3): every version, which one runs now, pinning, and restoring an
// earlier version after reviewing what it would change.
//
// A restore is a new version built from an old one. It never rewinds the automation: its
// readings, evidence, commands already sent, device bindings and published API stay as
// they are. The server decides everything; this screen shows the preview it returns, sends
// the revision that preview was based on, and reports a refusal in plain words together
// with what is running afterwards.
import { useCallback, useEffect, useMemo, useState } from "react";
import { History, Pin, PinOff, RotateCcw } from "lucide-react";
import { authFetch } from "../../lib/auth-fetch";
import { API_URL } from "../../lib/env";
import {
  DeploymentRequestError,
  describeOrigin,
  describeRestoreRefusal,
  describeRuntime,
  describeTriggerPair,
  fetchDeployment,
  fetchDeploymentHistory,
  previewRestore,
  restoreDeployment,
  setDeploymentPinned,
  type DeploymentHistory,
  type DeploymentSummary,
  type RestorePreview,
} from "../../lib/deployment-api";
import { diffLines } from "../../lib/line-diff";
import { Button, Notice, Pill } from "../endpoints/ui";
import { Fact, INPUT_CLASS, PackageDialog } from "../packages/PackageDialog";

export const MAX_NOTE_LENGTH = 500;

/** What a restore keeps, said before every restore. */
export const RESTORE_KEEPS =
  "Restoring makes a new version from this one. Readings, automation state, execution and command history, and the published API and its access stay exactly as they are. Device bindings are kept for every role this version still declares; bindings for roles it no longer declares are removed, and no device is assigned automatically. Commands already sent are not undone, and nothing is re-sent.";

const when = (at: number) => new Date(at).toLocaleString();

type Outcome = { tone: "ok" | "warn" | "error"; message: string; detail?: string } | null;

export function DeploymentHistoryDialog({ automationId, automationName, onClose, onRestored }: {
  automationId: string;
  automationName: string;
  onClose: () => void;
  /** After a restore commits, so the pane reloads what it shows. */
  onRestored: () => void;
}) {
  const [history, setHistory] = useState<DeploymentHistory | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    try {
      setHistory(await fetchDeploymentHistory(automationId));
      setLoadError(null);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "The deployment history could not be loaded");
    }
  }, [automationId]);
  useEffect(() => { void reload(); }, [reload]);

  const pin = async (deployment: DeploymentSummary) => {
    setOutcome(null);
    try {
      await setDeploymentPinned(automationId, deployment.generation, !deployment.pinned);
      await reload();
    } catch (error) {
      setOutcome({ tone: "error", message: error instanceof Error ? error.message : "The version could not be pinned" });
    }
  };

  const runtime = describeRuntime(history?.runtime ?? null);
  return (
    <PackageDialog
      wide
      title="Deployment history"
      subtitle={<span>{automationName}</span>}
      busy={busy}
      onClose={onClose}
      footer={<Button onClick={onClose} disabled={busy}>Close</Button>}
    >
      <div className="space-y-4 px-5 py-4">
        {loadError && <Notice tone="error">{loadError}</Notice>}
        {!history && !loadError && <p className="text-[11px] text-[#6B7785]">Loading the history…</p>}
        {history && !history.supported && <Notice tone="info">Only Automation Projects keep a deployment history.</Notice>}
        {history?.supported && (
          <>
            <dl className="space-y-1" aria-label="Now">
              <Fact label="Now"><span data-runtime-state={history.runtime?.state ?? "unknown"}><Pill tone={runtime.tone}>{runtime.tone === "error" ? "Not running" : runtime.tone === "ok" ? "Running" : runtime.tone === "warn" ? "Restoring" : "Stopped"}</Pill> {runtime.text}</span></Fact>
              <Fact label="Kept">{history.usage.count} of {history.usage.limits.perAutomationCount} versions, {history.usage.pinnedCount} pinned. Older unpinned versions are removed first.</Fact>
            </dl>
            {outcome && (
              <Notice tone={outcome.tone}>
                <p>{outcome.message}</p>
                {outcome.detail && <p className="mt-1 text-[#9AA6B2]">{outcome.detail}</p>}
              </Notice>
            )}
            <ol className="divide-y divide-[#202A36] rounded-lg border border-[#202A36]" aria-label="Versions">
              {history.deployments.map((deployment) => (
                <li key={deployment.generation} className={`flex flex-wrap items-start gap-3 px-3 py-2 ${selected === deployment.generation ? "bg-[#171E28]" : ""}`} data-generation={deployment.generation}>
                  <div className="min-w-0 flex-1 text-[11px] leading-relaxed">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-[#E6EDF3]">Version {deployment.generation}</span>
                      {deployment.current && <Pill tone="ok">Active</Pill>}
                      {deployment.pinned && <Pill tone="off">Pinned</Pill>}
                      <span className="text-[#9AA6B2]">{describeOrigin(deployment)}</span>
                    </div>
                    <div className="text-[10px] text-[#6B7785]">{when(deployment.createdAt)} · {deployment.createdBy}</div>
                    {deployment.note && <p className="mt-0.5 text-[10px] text-[#B9C4CF]">“{deployment.note}”</p>}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button onClick={() => void pin(deployment)} disabled={busy} aria-label={`${deployment.pinned ? "Unpin" : "Pin"} version ${deployment.generation}`}>
                      {deployment.pinned ? <PinOff size={11} /> : <Pin size={11} />}{deployment.pinned ? "Unpin" : "Pin"}
                    </Button>
                    {!deployment.current && (
                      <Button tone={selected === deployment.generation ? "primary" : "quiet"} onClick={() => { setOutcome(null); setSelected(deployment.generation); }} disabled={busy} aria-label={`Review version ${deployment.generation}`}>
                        <History size={11} />Review
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ol>
            {selected !== null && (
              <RestoreReview
                key={selected}
                automationId={automationId}
                generation={selected}
                busy={busy}
                setBusy={setBusy}
                onRestored={async (message) => {
                  setSelected(null);
                  setOutcome({ tone: "ok", message });
                  await reload();
                  onRestored();
                }}
                onRefused={async (next) => { setOutcome(next); await reload(); }}
              />
            )}
          </>
        )}
      </div>
    </PackageDialog>
  );
}

type FileSides = { current: Map<string, string>; restored: Map<string, string> };

/** The preview of restoring one version, its warnings, and the restore itself. */
function RestoreReview({ automationId, generation, busy, setBusy, onRestored, onRefused }: {
  automationId: string;
  generation: number;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onRestored: (message: string) => Promise<void>;
  onRefused: (outcome: Outcome) => Promise<void>;
}) {
  const [trigger, setTrigger] = useState<"current" | "historical">("current");
  const [preview, setPreview] = useState<RestorePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [disable, setDisable] = useState(false);
  const [sides, setSides] = useState<FileSides | null>(null);
  const [openPath, setOpenPath] = useState<string | null>(null);

  const load = useCallback(async () => {
    setPreviewError(null);
    try {
      setPreview(await previewRestore(automationId, generation, trigger));
    } catch (error) {
      setPreview(null);
      setPreviewError(error instanceof DeploymentRequestError && error.status === 403
        ? "You can read this history, but restoring needs write permission on this automation."
        : error instanceof DeploymentRequestError ? describeRestoreRefusal(error) : "The preview could not be loaded");
    }
  }, [automationId, generation, trigger]);
  useEffect(() => { void load(); }, [load]);

  // Both versions' files, for the diff: what is stored now, and the version under review.
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const [stored, version] = await Promise.all([
          authFetch(`${API_URL}/api/automations/${encodeURIComponent(automationId)}/project`, { cache: "no-store" }).then(async (res) => {
            if (!res.ok) throw new Error(String(res.status));
            return (await res.json() as { files: Array<{ path: string; content: string }> }).files;
          }),
          fetchDeployment(automationId, generation),
        ]);
        if (!live) return;
        setSides({
          current: new Map(stored.map((file) => [file.path, file.content])),
          restored: new Map(version.content.project.files.map((file) => [file.path, file.content])),
        });
      } catch {
        if (live) setSides(null);
      }
    })();
    return () => { live = false; };
  }, [automationId, generation]);

  if (previewError) return <Notice tone="error">{previewError}</Notice>;
  if (!preview) return <p className="text-[11px] text-[#6B7785]">Preparing the preview of version {generation}…</p>;

  const needsDisable = preview.enabled && !preview.activation.ready;
  const blocked = !preview.compile.ok || preview.identicalToCurrent || preview.restoring || (needsDisable && !disable);
  const changed = preview.files.filter((file) => file.change !== "unchanged");

  const restore = async () => {
    setBusy(true);
    try {
      const result = await restoreDeployment(automationId, generation, preview.basedOnRevision, { trigger, note, disable });
      const now = describeRuntime(result.runtime);
      await onRestored(`Version ${generation} was restored as version ${result.deployment.generation}. ${now.text}.`);
    } catch (error) {
      if (error instanceof DeploymentRequestError) {
        const after = describeRuntime(error.runtime);
        await onRefused({ tone: error.reason === "drain-timeout" || error.reason === "revision-changed" ? "warn" : "error", message: describeRestoreRefusal(error), detail: error.runtime ? `Now: ${after.text}.` : undefined });
        if (error.reason === "revision-changed") await load();
      } else {
        await onRefused({ tone: "error", message: error instanceof Error ? error.message : "The version could not be restored" });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label={`Restore version ${generation}`} className="space-y-3 rounded-lg border border-[#2A3441] p-3">
      <h3 className="text-xs font-semibold text-[#E6EDF3]">Restore version {generation}?</h3>
      <p className="text-[10px] leading-relaxed text-[#9AA6B2]">{RESTORE_KEEPS}</p>

      {!preview.compile.ok && (
        <Notice tone="error">
          <p>This version does not compile with today's compiler, so it cannot be restored.</p>
          <ul className="mt-1 list-disc pl-4">{preview.compile.problems.map((p, i) => <li key={i}>{p.path ? <span className="font-mono">{p.path}:{p.line} </span> : null}{p.message}</li>)}</ul>
        </Notice>
      )}
      {preview.identicalToCurrent && <Notice tone="info">The automation already runs exactly this version.</Notice>}
      {preview.restoring && <Notice tone="warn">Another restore of this automation is in progress.</Notice>}

      <div className="space-y-1" role="radiogroup" aria-label="Trigger">
        <p className="text-[11px] font-semibold text-[#E6EDF3]">Trigger</p>
        <label className="flex items-start gap-2 text-[11px] text-[#E6EDF3]">
          <input type="radio" name="restore-trigger" checked={trigger === "current"} disabled={busy} onChange={() => setTrigger("current")} />
          <span>Keep the current trigger: {describeTriggerPair(preview.trigger.current)}</span>
        </label>
        {preview.trigger.differs && (
          <label className="flex items-start gap-2 text-[11px] text-[#E6EDF3]">
            <input type="radio" name="restore-trigger" checked={trigger === "historical"} disabled={busy} onChange={() => setTrigger("historical")} />
            <span>Use this version's trigger: {describeTriggerPair(preview.trigger.historical)}</span>
          </label>
        )}
      </div>

      {(preview.declarations.rolesAdded.length > 0 || preview.declarations.rolesRemoved.length > 0) && (
        <Notice tone="warn">
          {preview.declarations.rolesAdded.length > 0 && <p>This version declares roles the current one does not: {preview.declarations.rolesAdded.join(", ")}. They start unbound.</p>}
          {preview.declarations.rolesRemoved.length > 0 && <p>This version no longer declares {preview.declarations.rolesRemoved.join(", ")}. Their device bindings are removed.</p>}
        </Notice>
      )}
      {needsDisable && (
        <Notice tone="error">
          <p>Current bindings cannot fill every required role of this version, so it cannot run enabled:</p>
          <ul className="mt-1 list-disc pl-4">{preview.activation.problems.map((p) => <li key={p.role}><span className="font-mono">{p.role}</span>: {p.message}</li>)}</ul>
          <label className="mt-2 flex items-center gap-2 text-[#E6EDF3]">
            <input type="checkbox" checked={disable} disabled={busy} onChange={(event) => setDisable(event.target.checked)} />
            Restore it disabled, then bind its devices before enabling it
          </label>
        </Notice>
      )}
      {preview.api.declares && preview.api.published && (
        <Notice tone={preview.api.republishRequired ? "warn" : "info"}>
          {preview.api.republishRequired
            ? "Callers keep getting the published API snapshot. This version's endpoints differ from it; publishing them is a separate step that may revoke access to changed routes."
            : "Callers keep getting the published API snapshot, which matches this version's endpoints."}
        </Notice>
      )}
      {preview.enabled && preview.running > 0 && (
        <Notice tone="info">{preview.running} execution{preview.running === 1 ? " is" : "s are"} running. The restore waits for {preview.running === 1 ? "it" : "them"} to finish (at most 40 seconds) before this version starts, so two versions never run at once.</Notice>
      )}

      <div className="space-y-1">
        <p className="text-[11px] font-semibold text-[#E6EDF3]">Source changes</p>
        {changed.length === 0 ? <p className="text-[10px] text-[#6B7785]">No file changes.</p> : (
          <ul className="space-y-1" aria-label="Changed files">
            {changed.map((file) => (
              <li key={file.path}>
                <button type="button" className="flex w-full items-center gap-2 text-left text-[10px] text-[#B9C4CF] hover:text-[#E6EDF3]" aria-expanded={openPath === file.path} onClick={() => setOpenPath(openPath === file.path ? null : file.path)}>
                  <Pill tone={file.change === "removed" ? "error" : file.change === "added" ? "ok" : "warn"}>{file.change === "removed" ? "Removed" : file.change === "added" ? "Added" : "Changed"}</Pill>
                  <span className="font-mono">{file.path}</span>
                </button>
                {openPath === file.path && <FileDiff path={file.path} sides={sides} />}
              </li>
            ))}
          </ul>
        )}
      </div>

      <label className="block space-y-1">
        <span className="text-[11px] font-semibold text-[#E6EDF3]">Note</span>
        <textarea
          className={`${INPUT_CLASS} h-16 resize-none`}
          maxLength={MAX_NOTE_LENGTH}
          value={note}
          disabled={busy}
          placeholder="Why this version is being restored (optional, kept with the history)"
          onChange={(event) => setNote(event.target.value)}
        />
      </label>

      <div className="flex items-center gap-2">
        <Button tone="primary" onClick={() => void restore()} disabled={busy || blocked}>
          <RotateCcw size={11} />{busy ? (preview.enabled && !disable ? "Waiting for running executions…" : "Restoring…") : `Restore version ${generation}`}
        </Button>
        <span className="text-[10px] text-[#6B7785]">Based on revision {preview.basedOnRevision}. A change made after this preview stops the restore.</span>
      </div>
    </section>
  );
}

function FileDiff({ path, sides }: { path: string; sides: FileSides | null }) {
  const diff = useMemo(() => (sides ? diffLines(sides.current.get(path) ?? "", sides.restored.get(path) ?? "") : null), [path, sides]);
  if (!sides || !diff) return <p className="px-2 py-1 text-[10px] text-[#6B7785]">Loading the comparison…</p>;
  if (diff.tooLarge) return <p className="px-2 py-1 text-[10px] text-[#9AA6B2]">This file is too large to compare here. Open the version from the history to read it in full.</p>;
  return (
    <pre className="mt-1 max-h-72 overflow-auto rounded-md border border-[#202A36] bg-[#0B0F14] p-2 text-[10px] leading-relaxed" aria-label={`Changes to ${path}`}>
      {diff.lines.map((line, index) => (
        <div
          key={index}
          data-diff={line.kind}
          className={line.kind === "added" ? "bg-[#22C55E]/10 text-[#B7F7CC]" : line.kind === "removed" ? "bg-[#EF4444]/10 text-[#FCA5A5]" : "text-[#7E8A98]"}
        >
          <span aria-hidden="true" className="mr-2 select-none">{line.kind === "added" ? "+" : line.kind === "removed" ? "−" : " "}</span>
          <span className="sr-only">{line.kind === "added" ? "Restored version adds: " : line.kind === "removed" ? "Restored version removes: " : ""}</span>
          {line.text}
        </div>
      ))}
    </pre>
  );
}

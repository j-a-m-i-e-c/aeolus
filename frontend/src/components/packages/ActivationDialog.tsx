// frontend/src/components/packages/ActivationDialog.tsx — the activation screen for an
// automation that carries a package: review it, bind its roles, confirm, then enable
// exactly the revision that was reviewed.
//
// The server owns every decision. This screen shows its trust notice verbatim, shows the
// readiness it reports, and sends the reviewed revision as If-Match. When the server
// refuses (the project changed, or a role is no longer usable), the screen reloads the
// review and asks for confirmation again rather than retrying.
import { useCallback, useEffect, useState } from "react";
import { authFetch } from "../../lib/auth-fetch";
import { API_URL } from "../../lib/env";
import {
  enableReviewed,
  fetchActivation,
  PackageRequestError,
  saveRoleBindings,
  shortDigest,
  type ActivationReview,
  type BindingProblem,
} from "../../lib/package-api";
import { Button, CodeBlock, CopyButton, Notice } from "../endpoints/ui";
import { BINDINGS_SELECT_HARDWARE, BindingPicker } from "./BindingPicker";
import { Fact, PackageDialog } from "./PackageDialog";

/** The wording rule: the digest is where the project came from, not a check of today's source. */
export const PROVENANCE_NOTE =
  "This is the digest of the package document the project was installed from. It records where the project came from. It does not show that the source is unchanged: edits made after installing are not checked against it.";

export const CONFIRMATION_LABEL =
  "I have reviewed this project and trust it to run with this installation's automation permissions.";

type Outcome = { tone: "warn" | "error" | "ok"; message: string; problems?: BindingProblem[] } | null;

const bindingValues = (review: ActivationReview) =>
  Object.fromEntries(review.bindings.map((binding) => [binding.role, binding.deviceId ?? ""]));

type SourceState =
  | { kind: "loading" }
  | { kind: "failed" }
  /** The server holds a different revision than the one under review. */
  | { kind: "mismatch"; revision: number | null }
  | { kind: "loaded"; revision: number; files: Array<{ path: string; content: string }> };

/**
 * The source of exactly the revision under review. It is fetched again whenever that
 * revision changes, and shown only when the server's revision matches it: source from
 * any other revision is never presented as what is being reviewed.
 */
function SourceReview({ automationId, revision, onReload }: { automationId: string; revision: number; onReload: () => void }) {
  const [source, setSource] = useState<SourceState>({ kind: "loading" });
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setSource({ kind: "loading" });
    authFetch(`${API_URL}/api/automations/${encodeURIComponent(automationId)}/project`, { cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        const project = await res.json() as { revision?: unknown; files: Array<{ path: string; content: string }> };
        if (!live) return;
        const loaded = typeof project.revision === "number" ? project.revision : null;
        setSource(loaded === revision ? { kind: "loaded", revision, files: project.files } : { kind: "mismatch", revision: loaded });
      })
      .catch(() => { if (live) setSource({ kind: "failed" }); });
    return () => { live = false; };
  }, [automationId, revision]);
  if (source.kind === "failed") return <Notice tone="error">The source could not be loaded. Open the automation in the editor to read it before enabling.</Notice>;
  if (source.kind === "loading" || (source.kind === "loaded" && source.revision !== revision)) return <p className="text-[11px] text-[#6B7785]">Loading source…</p>;
  if (source.kind === "mismatch") {
    return (
      <Notice tone="warn">
        <p>The project changed again{source.revision !== null ? ` (it is now revision ${source.revision})` : ""}, so this is not the source of revision {revision} and is not shown. Reload the review to read and confirm the current version.</p>
        <div className="mt-2"><Button onClick={onReload}>Reload the review</Button></div>
      </Notice>
    );
  }
  const file = source.files.find((candidate) => candidate.path === selectedPath) ?? source.files[0];
  return (
    <div className="space-y-2">
      <p className="text-[10px] text-[#6B7785]">Source of revision {source.revision}.</p>
      <div className="flex flex-wrap gap-1" role="group" aria-label="Source files">
        {source.files.map((candidate) => (
          <Button key={candidate.path} aria-pressed={candidate === file} tone={candidate === file ? "primary" : "quiet"} onClick={() => setSelectedPath(candidate.path)}>
            <span className="font-mono">{candidate.path}</span>
          </Button>
        ))}
      </div>
      {file && <CodeBlock code={file.content} copyLabel={`Copy ${file.path}`} />}
    </div>
  );
}
export function ActivationDialog({ automationId, onClose, onEnabled }: {
  automationId: string;
  onClose: () => void;
  onEnabled: () => void;
}) {
  const [review, setReview] = useState<ActivationReview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [showSource, setShowSource] = useState(false);

  /** Read the review again. Any confirmation given was for the old one. */
  const reload = useCallback(async (): Promise<ActivationReview | null> => {
    try {
      const next = await fetchActivation(automationId);
      setReview(next);
      setValues(bindingValues(next));
      setConfirmed(false);
      setLoadError(null);
      return next;
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "The activation review could not be loaded");
      return null;
    }
  }, [automationId]);

  useEffect(() => { void reload(); }, [reload]);

  const dirty = review ? review.bindings.some((binding) => (values[binding.role] ?? "") !== (binding.deviceId ?? "")) : false;
  const needsConfirmation = review?.trustNotice != null;
  const canEnable = !!review && !review.enabled && review.activation.ready && !dirty && !busy && (!needsConfirmation || confirmed);

  const saveBindings = async () => {
    if (!review) return;
    setBusy(true);
    setOutcome(null);
    const changed: Record<string, string | null> = {};
    for (const binding of review.bindings) {
      const value = values[binding.role] ?? "";
      if (value !== (binding.deviceId ?? "")) changed[binding.role] = value === "" ? null : value;
    }
    try {
      await saveRoleBindings(automationId, review.revision, changed);
      const next = await reload();
      setOutcome({ tone: "ok", message: next ? `Bindings saved. The project is now revision ${next.revision}.` : "Bindings saved." });
    } catch (error) {
      if (error instanceof PackageRequestError && error.reason === "revision-changed") {
        await reload();
        setOutcome({ tone: "warn", message: "This project changed while you were binding devices, so your changes were not saved. The review below is current; bind again." });
      } else if (error instanceof PackageRequestError && error.reason === "invalid-bindings") {
        setOutcome({ tone: "error", message: "The server refused these bindings.", problems: error.problems as BindingProblem[] });
      } else {
        setOutcome({ tone: "error", message: error instanceof Error ? error.message : "The bindings could not be saved" });
      }
    } finally {
      setBusy(false);
    }
  };

  const enable = async () => {
    if (!review || !canEnable) return;
    setBusy(true);
    setOutcome(null);
    try {
      await enableReviewed(automationId, review.revision);
      onEnabled();
    } catch (error) {
      if (error instanceof PackageRequestError && error.reason === "revision-changed") {
        const next = await reload();
        setOutcome({
          tone: "warn",
          message: `This project changed after you reviewed it${next ? ` (it is now revision ${next.revision})` : ""}, so it was not enabled. Review it again and confirm before enabling.`,
        });
      } else if (error instanceof PackageRequestError && error.reason === "bindings-incomplete") {
        await reload();
        setOutcome({ tone: "error", message: "It was not enabled: a required role is not bound to a usable device. Bind it below, then confirm again.", problems: error.problems as BindingProblem[] });
      } else {
        setOutcome({ tone: "error", message: error instanceof Error ? error.message : "The project could not be enabled" });
      }
    } finally {
      setBusy(false);
    }
  };

  const title = review?.trustNotice ? "Activate imported project" : "Enable packaged automation";
  return (
    <PackageDialog
      title={title}
      subtitle={review ? <span>{review.name} · <span className="font-mono">{review.package.id}</span> {review.package.version}</span> : undefined}
      busy={busy}
      onClose={onClose}
      footer={review && (
        <>
          <span className="mr-auto text-[10px] text-[#6B7785]">{review.enabled ? "Already enabled." : `Enables revision ${review.revision}, as reviewed here.`}</span>
          <Button onClick={onClose} disabled={busy}>Cancel</Button>
          {!review.enabled && <Button tone="primary" onClick={enable} disabled={!canEnable}>{busy ? "Working…" : "Enable project"}</Button>}
        </>
      )}
    >
      <div className="space-y-5 px-5 py-4">
        {loadError && <Notice tone="error">{loadError}</Notice>}
        {!review && !loadError && <p className="text-[11px] text-[#6B7785]">Loading the activation review…</p>}
        {review && (
          <>
            {review.trustNotice && (
              <section aria-label="Trust notice" className="space-y-2">
                <Notice tone="warn"><span data-trust-notice>{review.trustNotice}</span></Notice>
              </section>
            )}

            <section aria-label="Provenance" className="space-y-2">
              <dl className="space-y-1">
                <Fact label="Package">{review.package.name} <span className="font-mono text-[#9AA6B2]">{review.package.id}</span> {review.package.version}</Fact>
                {review.installedFrom ? (
                  <Fact label="Installed from">
                    <span className="inline-flex items-center gap-2">
                      <span className="font-mono" title={review.installedFrom.digest}>sha256 {shortDigest(review.installedFrom.digest)}</span>
                      <CopyButton text={review.installedFrom.digest} label="Copy original package digest" />
                    </span>
                  </Fact>
                ) : (
                  <Fact label="Origin">Authored on this installation</Fact>
                )}
              </dl>
              {review.installedFrom && <p className="text-[10px] leading-relaxed text-[#9AA6B2]">{PROVENANCE_NOTE}</p>}
            </section>

            <section aria-label="Device bindings" className="space-y-3">
              <h3 className="text-xs font-semibold text-[#E6EDF3]">Device bindings</h3>
              <p className="text-[10px] leading-relaxed text-[#9AA6B2]">{BINDINGS_SELECT_HARDWARE}</p>
              <BindingPicker
                roles={review.bindings.map((binding) => ({
                  name: binding.role, optional: binding.optional, deviceType: binding.deviceType, capabilities: binding.capabilities,
                  candidates: binding.candidates, candidateCount: binding.candidateCount,
                  status: binding.status, problem: binding.problem, boundDeviceId: binding.deviceId,
                }))}
                values={values}
                disabled={busy || review.enabled}
                onChange={(role, deviceId) => { setValues((current) => ({ ...current, [role]: deviceId })); setConfirmed(false); }}
              />
              {dirty && (
                <div className="flex items-center gap-2">
                  <Button tone="primary" onClick={saveBindings} disabled={busy}>Save bindings</Button>
                  <Button onClick={() => review && setValues(bindingValues(review))} disabled={busy}>Undo changes</Button>
                  <span className="text-[10px] text-[#6B7785]">Saving bindings changes the project, so it needs confirming again.</span>
                </div>
              )}
              {review.activation.ready
                ? <Notice tone="ok">Every required role is bound to a device that can fill it.</Notice>
                : (
                  <Notice tone="error">
                    <p>Not ready: the server will refuse to enable this project until every required role is bound to a usable device.</p>
                    <ul className="mt-1 list-disc pl-4">{review.activation.problems.map((problem) => <li key={problem.role}><span className="font-mono">{problem.role}</span>: {problem.message}</li>)}</ul>
                  </Notice>
                )}
            </section>

            <section aria-label="Source" className="space-y-2">
              <Button onClick={() => setShowSource((shown) => !shown)} aria-expanded={showSource}>{showSource ? "Hide source" : "Review source"}</Button>
              {showSource && <SourceReview automationId={automationId} revision={review.revision} onReload={() => { setOutcome(null); void reload(); }} />}
            </section>

            {outcome && (
              <Notice tone={outcome.tone}>
                <p>{outcome.message}</p>
                {outcome.problems && outcome.problems.length > 0 && (
                  <ul className="mt-1 list-disc pl-4">{outcome.problems.map((problem, index) => <li key={index}>{problem.role ? <span className="font-mono">{problem.role}: </span> : null}{problem.message}</li>)}</ul>
                )}
              </Notice>
            )}

            {needsConfirmation && !review.enabled && (
              <label className="flex items-start gap-2 text-[11px] leading-relaxed text-[#E6EDF3]">
                <input type="checkbox" className="mt-0.5" checked={confirmed} disabled={busy || dirty} onChange={(event) => setConfirmed(event.target.checked)} />
                <span>{CONFIRMATION_LABEL}</span>
              </label>
            )}
          </>
        )}
      </div>
    </PackageDialog>
  );
}

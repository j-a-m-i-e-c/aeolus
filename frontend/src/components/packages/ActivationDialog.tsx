// frontend/src/components/packages/ActivationDialog.tsx — the activation screen for an
// automation that carries a package: review it, bind its roles, confirm, then enable
// exactly the revision that was reviewed.
//
// The server owns every decision. This screen shows its trust notice verbatim, shows the
// readiness it reports, and sends the reviewed revision as If-Match. When the server
// refuses (the project changed, or a role is no longer usable), the screen reloads the
// review or keeps unsaved choices visible until the user requests a new review.
import { useCallback, useEffect, useRef, useState } from "react";
import { isAutomationToggleReceipt } from "../../lib/automation-contract";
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
  type RoleBindingView,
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

type Changes = Record<string, string | null>;

function validBinding(binding: RoleBindingView) {
  if (typeof binding?.role !== "string" || !binding.role || typeof binding.optional !== "boolean") return false;
  if (binding.status === "unbound") return binding.deviceId === null;
  return ["bound", "missing-device", "incompatible"].includes(binding.status)
    && typeof binding.deviceId === "string" && binding.deviceId.length > 0;
}

function matchesChanges(bindings: RoleBindingView[], changes: Changes) {
  if (!Array.isArray(bindings) || !bindings.every(validBinding)) return false;
  const devices = new Map(bindings.map(row => [row.role, row.deviceId]));
  return devices.size === bindings.length && Object.entries(changes).every(([role, device]) => devices.get(role) === device);
}

const LOAD_FAILED = "The activation review could not be loaded";

function checkReview(review: ActivationReview, id: string, minimum: number) {
  const text = (value: unknown) => typeof value === "string";
  const validOrigin = review?.installedFrom === null
    ? review.trustNotice === null
    : text(review?.installedFrom?.digest) && text(review.trustNotice) && review.trustNotice.trim().length > 0;
  if (!validOrigin || review.automationId !== id || !Number.isSafeInteger(review.revision) || review.revision < minimum
    || !text(review.name) || typeof review.enabled !== "boolean" || !text(review.package?.id)
    || !text(review.package.name) || !text(review.package.version)
    || !Array.isArray(review.activation?.problems) || typeof review.activation.ready !== "boolean"
    || review.activation.ready !== (review.activation.problems.length === 0)
    || !review.activation.problems.every(problem => text(problem?.role) && text(problem.message))
    || !Array.isArray(review.bindings) || !review.bindings.every(binding =>
      validBinding(binding) && (binding.deviceType === undefined || text(binding.deviceType))
      && Array.isArray(binding.capabilities) && binding.capabilities.every(text)
      && (binding.problem === undefined || text(binding.problem))
      && Array.isArray(binding.candidates) && binding.candidates.every(device => text(device?.id) && text(device.name))
      && Number.isSafeInteger(binding.candidateCount) && binding.candidateCount >= binding.candidates.length)
    || new Set(review.bindings.map(binding => binding.role)).size !== review.bindings.length
  ) throw new Error(LOAD_FAILED);

  // The server reports one problem per unusable required role. Never present
  // contradictory hardware and readiness summaries as a reviewable project.
  const missing = review.bindings.filter(binding => !binding.optional && binding.status !== "bound");
  const reported = new Set(review.activation.problems.map(problem => problem.role));
  if (missing.length !== review.activation.problems.length || missing.some(binding => !reported.has(binding.role))) {
    throw new Error(LOAD_FAILED);
  }
}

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
function SourceReview({ automationId, revision, onSettled }: {
  automationId: string; revision: number; onSettled: (mismatch?: number) => void;
}) {
  const [source, setSource] = useState<SourceState>({ kind: "loading" });
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    authFetch(`${API_URL}/api/automations/${encodeURIComponent(automationId)}/project`, { cache: "no-store", signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        const project = await res.json();
        if (signal.aborted) return;
        const loaded = project?.automationId === automationId && Number.isSafeInteger(project.revision) ? project.revision : null;
        if (loaded !== revision) {
          setSource({ kind: "mismatch", revision: loaded });
          onSettled(Math.max(revision, loaded ?? 0));
          return;
        }
        if (Array.isArray(project.files) && project.files.every((file: { path: string; content: string }) =>
          typeof file?.path === "string" && typeof file.content === "string")) {
          setSource({ kind: "loaded", revision, files: project.files });
        } else {
          setSource({ kind: "failed" });
        }
        onSettled();
      })
      .catch(() => {
        if (!signal.aborted) {
          setSource({ kind: "failed" });
          onSettled();
        }
      });
    return () => controller.abort();
  }, [automationId, revision, onSettled]);
  if (source.kind === "failed") return <Notice tone="error">The source could not be loaded. Open the automation in the editor to read it before enabling.</Notice>;
  if (source.kind === "loading" || (source.kind === "loaded" && source.revision !== revision)) return <p className="text-[11px] text-[#6B7785]">Loading source…</p>;
  if (source.kind === "mismatch") {
    return (
      <Notice tone="warn">
        <p>The project changed again{source.revision !== null ? ` (it is now revision ${source.revision})` : ""}, so this is not the source of revision {revision} and is not shown. Reload the review to read and confirm the current version.</p>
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

interface ActivationProps {
  automationId: string;
  onClose: () => void;
  onEnabled: () => void;
}

export function ActivationDialog(props: ActivationProps) {
  return <ActivationSession key={props.automationId} {...props} />;
}

function ActivationSession({ automationId, onClose, onEnabled }: ActivationProps) {
  const [review, setReview] = useState<ActivationReview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [source, setSource] = useState<"hidden" | "loading" | "shown">("hidden");

  const [loading, setLoading] = useState(true);
  // Non-null while the displayed revision is unsafe to write against.
  const [requiredRevision, setRequiredRevision] = useState<number | null>(1);
  const read = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const bindingReceipt = useRef<{ revision: number; changes: Changes } | null>(null);

  const invalidate = useCallback((minimum: number) => {
    setConfirmed(false);
    setRequiredRevision(previous => Math.max(previous ?? 0, minimum));
  }, []);

  const sourceSettled = useCallback((mismatch?: number) => {
    if (mismatch !== undefined) invalidate(mismatch);
    setSource("shown");
  }, [invalidate]);

  const reload = useCallback(async (minimum: number, loaded?: (next: ActivationReview) => Outcome) => {
    read.current?.abort();
    const controller = new AbortController();
    read.current = controller;
    const { signal } = controller;
    invalidate(minimum);
    setSource(previous => previous === "hidden" ? "hidden" : "loading");
    setLoading(true);
    setLoadError(null);
    try {
      const next = await fetchActivation(automationId, signal);
      if (signal.aborted) return;
      checkReview(next, automationId, minimum);
      // A newer edit is legitimate. The same revision must match our receipt.
      const receipt = bindingReceipt.current;
      if (receipt?.revision === next.revision && !matchesChanges(next.bindings, receipt.changes)) throw new Error(LOAD_FAILED);
      bindingReceipt.current = null;
      setReview(next);
      setValues(bindingValues(next));
      setRequiredRevision(null);
      setOutcome(loaded?.(next) ?? null);
    } catch (error) {
      if (!signal.aborted) setLoadError(error instanceof Error ? error.message : LOAD_FAILED);
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [automationId, invalidate]);

  useEffect(() => {
    void reload(1);
    return () => read.current?.abort();
  }, [reload]);

  const dirty = review ? review.bindings.some(binding => values[binding.role] !== (binding.deviceId ?? "")) : false;
  const needsConfirmation = review?.trustNotice != null;
  const showReadiness = requiredRevision === null && !dirty;
  const locked = requiredRevision !== null || busy || source === "loading" || review?.enabled === true;
  const canEnable = !!review && !locked && review.activation.ready && !dirty && (!needsConfirmation || confirmed);

  async function submit(action: "bind" | "enable") {
    // A response can arrive after another dialog takes over. Never follow it
    // with another request or invoke the new dialog's completion callback.
    const scope = read.current?.signal;
    if (!scope || scope.aborted || writing.current || !review || locked || (action === "bind" ? !dirty : !canEnable)) return;
    writing.current = true;
    setBusy(true);
    setOutcome(null);
    const revision = review.revision;
    try {
      if (action === "bind") {
        const changed = Object.fromEntries(review.bindings
          .filter(binding => values[binding.role] !== (binding.deviceId ?? ""))
          .map(binding => [binding.role, values[binding.role] || null]));
        const saved = await saveRoleBindings(automationId, revision, changed);
        if (scope.aborted) return;
        if (saved?.automationId !== automationId || saved.revision !== revision + 1 || !matchesChanges(saved.bindings, changed)) {
          throw new Error("Invalid binding receipt");
        }
        bindingReceipt.current = { revision: saved.revision, changes: changed };
        setReview(null);
        setOutcome({ tone: "ok", message: `Bindings saved at revision ${saved.revision}.` });
        void reload(saved.revision, next => next.revision === saved.revision
          ? { tone: "ok", message: `Bindings saved. The project is now revision ${next.revision}.` }
          : { tone: "warn", message: `Bindings saved at revision ${saved.revision}. The project has since changed to revision ${next.revision}. Review its current bindings.` });
      } else {
        const result = await enableReviewed(automationId, revision);
        if (scope.aborted) return;
        if (!isAutomationToggleReceipt(result, true)) throw new Error("Invalid enable receipt");
        setReview({ ...review, enabled: true });
        onEnabled();
      }
    } catch (error) {
      if (scope.aborted) return;
      if (!(error instanceof PackageRequestError) || error.status === 408 || error.status >= 500) {
        invalidate(revision);
        const operation = action === "bind" ? "the bindings were saved" : "the project was enabled";
        setOutcome({ tone: "error", message: `Could not confirm whether ${operation}. Check the current review before trying again.` });
      } else if (error.reason === "revision-changed") {
        const latest = error.revision ?? 0;
        const minimum = Math.max(revision + 1, Number.isSafeInteger(latest) ? latest : 0);
        if (action === "bind") {
          invalidate(minimum);
          setOutcome({ tone: "warn", message: "This project changed while you were binding devices, so your changes were not saved. Reload to review the current bindings." });
        } else {
          const notice = (next?: ActivationReview): Outcome => ({
            tone: "warn",
            message: `This project changed after you reviewed it${next ? ` (it is now revision ${next.revision})` : ""}, so it was not enabled. Review it again and confirm before enabling.`,
          });
          setOutcome(notice());
          void reload(minimum, notice);
        }
      } else if (error.reason === "bindings-incomplete" || error.reason === "invalid-bindings") {
        const refusal: Outcome = {
          tone: "error", message: action === "bind" ? "The server refused these bindings."
            : "It was not enabled: a required role is not bound to a usable device. Bind it below, then confirm again.",
          problems: error.problems.filter((problem): problem is BindingProblem =>
            typeof problem?.message === "string" && "role" in problem && typeof problem.role === "string"),
        };
        setOutcome(refusal);
        if (action === "enable") void reload(revision, () => refusal);
      } else {
        setOutcome({ tone: "error", message: error.message });
      }
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  const title = review?.trustNotice ? "Activate imported project" : "Enable packaged automation";
  return (
    <PackageDialog
      title={title}
      subtitle={review ? <span>{review.name} · <span className="font-mono">{review.package.id}</span> {review.package.version}</span> : undefined}
      busy={busy}
      onClose={onClose}
      footer={review && (
        <>
          <span className="mr-auto text-[10px] text-[#6B7785]">
            {requiredRevision !== null ? "A fresh review is required." : review.enabled ? "Already enabled." : `Enables revision ${review.revision}, as reviewed here.`}
          </span>
          <Button onClick={onClose} disabled={busy}>Cancel</Button>
          {!review.enabled && <Button tone="primary" onClick={() => { void submit("enable"); }} disabled={!canEnable}>{busy ? "Working…" : "Enable project"}</Button>}
        </>
      )}
    >
      <div className="space-y-5 px-5 py-4">
        {loadError && <Notice tone="error">{loadError}</Notice>}
        {requiredRevision !== null && !loading && (
          <Button disabled={busy} onClick={() => { void reload(requiredRevision); }}>
            {dirty ? "Discard changes and reload" : "Reload the review"}
          </Button>
        )}
        {outcome && (
          <Notice tone={outcome.tone}>
            <p>{outcome.message}</p>
            {outcome.problems && outcome.problems.length > 0 && (
              <ul className="mt-1 list-disc pl-4">{outcome.problems.map((problem, index) => <li key={index}>{problem.role ? <span className="font-mono">{problem.role}: </span> : null}{problem.message}</li>)}</ul>
            )}
          </Notice>
        )}
        {loading && <p className="text-[11px] text-[#6B7785]">Loading the activation review…</p>}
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
                  ...(showReadiness && { status: binding.status, problem: binding.problem }),
                  boundDeviceId: binding.deviceId,
                }))}
                values={values}
                disabled={locked}
                onChange={(role, deviceId) => { setOutcome(null); setValues((current) => ({ ...current, [role]: deviceId })); setConfirmed(false); }}
              />
              {dirty && (
                <div className="flex items-center gap-2">
                  <Button tone="primary" onClick={() => { void submit("bind"); }} disabled={locked}>Save bindings</Button>
                  <Button onClick={() => review && setValues(bindingValues(review))} disabled={locked}>Undo changes</Button>
                  <span className="text-[10px] text-[#6B7785]">Saving bindings changes the project, so it needs confirming again.</span>
                </div>
              )}
              {showReadiness && (review.activation.ready
                ? <Notice tone="ok">Every required role is bound to a device that can fill it.</Notice>
                : (
                  <Notice tone="error">
                    <p>Not ready: the server will refuse to enable this project until every required role is bound to a usable device.</p>
                    <ul className="mt-1 list-disc pl-4">{review.activation.problems.map((problem) => <li key={problem.role}><span className="font-mono">{problem.role}</span>: {problem.message}</li>)}</ul>
                  </Notice>
                ))}
            </section>

            {!loading && !loadError && <section aria-label="Source" className="space-y-2">
              <Button disabled={busy} onClick={() => setSource(source === "hidden" ? "loading" : "hidden")} aria-expanded={source !== "hidden"}>
                {source === "hidden" ? "Review source" : "Hide source"}
              </Button>
              {source !== "hidden" && <SourceReview key={review.revision} automationId={automationId} revision={review.revision} onSettled={sourceSettled} />}
            </section>}

            {needsConfirmation && !review.enabled && (
              <label className="flex items-start gap-2 text-[11px] leading-relaxed text-[#E6EDF3]">
                <input type="checkbox" className="mt-0.5" checked={confirmed} disabled={locked || dirty} onChange={(event) => setConfirmed(event.target.checked)} />
                <span>{CONFIRMATION_LABEL}</span>
              </label>
            )}
          </>
        )}
      </div>
    </PackageDialog>
  );
}

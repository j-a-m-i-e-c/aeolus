import { create } from "zustand";
import { librarySubmission, newSubmissionId, type Claim } from "../lib/library-submission";
import { useAuthStore } from "./auth-store";
import {
  installLibraryEntry, PackageRequestError,
  type InstallResult, type LibraryEntryDetail, type PackageTrigger,
} from "../lib/package-api";

type InstallRequest = { name: string; trigger: PackageTrigger; bindings?: Record<string, string> };
type Installation =
  | { status: "unknown"; submission: string; request?: InstallRequest; confirmedElsewhere?: boolean }
  | { status: "prepared"; submission?: string; request?: undefined }
  | { status: "unavailable"; request?: undefined }
  | { status: "pending"; request: InstallRequest }
  | { status: "installed"; submission: string; request: InstallRequest; result: InstallResult }
  | { status: "refused"; submission?: string; request: InstallRequest; error: PackageRequestError };

// Each install creates a distinct disabled automation. Only hand off an ID
// returned for this exact document and set of requested device bindings.
function confirmed(detail: LibraryEntryDetail, request: InstallRequest, result: InstallResult) {
  const { entry, roles } = detail;
  const origin = result?.installedFrom;
  if (origin?.libraryId !== entry.id || origin.packageId !== entry.packageId ||
      origin.version !== entry.version || origin.digest !== entry.digest ||
      typeof result.automationId !== "string" || !result.automationId.trim() ||
      result.enabled !== false || result.revision !== 1 ||
      !Array.isArray(result.notices) || !result.notices.every(notice => typeof notice === "string") ||
      !Array.isArray(result.bindings) || result.bindings.length !== roles.length ||
      !Array.isArray(result.activation?.problems)) return false;

  const bindings = new Map(result.bindings.map(binding => [binding?.role, binding]));
  const chosen = new Map(Object.entries(request.bindings ?? {}));
  const missing = new Set<string>();
  for (const role of roles) {
    const binding = bindings.get(role.name);
    const expected = chosen.get(role.name) ?? null;
    if (binding?.deviceId !== expected || binding.optional !== !!role.optional ||
        (expected === null ? binding.status !== "unbound"
          : !["bound", "missing-device", "incompatible"].includes(binding.status))) return false;
    if (!role.optional && binding.status !== "bound") missing.add(role.name);
  }
  const { ready, problems } = result.activation;
  if (ready !== (missing.size === 0) || problems.length !== missing.size ||
      !problems.every(problem => typeof problem?.message === "string")) return false;
  const reported = new Set(problems.map(problem => problem.role));
  return [...missing].every(role => reported.has(role));
}

interface InstallState {
  attempts: ReadonlyMap<string, Installation>;
  install: (detail: LibraryEntryDetail, request: InstallRequest) => Promise<void>;
  recover: (id: string) => Promise<void>;
  reset: (id: string) => void;
}

// A fresh form can supersede an already confirmed ID. A form that was
// open before that success sees the changed ID and asks for a decision.
export const useLibraryInstallStore = create<InstallState>((set, get) => ({
  attempts: new Map(),

  async recover(id) {
    const { user, session } = useAuthStore.getState();
    if (!user || get().attempts.has(id)) return;
    const submission = await librarySubmission(user.id, id).catch(() => null);
    if (session !== useAuthStore.getState().session || get().attempts.has(id)) return;
    const outcome: Installation = submission === null ? { status: "unavailable" }
      : !submission || submission.confirmed ? { status: "prepared", submission: submission?.id }
      : { status: "unknown", submission: submission.id };
    set({ attempts: new Map(get().attempts).set(id, outcome) });
  },

  reset(id) {
    const attempts = new Map(get().attempts);
    const current = attempts.get(id);
    if (!current || current.status === "pending") return;
    // Only an explicit new copy may replace the exact claim the user saw.
    if (current.status === "unknown" || current.status === "installed") {
      attempts.set(id, { status: "prepared", submission: current.submission });
    } else attempts.delete(id);
    set({ attempts });
  },

  async install(detail, request) {
    const id = detail.entry.id;
    const { user } = useAuthStore.getState();
    const previous = get().attempts.get(id);
    if (!user || (previous?.status !== "refused" && previous?.status !== "prepared")) return;
    const pending: Installation = { status: "pending", request };
    set({ attempts: new Map(get().attempts).set(id, pending) });

    function finish(outcome: Installation) {
      const { attempts } = get();
      if (attempts.get(id) === pending) set({ attempts: new Map(attempts).set(id, outcome) });
    }

    let submission: string;
    let prior: Claim | undefined;
    try {
      submission = newSubmissionId();
      prior = await librarySubmission(user.id, id, {
        expected: previous.submission,
        next: { id: submission, confirmed: false },
      });
      if (prior?.id !== previous.submission) {
        finish(prior ? { status: "unknown", submission: prior.id, confirmedElsewhere: prior.confirmed } : { status: "unavailable" });
        return;
      }
    } catch {
      finish({ status: "unavailable" });
      return;
    }

    // A stale tab can never release a newer claim. A failed cleanup leaves
    // a recoverable warning, never a second POST.
    const release = () => librarySubmission(user.id, id, { expected: submission, next: prior }).catch(() => undefined);
    if (get().attempts.get(id) !== pending) {
      await release();
      return;
    }
    try {
      const result = await installLibraryEntry(id, { ...request, submission: { id: submission, digest: detail.entry.digest } });
      if (confirmed(detail, request, result)) {
        if (get().attempts.get(id) === pending) {
          await librarySubmission(user.id, id, {
            expected: submission, next: { id: submission, confirmed: true },
          }).catch(() => undefined);
        }
        finish({ status: "installed", submission, request, result });
        return;
      }
    } catch (error) {
      if (error instanceof PackageRequestError && error.status >= 400 && error.status < 500 && error.status !== 408) {
        await release();
        finish({ status: "refused", submission: previous.submission, request, error });
        return;
      }
    }
    finish({ status: "unknown", request, submission });
  },
}));

// Auth rotates the session on logout or changed grants, not token renewal.
// A late response must never publish an activation link to a new login.
useAuthStore.subscribe((next, previous) => {
  if (next.session !== previous.session) useLibraryInstallStore.setState({ attempts: new Map() });
});

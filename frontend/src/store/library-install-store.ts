import { create } from "zustand";
import { useAuthStore } from "./auth-store";
import {
  installLibraryEntry, PackageRequestError,
  type InstallResult, type LibraryEntryDetail, type PackageTrigger,
} from "../lib/package-api";

type InstallRequest = { name: string; trigger: PackageTrigger; bindings?: Record<string, string> };
type Installation = { request: InstallRequest } & (
  | { status: "pending" }
  | { status: "installed"; result: InstallResult }
  | { status: "refused"; error: PackageRequestError }
  | { status: "unknown" }
);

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
  reset: (id: string) => void;
}

// Entry details and the whole Library route unmount during navigation. Keep
// the current attempt per entry in memory for this browser session only.
export const useLibraryInstallStore = create<InstallState>((set, get) => ({
  attempts: new Map(),

  reset(id) {
    const attempts = new Map(get().attempts);
    if (attempts.get(id)?.status !== "pending" && attempts.delete(id)) set({ attempts });
  },

  async install(detail, request) {
    const id = detail.entry.id;
    const previous = get().attempts.get(id);
    if (previous && previous.status !== "refused") return;
    const pending: Installation = { status: "pending", request };
    set({ attempts: new Map(get().attempts).set(id, pending) });

    function finish(outcome: Installation) {
      const { attempts } = get();
      if (attempts.get(id) === pending) set({ attempts: new Map(attempts).set(id, outcome) });
    }

    try {
      const result = await installLibraryEntry(id, request);
      if (confirmed(detail, request, result)) {
        finish({ status: "installed", request, result });
        return;
      }
    } catch (error) {
      if (error instanceof PackageRequestError && error.status >= 400 && error.status < 500 && error.status !== 408) {
        finish({ status: "refused", request, error });
        return;
      }
    }
    finish({ status: "unknown", request });
  },
}));

// Auth rotates the session on logout or changed grants, not token renewal.
// A late response must never publish an activation link to a new login.
useAuthStore.subscribe((next, previous) => {
  if (next.session !== previous.session) useLibraryInstallStore.setState({ attempts: new Map() });
});

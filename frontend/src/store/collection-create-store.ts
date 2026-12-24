import { create } from "zustand";
import { authFetch } from "../lib/auth-fetch";
import { API_URL } from "../lib/env";
import { useAuthStore } from "./auth-store";
import { useDataStoreStore } from "./data-store-store";

type Draft = { name: string; description: string; retentionDays: string };
type Attempt = { name: string } & (
  | { status: "pending"; controller: AbortController }
  | { status: "refused"; message: string }
  | { status: "confirmed" | "unknown" }
);

export function createBlocked(attempt: Attempt | null, name: string) {
  return !name || attempt?.status === "pending" || attempt?.status === "unknown"
    || (attempt?.status === "confirmed" && attempt.name === name);
}

interface Creator {
  draft: Draft | null;
  attempt: Attempt | null;
  open: () => void;
  close: () => void;
  edit: (field: keyof Draft, value: string) => void;
  dismiss: () => void;
  submit: () => Promise<void>;
}

async function send(draft: Draft, signal: AbortSignal): Promise<Attempt> {
  const name = draft.name.trim();
  try {
    const response = await authFetch(`${API_URL}/api/data-store/collections`, {
      method: "POST", signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name, description: draft.description.trim() || undefined,
        retentionDays: draft.retentionDays ? Number(draft.retentionDays) : undefined,
      }),
    });
    const body = await response.json().catch(() => null);
    if (response.status >= 400 && response.status < 500 && response.status !== 408) {
      const message = typeof body?.error === "string" && body.error.trim() ? body.error : "Collection creation refused.";
      return { status: "refused", name, message };
    }
    if (response.status === 201 && body?.success === true) return { status: "confirmed", name };
  } catch {
    // A lost response does not establish whether the collection was created.
  }
  return { status: "unknown", name };
}

// Opening a collection unmounts the list. Retain one form and its latest
// request in memory until explicitly closed or the signed-in session changes.
export const useCollectionCreateStore = create<Creator>((set, get) => ({
  draft: null,
  attempt: null,
  open() {
    if (!get().draft) set({ draft: { name: "", description: "", retentionDays: "" } });
  },
  close() {
    set({ draft: null });
  },
  edit(field, value) {
    const { draft } = get();
    if (draft) set({ draft: { ...draft, [field]: value } });
  },
  dismiss() {
    const { attempt } = get();
    if (attempt?.status === "pending") return;
    if (attempt?.status !== "refused" && useDataStoreStore.getState().collectionsRead !== "ready") return;
    set({ attempt: null });
  },
  async submit() {
    const { draft, attempt } = get();
    if (!draft) return;
    const name = draft.name.trim();
    if (createBlocked(attempt, name)) return;
    if (useDataStoreStore.getState().collections.some(row => row.name === name)) return;
    const pending: Attempt = { name, status: "pending", controller: new AbortController() };
    set({ attempt: pending });
    const result = await send(draft, pending.controller.signal);
    if (get().attempt !== pending) return;
    // Only consume the submitted draft. Even a close and reopen with the
    // same name is a separate edit.
    set({ attempt: result, ...(result.status === "confirmed" && get().draft === draft && { draft: null }) });
    if (result.status !== "refused") void useDataStoreStore.getState().fetchCollections();
  },
}));

useAuthStore.subscribe((next, previous) => {
  if (next.session === previous.session) return;
  const { attempt } = useCollectionCreateStore.getState();
  if (attempt?.status === "pending") attempt.controller.abort();
  useCollectionCreateStore.setState({ draft: null, attempt: null });
});

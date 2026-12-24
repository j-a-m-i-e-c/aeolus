import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  readAutomationDraft, putAutomationDraft, putDraftIfNewer, deleteAutomationDraft,
  type DraftSnapshot,
} from "../lib/automation-drafts";
import { useAuthStore } from "../store/auth-store";

// A pending save may outlive its tab. A new editor using the same draft key
// takes ownership even if it closes again before the old response arrives.
const pendingDraftWork = new Map<string, symbol>();

export function reserveDraftKey(key: string) {
  const operation = Symbol();
  pendingDraftWork.set(key, operation);
  const current = () => pendingDraftWork.get(key) === operation;
  return {
    current,
    release: () => { if (current()) pendingDraftWork.delete(key); },
  };
}

/**
 * A draft is ALWAYS opt-in on recovery: an old local copy must never silently
 * overwrite a newer server project. The caller must enable this hook only after
 * initial server source (if any) has loaded.
 */
export function useAutomationDraft<T>({ key, enabled, payload, restore, confirmAccess }: {
  key: string;
  enabled: boolean;
  payload: T;
  restore: (payload: T) => void;
  confirmAccess: (payload: T) => Promise<boolean>;
}) {
  const serialized = JSON.stringify(payload);
  const observed = useRef<DraftSnapshot<T> | null>(null);
  const baseline = useRef<string | null>(null);
  // When a new automation acquires its server id, the same editor may
  // still contain changes typed after the submitted snapshot.
  const transfer = useRef<{ key: string; baseline: string } | null>(null);
  const pending = useRef<{ timer: ReturnType<typeof setTimeout>; draft: DraftSnapshot<T> } | null>(null);
  const [accessError, setAccessError] = useState(false);
  const restoring = useRef(false);
  // Saving an unrelated project must not consume a draft awaiting a decision.
  // Save callbacks can outlive a render, so consult the live state of this key.
  const slot = useRef<"reading" | "protected" | "available">("reading");
  const [ready, setReady] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [recovery, setRecovery] = useState<DraftSnapshot<T> | null>(null);
  const [serverBaseline, setServerBaseline] = useState<string | null>(null);
  const [storageError, setStorageError] = useState(false);
  const generation = useRef(0);
  const latestPayload = useRef(serialized);
  const latestPayloadObject = useRef(payload);
  latestPayload.current = serialized;
  latestPayloadObject.current = payload;

  useLayoutEffect(() => {
    if (!enabled || !key) return;
    pendingDraftWork.delete(key);
    // This editor is keyed by the dashboard session. Finish a pending local
    // write synchronously at the boundary, before React disposes its timer.
    return useAuthStore.subscribe((next, previous) => {
      const user = previous.user;
      if (!previous.isAuthenticated || !user || !key.startsWith(user.id + ":")) return;
      const sameUser = next.isAuthenticated && next.user?.id === user.id;
      const changed = next.user?.role !== user.role || next.user?.groupId !== user.groupId;
      if (sameUser && !changed) return;
      generation.current++;
      const work = pending.current;
      if (work) clearTimeout(work.timer);
      pending.current = null;
      if (!sameUser || !changed || previous.demoSession || next.demoSession || next.accountChanged) return;
      if (work?.draft.key === key) {
        void putDraftIfNewer(work.draft).catch(() => setStorageError(true));
      } else if (slot.current === "reading" && baseline.current !== null && baseline.current !== latestPayload.current) {
        // The user can type before IndexedDB opens. Never replace an unseen draft.
        const draft = { key, baseline: baseline.current, payload: latestPayloadObject.current, savedAt: Date.now() };
        void putDraftIfNewer(draft, true).catch(() => setStorageError(true));
      }
    });
  }, [enabled, key]);

  useEffect(() => {
    generation.current += 1;
    const current = generation.current;
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = null;
    slot.current = "reading";
    baseline.current = null;
    setServerBaseline(null);
    setReady(false);
    setAccessError(false);
    restoring.current = false;
    setRecovery(null);
    setSavedAt(null);
    if (observed.current?.key !== key || !enabled) observed.current = null;
    if (!enabled || !key) return;
    const moved = transfer.current;
    transfer.current = null;
    if (moved?.key === key) {
      slot.current = "available";
      baseline.current = moved.baseline;
      setServerBaseline(moved.baseline);
      setReady(true);
      return;
    }
    const initial = serialized;
    baseline.current = initial;
    setServerBaseline(initial);
    void readAutomationDraft<T>(key).then(async (stored) => {
      if (generation.current !== current) return;
      observed.current = stored ?? null;
      // Only actual unsaved work is recoverable. Never auto-apply it.
      if (stored && JSON.stringify(stored.payload) !== initial) {
        slot.current = "protected";
        const allowed = stored.key === key && await confirmAccess(stored.payload);
        if (generation.current !== current) return;
        if (!allowed) {
          setAccessError(true);
          return;
        }
        setRecovery(stored);
        setSavedAt(stored.savedAt);
      } else {
        slot.current = "available";
      }
      setReady(true);
    }).catch(() => {
      if (generation.current !== current) return;
      slot.current = "protected";
      setStorageError(true);
    });
    return () => { generation.current++; };
    // `serialized` deliberately excluded: the baseline is established once
    // per loaded server version, not on each edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled, confirmAccess]);

  useEffect(() => {
    if (!enabled || !key || !ready || baseline.current === null || serialized === baseline.current) return;
    // While the recovery prompt is visible, don't destroy the recoverable
    // snapshot with a new automatic save before the author has chosen.
    if (recovery || slot.current !== "available") return;
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = null;
    const at = Date.now();
    const draft: DraftSnapshot<T> = { key, baseline: baseline.current, payload, savedAt: at };
    const current = generation.current;
    const timer = setTimeout(() => {
      pending.current = null;
      observed.current = draft;
      void putAutomationDraft(draft).then(() => {
        if (generation.current === current) setSavedAt(at);
      }).catch(() => setStorageError(true));
    }, 500);
    pending.current = { timer, draft };
    return () => {
      clearTimeout(timer);
      if (pending.current?.timer === timer) pending.current = null;
    };
  // `serialized` tracks actual changes; including the freshly-created `payload`
  // object would reschedule the same write on every status render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key, ready, serialized, recovery]);

  const recover = useCallback(() => {
    if (!recovery || recovery.key !== key || restoring.current) return;
    const current = generation.current;
    const before = latestPayload.current;
    restoring.current = true;
    void confirmAccess(recovery.payload).then(allowed => {
      if (generation.current !== current) return;
      restoring.current = false;
      if (!allowed) {
        setReady(false);
        setAccessError(true);
        setRecovery(null);
        setSavedAt(null);
        return;
      }
      if (before !== latestPayload.current) return;
      slot.current = "available";
      restore(recovery.payload);
      setRecovery(null);
    });
  }, [key, recovery, restore, confirmAccess]);
  const discardRecovery = useCallback(() => {
    generation.current++;
    restoring.current = false;
    slot.current = "available";
    setSavedAt(null);
    setRecovery(null);
    void deleteAutomationDraft(key, observed.current).catch(() => setStorageError(true));
  }, [key]);
  const markSaved = useCallback((savedPayload: T, savedKey = key): T | null => {
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = null;
    const available = slot.current === "available";
    if (available) generation.current++;
    restoring.current = false;
    // If the user kept typing while the network request was in flight, retain
    // the newer local changes rather than clearing their recovery draft.
    const submitted = JSON.stringify(savedPayload);
    baseline.current = submitted;
    setServerBaseline(submitted);
    if (submitted === latestPayload.current) {
      if (!available) return null;
      setRecovery(null);
      setSavedAt(null);
      void deleteAutomationDraft(key, observed.current).catch(() => setStorageError(true));
      return null;
    }
    // A server acknowledgement only confirms the submitted snapshot. Preserve
    // changes typed while the request was in flight immediately, not after
    // another debounce (the editor could close or change identity now).
    const newer = latestPayloadObject.current;
    if (!available && savedKey === key) return newer;
    const migration = available && savedKey !== key ? reserveDraftKey(key) : null;
    if (savedKey !== key) transfer.current = { key: savedKey, baseline: submitted };
    const savedAt = Date.now();
    const previous = observed.current;
    observed.current = { key: savedKey, baseline: submitted, payload: newer, savedAt };
    void putAutomationDraft(observed.current)
      .then(() => {
        if (migration?.current()) return deleteAutomationDraft(key, previous);
      })
      .catch(() => setStorageError(true))
      .finally(() => migration?.release());
    return newer;
  }, [key]);

  return { recovery: recovery?.key === key ? recovery : null, accessError, recover, discardRecovery, markSaved, savedAt, storageError, serverBaseline };
}

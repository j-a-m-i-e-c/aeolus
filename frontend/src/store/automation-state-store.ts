// frontend/src/store/automation-state-store.ts — Zustand store for per-rule automation state

import { create } from "zustand";
import { shallow } from "zustand/vanilla/shallow";
import { checkExecutionHistory } from "../lib/history-warning";
import { authFetch } from "../lib/auth-fetch";
import { API_URL } from "../lib/env";

// Only the latest snapshot per rule may commit. Remember the last operation
// on each key, even when it made no visible change to the current cache.
const DELETED = Symbol("deleted");
const pending = new Map<string, Map<string, unknown>>();

export function clearAutomationState(): void {
  pending.clear();
  useAutomationStateStore.setState({ stateByRule: {}, snapshotVersion: {} });
}

export async function refreshRuleState(ruleId: string): Promise<void> {
  const updates = new Map<string, unknown>();
  pending.set(ruleId, updates);
  try {
    const response = await authFetch(`${API_URL}/api/automations/${ruleId}/state`);
    if (!response.ok) return;
    const snapshot: Record<string, unknown> = await response.json();
    if (pending.get(ruleId) !== updates) return;
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return;
    const merged = { ...snapshot, ...Object.fromEntries(updates) };
    for (const [key, value] of updates) {
      if (value === DELETED) delete merged[key];
    }
    useAutomationStateStore.getState().initRuleState(ruleId, merged);
  } catch {
    // Keep the last known values until a live update or reconnect.
  } finally {
    if (pending.get(ruleId) === updates) pending.delete(ruleId);
  }
}

interface AutomationStateState {
  /** Per-rule state stored as plain objects for Zustand compatibility */
  stateByRule: Record<string, Record<string, unknown>>;
  /** The frame can hold optimistic keys absent from the host's cache. */
  snapshotVersion: Record<string, number>;
  /** Merge a single key-value into a rule's state */
  setRuleState: (ruleId: string, key: string, value: unknown) => void;
  /** Remove one key. An empty rule remains live until explicitly cleared. */
  deleteRuleState: (ruleId: string, key: string) => void;
  /** Set the full state snapshot for a rule (from API response) */
  initRuleState: (ruleId: string, state: Record<string, unknown>) => void;
  /** Remove all state for a rule */
  clearRuleState: (ruleId: string) => void;
}

function nextVersion(versions: Record<string, number>, id: string) {
  return { ...versions, [id]: Object.hasOwn(versions, id) ? versions[id] + 1 : 1 };
}

export const useAutomationStateStore = create<AutomationStateState>((set) => ({
  stateByRule: {},
  snapshotVersion: {},
  setRuleState: (ruleId, key, value) => {
    pending.get(ruleId)?.set(key, value);
    set((prev) => {
      const current = Object.hasOwn(prev.stateByRule, ruleId) ? prev.stateByRule[ruleId] : undefined;
      if (current && Object.hasOwn(current, key) && Object.is(current[key], value)) return prev;
      return { stateByRule: { ...prev.stateByRule, [ruleId]: { ...current, [key]: value } } };
    });
  },
  deleteRuleState: (ruleId, key) => {
    pending.get(ruleId)?.set(key, DELETED);
    set((prev) => {
      const current = prev.stateByRule[ruleId];
      if (!Object.hasOwn(prev.stateByRule, ruleId) || !Object.hasOwn(current, key)) {
        // The frame may have saved this key while its socket was disconnected.
        return { snapshotVersion: nextVersion(prev.snapshotVersion, ruleId) };
      }
      const { [key]: _removed, ...rest } = current;
      return { stateByRule: { ...prev.stateByRule, [ruleId]: rest } };
    });
  },
  initRuleState: (ruleId, state) =>
    set((prev) => ({
      stateByRule: shallow(prev.stateByRule[ruleId], state)
        ? prev.stateByRule : { ...prev.stateByRule, [ruleId]: state },
      snapshotVersion: nextVersion(prev.snapshotVersion, ruleId),
    })),
  clearRuleState: (ruleId) => {
    pending.delete(ruleId);
    set((prev) => {
      const { [ruleId]: _removed, ...rest } = prev.stateByRule;
      const { [ruleId]: _version, ...snapshotVersion } = prev.snapshotVersion;
      return { stateByRule: rest, snapshotVersion };
    });
  },
}));

/** Send a state update to the backend (used as aeolus.save in custom components) */
export function sendStateUpdate(ruleId: string, key: string, value: unknown): void {
  authFetch(`${API_URL}/api/automations/${ruleId}/state`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key, value }),
  }).catch(() => {
    // Silently degrade — WebSocket will sync state
  });
}

/**
 * Persist a state value AND immediately fire the Logic tab with
 * topic "ui/{ruleId}/state-set" and state { key, value }.
 */
export function sendStateUpdateAndFire(ruleId: string, key: string, value: unknown): void {
  // The backend persists and emits this constrained state-set atomically. This
  // avoids granting ordinary interact users the old arbitrary context override.
  authFetch(`${API_URL}/api/automations/${ruleId}/fire`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ stateSet: { key, value } }),
  }).then(checkExecutionHistory).catch(() => {
    // Silently degrade — WebSocket state sync remains authoritative.
  });
}

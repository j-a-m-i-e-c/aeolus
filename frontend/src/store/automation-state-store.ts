// frontend/src/store/automation-state-store.ts — Zustand store for per-rule automation state

import { create } from "zustand";
import { checkExecutionHistory } from "../lib/history-warning";
import { authFetch } from "../lib/auth-fetch";
import { API_URL } from "../lib/env";

// Only the latest snapshot per rule may commit. Track keys received over
// the socket during its request, including writes equal to the cached value.
const pending = new Map<string, Map<string, unknown>>();

export function clearAutomationState(): void {
  pending.clear();
  useAutomationStateStore.setState({ stateByRule: {} });
}

export async function refreshRuleState(ruleId: string): Promise<void> {
  const updates = new Map<string, unknown>();
  pending.set(ruleId, updates);
  try {
    const response = await authFetch(`${API_URL}/api/automations/${ruleId}/state`);
    if (!response.ok) return;
    const snapshot: Record<string, unknown> = await response.json();
    if (pending.get(ruleId) !== updates) return;
    useAutomationStateStore.getState().initRuleState(ruleId, { ...snapshot, ...Object.fromEntries(updates) });
  } catch {
    // Keep the last known values until a live update or reconnect.
  } finally {
    if (pending.get(ruleId) === updates) pending.delete(ruleId);
  }
}

interface AutomationStateState {
  /** Per-rule state stored as plain objects for Zustand compatibility */
  stateByRule: Record<string, Record<string, unknown>>;
  /** Merge a single key-value into a rule's state */
  setRuleState: (ruleId: string, key: string, value: unknown) => void;
  /** Set the full state snapshot for a rule (from API response) */
  initRuleState: (ruleId: string, state: Record<string, unknown>) => void;
  /** Remove all state for a rule */
  clearRuleState: (ruleId: string) => void;
}

export const useAutomationStateStore = create<AutomationStateState>((set) => ({
  stateByRule: {},
  setRuleState: (ruleId, key, value) => {
    pending.get(ruleId)?.set(key, value);
    set((prev) => ({
      stateByRule: {
        ...prev.stateByRule,
        [ruleId]: { ...(prev.stateByRule[ruleId] || {}), [key]: value },
      },
    }));
  },
  initRuleState: (ruleId, state) =>
    set((prev) => ({
      stateByRule: { ...prev.stateByRule, [ruleId]: state },
    })),
  clearRuleState: (ruleId) => {
    pending.delete(ruleId);
    set((prev) => {
      const { [ruleId]: _removed, ...rest } = prev.stateByRule;
      return { stateByRule: rest };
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

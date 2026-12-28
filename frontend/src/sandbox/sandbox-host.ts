// frontend/src/sandbox/sandbox-host.ts — Host-side singleton broker + privileged deps
//
// A single SdkBroker manages every sandbox frame in the dashboard (design decision
// 4). Its BrokerDeps are bound here to the trusted primitives: authFetch (carrying
// the auth token), the device-action and MQTT-publish endpoints, and the automation
// state store. The frame never sees any of these — it only sends RPC requests that
// the broker executes on its behalf, always scoped to the frame's granted entity.

import { checkCommandHistory, checkExecutionHistory } from "../lib/history-warning";
import { devicePath } from "../lib/device-path";
import { authFetch } from "../lib/auth-fetch";
import { API_URL } from "../lib/env";
import {
  useAutomationStateStore,
  sendStateUpdate,
  sendStateUpdateAndFire,
} from "../store/automation-state-store";
import { useCommandActivityStore } from "../store/command-activity-store";
import { SdkBroker, type BrokerDeps, type CommandResult, type FireOutcome } from "./sdk-broker";
import type { EntityType } from "./rpc-types";

// ─── Privileged effect implementations ──────────────────────────────────────

/** The action route can also return a middleware error before dispatch. */
function isCommandResult(value: unknown): value is CommandResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { success, data, error, commandId, correlationId, failureKind, lifecycleState, commandHistoryRecorded } =
    value as Record<string, unknown>;
  if (typeof success !== "boolean") return false;
  if (data !== undefined && (!data || typeof data !== "object" || Array.isArray(data))) return false;
  if (commandHistoryRecorded !== undefined && commandHistoryRecorded !== false) return false;
  if ([error, commandId, correlationId, failureKind].some(field => field !== undefined && typeof field !== "string")) return false;
  if (success && (error !== undefined || failureKind !== undefined)) return false;
  if (lifecycleState === undefined) return true;
  return success
    ? lifecycleState === "DISPATCHED" || lifecycleState === "ACKNOWLEDGED" || lifecycleState === "OBSERVED"
    : lifecycleState === "FAILED" || lifecycleState === "TIMED_OUT" || lifecycleState === "STATE_MISMATCH";
}

/** Device action — returns the structured Command_Result from the backend (Req 3.4). */
async function control(
  _entityId: string,
  deviceId: string,
  actionType: string,
  params?: Record<string, unknown>,
): Promise<CommandResult> {
  try {
    const response = await authFetch(`${API_URL}${devicePath(deviceId)}/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: actionType, params }),
    });
    const body: unknown = await response.json().catch(() => null);
    checkCommandHistory(body);
    // A timeout or rejection can carry a complete receipt even on a 4xx/5xx.
    if (isCommandResult(body) && (response.ok || !body.success)) return body;

    // A refusal may explain why the request failed. Without a receipt, never
    // attribute a command ID or a lifecycle transition to the device.
    const reason = !response.ok && body && typeof body === "object" && "error" in body ? body.error : null;
    const error = typeof reason === "string" && reason.trim() ? reason : `Invalid control response (HTTP ${response.status})`;
    return { success: false, error };
  } catch (error) {
    // Network/fetch failure — resolve with success:false rather than rejecting (Req 3.4)
    const message = error instanceof Error ? error.message : "Control request failed";
    return { success: false, error: message };
  }
}

/** MQTT publish — identical to AutomationPane's `publish` callback. */
function publish(topic: string, payload: string): void {
  authFetch(`${API_URL}/api/mqtt/publish`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ topic, payload }),
  }).catch(() => {
    // Fire-and-forget — WebSocket sync covers transient failures.
  });
}

/** Persist a state key/value, scoped to the entity. */
function save(entityType: EntityType, entityId: string, key: string, value: unknown): void {
  if (entityType === "automation") {
    sendStateUpdate(entityId, key, value);
    return;
  }
  // Panel path (custom-panels): parallel endpoint, ready for when the store lands.
  authFetch(`${API_URL}/api/panels/${entityId}/state`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key, value }),
  }).catch(() => {});
}

/** Persist state AND fire the logic tab, scoped to the entity. */
function saveAndFire(entityType: EntityType, entityId: string, key: string, value: unknown): void {
  if (entityType === "automation") {
    sendStateUpdateAndFire(entityId, key, value);
    return;
  }
  save(entityType, entityId, key, value);
  authFetch(`${API_URL}/api/panels/${entityId}/fire`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ context: { topic: `ui/${entityId}/state-set`, state: { key, value } } }),
  }).catch(() => {});
}

/** Fire a named UI event, scoped to the entity. Matches the pane's `fire` body shape. */
function fire(
  entityType: EntityType,
  entityId: string,
  eventName: string,
  payload?: Record<string, unknown>,
  report?: (outcome: FireOutcome) => void,
): void {
  const base = entityType === "automation" ? "automations" : "panels";
  // MessagePort accepts cycles and BigInt. Serialization can fail before dispatch.
  let body: string;
  try {
    body = JSON.stringify({ eventName, ...(payload ?? {}) });
  } catch (error) {
    report?.("rejected");
    throw error;
  }
  authFetch(`${API_URL}/api/${base}/${entityId}/fire`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  }).then(async response => {
    if (entityType !== "automation") return;
    const success = await checkExecutionHistory(response).catch(() => undefined);
    if (response.ok && success !== undefined) report?.(success ? "completed" : "failed");
    else if (response.status >= 400 && response.status < 500 && response.status !== 408) report?.("rejected");
    else report?.("unknown");
  }).catch(() => report?.("unknown"));
}

/** Read the latest cached state value for a key. */
function readState(entityType: EntityType, entityId: string, key: string): unknown {
  if (entityType === "automation") {
    const state = useAutomationStateStore.getState().stateByRule[entityId];
    return state && Object.hasOwn(state, key) ? state[key] : undefined;
  }
  // No panel-state store in the repo yet; degrade to undefined until it lands.
  return undefined;
}

/** Schedule a callback on the next animation frame (with a setTimeout fallback). */
function scheduleFlush(callback: () => void): void {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => callback());
  } else {
    setTimeout(callback, 16);
  }
}

/**
 * Subscribe to state changes for an entity. For automations this diffs the
 * automation state store's per-rule slice and forwards each changed key. Rapid
 * changes are coalesced per animation frame (keeping the latest value per key) to
 * bound RPC messaging overhead on constrained hardware (Requirement 7.2). Returns
 * an unsubscribe function.
 */
function subscribeState(
  entityType: EntityType,
  entityId: string,
  callback: (key: string, value: unknown) => void,
): () => void {
  if (entityType !== "automation") {
    // Panel-state store not present yet; no-op subscription.
    return () => {};
  }

  let previous: Record<string, unknown> =
    useAutomationStateStore.getState().stateByRule[entityId] ?? {};

  // Pending coalesced changes: key → latest value, flushed once per frame.
  const pending = new Map<string, unknown>();
  let flushScheduled = false;
  let disposed = false;

  const flush = () => {
    flushScheduled = false;
    if (disposed) return;
    for (const [key, value] of pending) {
      callback(key, value);
    }
    pending.clear();
  };

  const unsubscribe = useAutomationStateStore.subscribe((state) => {
    const next = state.stateByRule[entityId];
    // Clearing the store ends a session. An empty rule, by contrast, means
    // the last saved key was removed and the pane still needs that change.
    if (!next) {
      pending.clear();
      previous = {};
      return;
    }
    if (next === previous) return;
    for (const [key, value] of Object.entries(next)) {
      if (!Object.is(previous[key], value)) {
        pending.set(key, value);
      }
    }
    for (const key of Object.keys(previous)) {
      if (!Object.hasOwn(next, key)) pending.set(key, undefined);
    }
    previous = next;
    if (pending.size > 0 && !flushScheduled) {
      flushScheduled = true;
      scheduleFlush(flush);
    }
  });

  return () => {
    disposed = true;
    pending.clear();
    unsubscribe();
  };
}

/**
 * Read an entity's live command activity, newest first.
 *
 * Sourced from the command-activity store, which the WebSocket client fills from
 * durable lifecycle transitions — so this is the real lifecycle, not a projection the
 * pane wrote for itself.
 */
function readCommands(entityType: EntityType, entityId: string): unknown[] {
  if (entityType !== "automation") return [];
  return useCommandActivityStore.getState().activityByRule[entityId] ?? [];
}

/**
 * Subscribe to an entity's command activity, coalesced per animation frame.
 *
 * Same shape and the same reason as {@link subscribeState}: a command climbing four
 * stages inside one frame would otherwise cost four postMessage round trips per
 * command, which matters on the Pi this runs on. Unlike state there is no per-key
 * diffing to do — the store replaces the whole array — so the coalescing keeps only
 * the latest array.
 */
function subscribeCommands(
  entityType: EntityType,
  entityId: string,
  callback: (commands: unknown[]) => void,
): () => void {
  if (entityType !== "automation") {
    // Panels do not own automations, so they have no commands of their own.
    return () => {};
  }

  let previous: unknown[] = useCommandActivityStore.getState().activityByRule[entityId] ?? [];
  let pending: unknown[] | null = null;
  let flushScheduled = false;
  let disposed = false;

  const flush = () => {
    flushScheduled = false;
    if (disposed || pending === null) return;
    const commands = pending;
    pending = null;
    callback(commands);
  };

  const unsubscribe = useCommandActivityStore.subscribe((state) => {
    const next = state.activityByRule[entityId] ?? [];
    // Reference equality is the contract the store upholds by replacing the array.
    if (next === previous) return;
    previous = next;
    pending = next;
    if (!flushScheduled) {
      flushScheduled = true;
      scheduleFlush(flush);
    }
  });

  return () => {
    disposed = true;
    pending = null;
    unsubscribe();
  };
}

const brokerDeps: BrokerDeps = {
  control,
  publish,
  save,
  saveAndFire,
  fire,
  readState,
  subscribeState,
  readCommands,
  subscribeCommands,
};

/** The shared singleton broker for all sandbox frames. */
export const sandboxBroker = new SdkBroker(brokerDeps);

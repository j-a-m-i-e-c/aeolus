// frontend/src/lib/api-client.ts — HTTP client for backend API

import type { Device, HealthStatus } from "../store/device-store";
import type { CommandResult } from "../sandbox/rpc-types";
import { checkCommandHistory } from "./history-warning";
import { parseAutomationList } from "./automation-contract";
import { devicePath } from "./device-path";
import { authFetch } from "./auth-fetch";
import { API_URL } from "./env";
import { createMutationId, rememberLocalMutation } from "./mutation-id";

export class ApiRequestError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "ApiRequestError";
  }
}

export async function request<T>(path: string, options?: RequestInit, onBody?: (body: unknown) => void): Promise<T> {
  const { headers: optionHeaders, ...rest } = options ?? {};
  const res = await authFetch(`${API_URL}${path}`, {
    ...rest,
    headers: { "Content-Type": "application/json", ...(optionHeaders ?? {}) },
  });
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => ({ error: res.statusText }));
    onBody?.(body);
    const error = body && typeof body === "object" && "error" in body ? body.error : null;
    throw new ApiRequestError(res.status, typeof error === "string" && error ? error : `Request failed: ${res.status}`);
  }
  const body: T = await res.json();
  onBody?.(body);
  return body;
}

function isDeviceSnapshot(value: unknown): value is Device & { reportingStatus?: unknown } {
  if (value === null || typeof value !== "object") return false;
  const row = value as Partial<Device>;
  return typeof row.id === "string" && typeof row.name === "string" && typeof row.type === "string"
    && typeof row.integration === "string" && typeof row.lastSeen === "number"
    && Array.isArray(row.capabilities) && row.capabilities.every(item => typeof item === "string")
    && row.state !== null && typeof row.state === "object" && !Array.isArray(row.state);
}

export async function fetchDevices(): Promise<Device[]> {
  const devices = await request<unknown>("/api/devices");
  if (!Array.isArray(devices) || !devices.every(isDeviceSnapshot)) throw new Error("Invalid device list");
  // The REST status describes the instant of the request. Only keep the
  // inputs to that calculation in the live store and custom UI props.
  return devices.map(({ reportingStatus: _snapshot, ...device }) => device);
}

export async function fetchDevice(id: string) {
  return request<Record<string, unknown>>(devicePath(id), { cache: "no-store" });
}

export async function saveReportTimeout(id: string, timeoutSeconds: number | null, expectedTimeoutSeconds: number | null) {
  return request<{ deviceId: string; reportTimeoutSeconds: number | null }>(`${devicePath(id)}/reporting-timeout`, {
    method: "PUT",
    body: JSON.stringify({ timeoutSeconds, expectedTimeoutSeconds }),
  });
}

export interface MqttPreview {
  commandTopic: string;
  source: "device" | "telemetry" | "state-topic" | "id";
  qos: 0 | 1 | 2;
  sharedWithVisibleDevice: boolean;
  examples: Array<{ action: "toggle" | "brightness" | "command"; payload: string }>;
  acknowledgement: { responseTopic: string; filter: string; matchesFilter: boolean } | null;
}

export async function fetchMqttCommandPreview(id: string, signal: AbortSignal) {
  return request<MqttPreview>(`${devicePath(id)}/mqtt-command-preview`, {
    cache: "no-store", signal,
  });
}

export async function fetchState() {
  return request<Record<string, unknown>>("/api/state");
}

export async function fetchHealth(signal?: AbortSignal) {
  const health = await request<HealthStatus>("/api/health", { cache: "no-store", signal });
  if (!health || (health.mqtt !== "connected" && health.mqtt !== "disconnected")
    || typeof health.timestamp !== "string" || !Number.isFinite(Date.parse(health.timestamp))
    || ![health.deviceCount, health.ruleCount, health.uptime].every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error("Invalid health sample");
  }
  return health;
}

export async function sendAction(deviceId: string, type: string, params?: Record<string, unknown>) {
  return request<CommandResult>(`${devicePath(deviceId)}/action`, {
    method: "POST",
    body: JSON.stringify({ type, params }),
  }, checkCommandHistory);
}

export async function publishMqtt(topic: string, payload: string) {
  return request<{ success: boolean; topic: string }>("/api/mqtt/publish", {
    method: "POST",
    body: JSON.stringify({ topic, payload }),
  });
}

export interface PrivateTopic {
  id: string;
  pattern: string;
  createdAt: number;
}

/** List the private MQTT topic filters (admin only). */
export async function fetchPrivateTopics() {
  const { topics } = await request<{ topics: PrivateTopic[] }>("/api/mqtt/private-topics");
  return topics;
}

/** Register a private MQTT topic filter (admin only). */
export async function addPrivateTopic(pattern: string) {
  const { topic } = await request<{ topic: PrivateTopic }>("/api/mqtt/private-topics", {
    method: "POST",
    body: JSON.stringify({ pattern }),
  });
  return topic;
}

/** Remove a private MQTT topic filter (admin only). */
export async function removePrivateTopic(id: string) {
  return request<{ success: boolean }>(`/api/mqtt/private-topics/${id}`, {
    method: "DELETE",
  });
}

export type { AutomationRule } from "./automation-contract";

export async function fetchAutomations() {
  return parseAutomationList(await request<unknown>("/api/automations"));
}

export async function deleteAutomation(id: string, revision: number) {
  const mutationId = createMutationId();
  return request<{ success: boolean }>(`/api/automations/${id}`, {
    method: "DELETE",
    headers: {
      "If-Match": `"${revision}"`,
      "X-Aeolus-Mutation-Id": mutationId,
    },
  });
}

// ---- Layout persistence ----

import type { LayoutPayload, LayoutWritePayload } from "../types/dashboard";

export async function fetchLayout(): Promise<LayoutPayload> {
  return request<LayoutPayload>("/api/layout");
}

export async function saveLayout(payload: LayoutWritePayload, revision: number): Promise<{ success: boolean; revision: number }> {
  const mutationId = createMutationId();
  rememberLocalMutation(mutationId);
  return request<{ success: boolean; revision: number }>("/api/layout", {
    method: "PUT",
    headers: { "If-Match": `"${revision}"`, "X-Aeolus-Mutation-Id": mutationId },
    body: JSON.stringify(payload),
  });
}

// ---- Connector management ----

export async function fetchAvailableConnectors() {
  return request<Record<string, unknown>[]>("/api/connectors/available");
}

export async function fetchEnabledConnectors() {
  return request<Record<string, unknown>[]>("/api/connectors");
}

export async function enableConnector(connectorType: string, config: Record<string, unknown>) {
  return request<{ success: boolean; id: string }>("/api/connectors", {
    method: "POST",
    body: JSON.stringify({ connector_type: connectorType, config }),
  });
}

export async function disableConnector(id: string) {
  return request<{ success: boolean }>(`/api/connectors/${id}`, {
    method: "DELETE",
  });
}

export async function retryConnector(id: string) {
  return request<{ success: boolean }>(`/api/connectors/${id}/retry`, {
    method: "POST",
  });
}

export async function executeConnectorSetupStep(
  id: string,
  stepId: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
) {
  return request<Record<string, unknown>>(`/api/connectors/${id}/setup/${stepId}`, {
    method: "POST",
    body: JSON.stringify(params),
    signal,
  });
}

export async function fetchSetupSteps(connectorId: string) {
  return request<Record<string, unknown>[]>(`/api/connectors/${connectorId}/setup-steps`);
}

export async function patchConnectorConfig(connectorId: string, config: Record<string, unknown>) {
  return request<{ success: boolean }>(`/api/connectors/${connectorId}`, {
    method: "PATCH",
    body: JSON.stringify({ config }),
  });
}

// ---- Device state history ----

export interface HistoryEntry {
  deviceId: string;
  state: Record<string, unknown>;
  timestamp: number;
}

export interface HistoryWindow {
  from: number;
  to: number;
  rangeLimit: number;
}

export async function fetchDeviceHistory(deviceId: string, query?: number | HistoryWindow, signal?: AbortSignal): Promise<HistoryEntry[]> {
  const params = typeof query === "object"
    ? `?from=${query.from}&to=${query.to}&rangeLimit=${query.rangeLimit}`
    : query ? `?limit=${query}` : "";
  return request<HistoryEntry[]>(`${devicePath(deviceId)}/history${params}`, { signal });
}

export async function clearDeviceHistory(deviceId: string): Promise<{ success: boolean; deleted: number }> {
  return request<{ success: boolean; deleted: number }>(`${devicePath(deviceId)}/history`, {
    method: "DELETE",
  });
}

export async function clearAllDeviceHistory(): Promise<{ success: boolean; deleted: number }> {
  return request<{ success: boolean; deleted: number }>("/api/devices/history/all", {
    method: "DELETE",
  });
}

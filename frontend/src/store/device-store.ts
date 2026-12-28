// frontend/src/store/device-store.ts — Zustand store for device state

import { create } from "zustand";

export interface FieldProvenance {
  origin: "mqtt" | "connector" | "retained" | "optimistic" | "derived";
  receivedAt: number;
  sourceAt?: number;
}

export interface Device {
  id: string;
  name: string;
  /** Connector-defined device type. The dashboard has icons for common types. */
  type: string;
  capabilities: string[];
  state: Record<string, unknown>;
  stateProvenance?: Record<string, FieldProvenance>;
  lastReportAt?: number;
  reportTimeoutSeconds?: number;
  integration: string;
  /** Owning connector for bridge-scoped device IDs, when reported. */
  connectorInstanceId?: string;
  lastSeen: number;
  /** MQTT state topic, present for MQTT-sourced devices. */
  topic?: string;
  /** MQTT command topic, when explicitly known. */
  commandTopic?: string;
}

export interface HealthStatus {
  mqtt: "connected" | "disconnected";
  deviceCount: number;
  ruleCount: number;
  uptime: number;
  timestamp: string;
}

export interface MqttMessage {
  topic: string;
  payload: string;
  timestamp: number;
}

export interface AutomationEvent {
  /** Stable execution identity when supplied by the backend. */
  executionId?: string;
  ruleId: string;
  ruleName: string;
  topic: string;
  deviceId: string;
  timestamp: number;
}

interface DeviceState {
  devices: Record<string, Device>;
  /** Retain the last sample when a subsequent health check fails. */
  health: HealthStatus | null;
  healthUnavailable: boolean;
  wsConnected: boolean;
  snapshotReady: boolean;
  snapshotVersion: number;
  mqttMessages: MqttMessage[];
  automationEvents: AutomationEvent[];
  dataWriteWarning: boolean;
  deviceHistory: Record<string, number[]>; // deviceId → last N values
  setDevices: (devices: Record<string, Device>, source?: { initialVersion: number } | "snapshot") => void;
  updateDevice: (deviceId: string, state: Record<string, unknown>,
    reading?: Pick<Device, "stateProvenance" | "lastReportAt"> & { timestamp?: number; name?: string }) => void;
  setReportTimeout: (deviceId: string, seconds: number | null, expected?: number | null) => void;
  removeDevice: (deviceId: string) => void;
  setHealth: (health: HealthStatus | null) => void;
  markHealthUnavailable: () => void;
  setWsConnected: (connected: boolean) => void;
  addMqttMessage: (msg: MqttMessage) => void;
  clearMqttMessages: () => void;
  addAutomationEvent: (event: AutomationEvent) => void;
  clearAutomationEvents: () => void;
  setDataWriteWarning: (visible: boolean) => void;
  addDeviceValue: (deviceId: string, value: number) => void;
}

export const useDeviceStore = create<DeviceState>((set) => ({
  devices: {},
  health: null,
  healthUnavailable: false,
  wsConnected: false,
  snapshotReady: false,
  snapshotVersion: 0,
  mqttMessages: [],
  automationEvents: [],
  dataWriteWarning: false,
  deviceHistory: {},
  setDevices: (devices, source) => set(state => {
    // The initial HTTP request can finish after the authenticated socket snapshot.
    // Disconnect clears readiness, but cannot make a superseded response valid again.
    if (source === "snapshot") return { devices, snapshotReady: true, snapshotVersion: state.snapshotVersion + 1 };
    if (source && source.initialVersion !== state.snapshotVersion) return state;
    return { devices };
  }),
  updateDevice: (deviceId, state, reading) =>
    set((prev) => {
      const existing = prev.devices[deviceId];
      if (!existing) return prev;
      return {
        devices: {
          ...prev.devices,
          [deviceId]: {
            ...existing,
            state: { ...existing.state, ...state },
            // The server sends the whole field map. A missing entry has unknown
            // origin, even if the previous value had a known observation time.
            stateProvenance: reading?.stateProvenance,
            lastReportAt: reading?.lastReportAt,
            lastSeen: reading?.timestamp ?? existing.lastSeen,
            name: reading?.name ?? existing.name,
          },
        },
      };
    }),
  setReportTimeout: (deviceId, seconds, expected) =>
    set(prev => {
      if (!Object.hasOwn(prev.devices, deviceId)) return prev;
      const device = prev.devices[deviceId];
      const current = device.reportTimeoutSeconds ?? null;
      // A later socket update may already have arrived before the HTTP reply.
      if (current === seconds || (expected !== undefined && current !== expected)) return prev;
      const updated = { ...device };
      if (seconds === null) delete updated.reportTimeoutSeconds;
      else updated.reportTimeoutSeconds = seconds;
      return { devices: { ...prev.devices, [deviceId]: updated } };
    }),
  removeDevice: (deviceId) =>
    set((prev) => {
      const { [deviceId]: _removed, ...rest } = prev.devices;
      return { devices: rest };
    }),
  setHealth: (health) => set({ health, healthUnavailable: false }),
  markHealthUnavailable: () => set({ healthUnavailable: true }),
  setWsConnected: (wsConnected) => set({ wsConnected, snapshotReady: false }),
  addMqttMessage: (msg) =>
    set((prev) => ({
      mqttMessages: [msg, ...prev.mqttMessages].slice(0, 30), // Keep last 30 (reduced from 50)
    })),
  clearMqttMessages: () => set({ mqttMessages: [] }),
  addAutomationEvent: (event) =>
    set((prev) => ({
      automationEvents: [event, ...prev.automationEvents].slice(0, 20),
    })),
  clearAutomationEvents: () => set({ automationEvents: [] }),
  setDataWriteWarning: (visible) =>
    set((state) => state.dataWriteWarning === visible ? state : { dataWriteWarning: visible }),
  addDeviceValue: (deviceId, value) =>
    set((prev) => ({
      deviceHistory: {
        ...prev.deviceHistory,
        [deviceId]: [...(prev.deviceHistory[deviceId] || []), value].slice(-20),
      },
    })),
}));

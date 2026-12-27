// frontend/src/lib/ws-client.ts — WebSocket client with auto-reconnect

import { useDeviceStore } from "../store/device-store";
import { useAutomationStateStore } from "../store/automation-state-store";
import { useCommandActivityStore } from "../store/command-activity-store";
import { useDataStoreStore } from "../store/data-store-store";
import { useAuthStore } from "../store/auth-store";
import { useDashboardStore } from "../store/dashboard-store";
import { useConfigurationInvalidationStore } from "../store/configuration-invalidation-store";
import { consumeLocalMutation } from "./mutation-id";
import { isReportTimeout } from "./device-reporting";
import { WS_URL } from "./env";

const RECONNECT_DELAY = 3000;

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

export function connectWebSocket(): void {
  if (ws?.readyState === WebSocket.OPEN) return;

  const { accessToken } = useAuthStore.getState();
  if (!accessToken) return;

  // Connect without token in URL (prevents capture in reverse-proxy logs)
  const socket = new WebSocket(WS_URL);
  ws = socket;

  socket.onopen = () => {
    if (ws !== socket) return socket.close();
    // Send auth as first message instead of query parameter
    socket.send(JSON.stringify({ type: "auth", token: accessToken }));
    useDeviceStore.getState().setWsConnected(true);
  };

  socket.onmessage = (event) => {
    if (ws !== socket) return;
    try {
      const msg = JSON.parse(event.data);

      if (msg.type === "snapshot") {
        useDeviceStore.getState().setDevices(msg.data, "snapshot");
        useDashboardStore.getState().reconcileLayout();
        useConfigurationInvalidationStore.getState().noteReconcile();
      } else if (msg.type === "state-change") {
        const store = useDeviceStore.getState();
        if (msg.data.device && !store.devices[msg.data.deviceId]) {
          // New device — add it to the store
          store.setDevices({ ...store.devices, [msg.data.deviceId]: msg.data.device });
        } else {
          store.updateDevice(msg.data.deviceId, msg.data.state, msg.data);
        }
        // Track numeric values for sparklines
        const val = msg.data.state?.value;
        if (typeof val === "number") {
          store.addDeviceValue(msg.data.deviceId, val);
        }
      } else if (msg.type === "device-reporting-changed") {
        const { deviceId, reportTimeoutSeconds } = msg.data ?? {};
        if (typeof deviceId === "string" && (reportTimeoutSeconds === null || isReportTimeout(reportTimeoutSeconds))) {
          useDeviceStore.getState().setReportTimeout(deviceId, reportTimeoutSeconds);
        }
      } else if (msg.type === "mqtt-message") {
        useDeviceStore.getState().addMqttMessage(msg.data);
      } else if (msg.type === "automation-fired") {
        useDeviceStore.getState().addAutomationEvent(msg.data);
      } else if (msg.type === "automation-completed") {
        // The server scopes completions to the automation's viewers. Keep only
        // the warning bit, never the command receipts or payload.
        if (msg.data?.result?.dataWriteFailed === true) {
          useDeviceStore.getState().setDataWriteWarning(true);
        }
      } else if (msg.type === "automation-state") {
        const { ruleId, key, deleted, value } = msg.data ?? {};
        if (typeof ruleId !== "string" || !ruleId.trim() || typeof key !== "string") return;
        const store = useAutomationStateStore.getState();
        const hasValue = Object.hasOwn(msg.data, "value");
        if (deleted === true && !hasValue) store.deleteRuleState(ruleId, key);
        else if (deleted === undefined && hasValue) store.setRuleState(ruleId, key, value);
      } else if (msg.type === "command-lifecycle") {
        // Each transition is broadcast only after its durable write commits, so the
        // live feed is the real lifecycle rather than a client-side guess at timing.
        useCommandActivityStore.getState().recordTransition(msg.data);
      } else if (msg.type === "data-store-write") {
        const { collection, record } = msg.data;
        useDataStoreStore.getState().addRealtimeRecord(collection, record);
      } else if (msg.type === "data-store-collection-deleted") {
        const { collection } = msg.data;
        useDataStoreStore.getState().removeCollection(collection);
      } else if (msg.type === "shared-state-change") {
        // Only real changes are broadcast — an identical write performs no work and
        // emits nothing — so the Shared State browser can apply each one directly.
        useDataStoreStore.getState().applySharedStateChange(msg.data);
      } else if (msg.type === "configuration-invalidated") {
        const data = msg.data ?? {};
        if (data.resource === "layout" && Number.isInteger(data.revision)) {
          if (!consumeLocalMutation(data.mutationId)) {
            useDashboardStore.getState().handleRemoteLayoutRevision(data.revision);
          }
        } else if (data.resource === "automation" && typeof data.id === "string") {
          useConfigurationInvalidationStore.getState().noteAutomation({
            id: data.id,
            revision: Number.isInteger(data.revision) ? data.revision : null,
            deleted: data.deleted === true,
            mutationId: typeof data.mutationId === "string" ? data.mutationId : null,
          });
        } else if (data.resource === "event-subscription" && typeof data.automationId === "string") {
          // Sent to admins only. This browser's own change is already applied from its response.
          if (!consumeLocalMutation(data.mutationId)) {
            useConfigurationInvalidationStore.getState().noteEventSubscription({
              automationId: data.automationId,
              subscriptionId: typeof data.id === "string" ? data.id : null,
              revision: Number.isInteger(data.revision) ? data.revision : null,
            });
          }
        }
      }
    } catch {
      // Ignore malformed messages
    }
  };

  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    endLiveSession();
    scheduleReconnect();
  };

  socket.onerror = () => {
    socket.close();
  };
}

function endLiveSession(): void {
  // The next connection may miss the final transition. Do not carry a stale
  // in-progress signal across sessions. Saved history is fetched separately.
  useCommandActivityStore.setState({ activityByRule: {} });
  useDeviceStore.getState().setWsConnected(false);
}

function scheduleReconnect(): void {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWebSocket();
  }, RECONNECT_DELAY);
}

export function disconnectWebSocket(): void {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const socket = ws;
  ws = null;
  socket?.close();
  useDeviceStore.getState().setDataWriteWarning(false);
  endLiveSession();
}

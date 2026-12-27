import type { CollectionOwnershipStore } from "../auth/collection-ownership-store.js";
import type { DeviceExposureResolver } from "../auth/device-exposure-resolver.js";
import type { ResourceOwnershipStore } from "../auth/resource-ownership-store.js";
import type { PrivateTopicStore } from "../mqtt/private-topic-store.js";
import {
  AUTOMATION_COMPLETED, AUTOMATION_EVENT, AUTOMATION_FIRED, AUTOMATION_STATE_CHANGE,
  COMMAND_LIFECYCLE_TRANSITION, CONFIGURATION_INVALIDATED, DATA_STORE_COLLECTION_DELETED,
  DATA_STORE_WRITE, MQTT_RAW_MESSAGE, SHARED_STATE_CHANGE, WS_DEVICE_REPORTING_CHANGED, WS_STATE_CHANGE,
} from "../core/event-bus.js";
import { createDataStoreVisibility } from "./data-store-visibility.js";
import type { BroadcastEnvelope, WsEventMapping } from "./ws-server.js";

interface DashboardSources {
  deviceExposureResolver: Pick<DeviceExposureResolver, "getExposingTabs">;
  ownershipStore: Pick<ResourceOwnershipStore, "getExposingTabs">;
  collectionOwnershipStore: Pick<CollectionOwnershipStore, "getExposingTabs">;
  privateTopicStore: Pick<PrivateTopicStore, "isPrivate">;
}

export function createDashboardMappings({
  deviceExposureResolver, ownershipStore, collectionOwnershipStore, privateTopicStore,
}: DashboardSources): WsEventMapping[] {
  // Server-derived broadcast visibility. Producers never decorate events with a
  // visibility field; these resolvers compute authorization scope from resource
  // identity using the same authoritative resolvers as the REST layer. Anything
  // without a resource→tab mapping is admin-only (fail-closed).
  const stringField = (data: unknown, field: string): string | null => {
    if (data && typeof data === "object" && field in data) {
      const value = (data as Record<string, unknown>)[field];
      return typeof value === "string" ? value : null;
    }
    return null;
  };
  // A device event is visible on exactly the tabs whose panes expose the device.
  // No exposing tabs (unknown/unplaced device) ⇒ empty scope ⇒ admin-only.
  const deviceVisibility = (data: unknown): BroadcastEnvelope => {
    const deviceId = stringField(data, "deviceId");
    if (!deviceId) return { visibility: "admin" };
    return { visibility: "tabs", tabIds: deviceExposureResolver.getExposingTabs(deviceId) };
  };
  // An automation event is visible on the tabs that own/expose the automation.
  const automationVisibility = (data: unknown): BroadcastEnvelope => {
    const ruleId = stringField(data, "ruleId");
    if (!ruleId) return { visibility: "admin" };
    return { visibility: "tabs", tabIds: ownershipStore.getExposingTabs(ruleId) };
  };
  // Configuration invalidations carry no document content. Layout revision
  // notices are safe for every authenticated client; an automation invalidation
  // follows the automation's existing tab scope. The REST refetch remains the
  // source of truth and applies the caller's normal authorization filters.
  const configurationVisibility = (data: unknown): BroadcastEnvelope => {
    const resource = stringField(data, "resource");
    if (resource === "layout") return { visibility: "public" };
    if (resource === "automation") {
      const id = stringField(data, "id");
      if (!id) return { visibility: "admin" };
      if (data && typeof data === "object" && (data as Record<string, unknown>).deleted === true) {
        // The FK assignments disappear with a deletion, so the route captures
        // their server-derived tab IDs immediately before deleting the row.
        const tombstoneTabs = (data as Record<string, unknown>).tabIds;
        if (Array.isArray(tombstoneTabs) && tombstoneTabs.every((value) => typeof value === "string")) {
          return { visibility: "tabs", tabIds: tombstoneTabs as string[] };
        }
      }
      return { visibility: "tabs", tabIds: ownershipStore.getExposingTabs(id) };
    }
    return { visibility: "admin" };
  };
  const configurationPayload = (data: unknown): unknown => {
    if (!data || typeof data !== "object") return data;
    const { tabIds: _serverOnlyTabIds, ...clientData } = data as Record<string, unknown>;
    return clientData;
  };
  // The raw MQTT feed is a discovery/debugging firehose: its value is showing
  // topics BEFORE anything consumes them (building an automation, onboarding a
  // device), so it is public by default rather than tab-scoped. Admins can carve
  // out sensitive topics via the private-topic filters; a message matching one
  // is withheld from non-admins (admin-only) while everything else stays public.
  const mqttVisibility = (data: unknown): BroadcastEnvelope => {
    const topic = stringField(data, "topic");
    if (topic && privateTopicStore.isPrivate(topic)) {
      return { visibility: "admin" };
    }
    return { visibility: "public" };
  };
  // A Data Store event is visible on the tabs whose data-collection panes surface
  // the collection. No surfacing pane ⇒ empty scope ⇒ admin-only (fail-closed).
  const dataStoreVisibility = createDataStoreVisibility(collectionOwnershipStore);

  return [
    { eventName: CONFIGURATION_INVALIDATED, messageType: "configuration-invalidated", visibility: configurationVisibility, payload: configurationPayload },
    { eventName: WS_STATE_CHANGE, messageType: "state-change", visibility: deviceVisibility },
    { eventName: WS_DEVICE_REPORTING_CHANGED, messageType: "device-reporting-changed", visibility: deviceVisibility },
    // The raw MQTT feed is a discovery firehose — visible to all authenticated
    // clients so it stays useful for building automations and onboarding.
    { eventName: MQTT_RAW_MESSAGE, messageType: "mqtt-message", visibility: mqttVisibility },
    { eventName: AUTOMATION_FIRED, messageType: "automation-fired", visibility: automationVisibility },
    { eventName: AUTOMATION_COMPLETED, messageType: "automation-completed", visibility: automationVisibility },
    { eventName: AUTOMATION_STATE_CHANGE, messageType: "automation-state", visibility: automationVisibility },
    // Data Store events are scoped to the tabs whose data-collection panes
    // surface the collection; a collection no pane surfaces stays admin-only.
    { eventName: DATA_STORE_WRITE, messageType: "data-store-write", visibility: dataStoreVisibility },
    { eventName: DATA_STORE_COLLECTION_DELETED, messageType: "data-store-collection-deleted", visibility: dataStoreVisibility },
    // A command lifecycle transition is visible on the tabs that expose the
    // automation which issued it — the same scope as that automation's state and
    // execution history, resolved by the same resolver.
    //
    // This was admin-only while nothing rendered it, which was the right default
    // for an unconsumed event. A pane now shows its own commands climbing the
    // evidence stages as they happen (showcase-cleanup §2.8), so the scope has to
    // be decided rather than left fail-closed.
    //
    // It discloses nothing new at that scope. The payload carries a device *id*,
    // an action type and a lifecycle state; a client who can reach the exposing tab
    // already reads that automation's projected state, its execution history with
    // per-action targets, and the exposed devices themselves. What it does not carry
    // is a device name, a payload, or a condition value.
    //
    // A command with no `ruleId` — REST or system origin — has no automation and
    // therefore no exposing tab, so `automationVisibility` returns admin-only.
    // That is the correct answer, not a gap: such a command belongs to no pane.
    { eventName: COMMAND_LIFECYCLE_TRANSITION, messageType: "command-lifecycle", visibility: automationVisibility },
    // Still admin-only: no consumer, so scoping it would be speculative work on a
    // security-sensitive path.
    { eventName: AUTOMATION_EVENT, messageType: "automation-event" },
    // Shared State changes reach the dashboard so the Shared State browser shows
    // current values live. Admin-only by omitting a visibility resolver, matching
    // the Shared State REST surface: it is global state with no bucket-to-tab
    // ownership model, so there is no scope at which to expose it to a non-admin.
    //
    // This is a WebSocket broadcast to authorised dashboard clients, NOT an MQTT
    // publish. Shared State never reaches the broker (ADR-0016).
    { eventName: SHARED_STATE_CHANGE, messageType: "shared-state-change" },
  ];
}

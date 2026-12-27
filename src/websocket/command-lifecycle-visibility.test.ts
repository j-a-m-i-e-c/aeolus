import { describe, expect, it } from "vitest";
import {
  AUTOMATION_COMPLETED, AUTOMATION_EVENT, AUTOMATION_FIRED, AUTOMATION_STATE_CHANGE,
  COMMAND_LIFECYCLE_TRANSITION, CONFIGURATION_INVALIDATED, DATA_STORE_COLLECTION_DELETED,
  DATA_STORE_WRITE, MQTT_RAW_MESSAGE, SHARED_STATE_CHANGE, WS_DEVICE_REPORTING_CHANGED, WS_STATE_CHANGE,
} from "../core/event-bus.js";
import { createDashboardMappings } from "./dashboard-mappings.js";

function setup() {
  const owners = new Map([["pump", ["water"]]]);
  const mappings = createDashboardMappings({
    ownershipStore: { getExposingTabs: id => owners.get(id) ?? [] },
    deviceExposureResolver: { getExposingTabs: id => id === "pump" ? ["equipment"] : [] },
    collectionOwnershipStore: { getExposingTabs: name => name === "history" ? ["reports"] : [] },
    privateTopicStore: { isPrivate: topic => topic.startsWith("restricted/") },
  });
  function mapping(event: string) {
    const matches = mappings.filter(m => m.eventName === event);
    expect(matches).toHaveLength(1);
    return matches[0]!;
  }
  return { mapping, owners };
}

describe("dashboard event visibility", () => {
  it.each([
    [COMMAND_LIFECYCLE_TRANSITION, "command-lifecycle"],
    [AUTOMATION_STATE_CHANGE, "automation-state"],
    [AUTOMATION_FIRED, "automation-fired"],
    [AUTOMATION_COMPLETED, "automation-completed"],
  ])("%s follows the issuing rule across tab moves and removal", (event, type) => {
    const { mapping, owners } = setup();
    const { messageType, visibility } = mapping(event);
    expect(messageType).toBe(type);
    const data = { ruleId: "pump", deviceId: "pump", tabIds: ["unrelated"] };
    expect(visibility!(data)).toEqual({ visibility: "tabs", tabIds: ["water"] });
    owners.set("pump", ["irrigation"]);
    expect(visibility!(data)).toEqual({ visibility: "tabs", tabIds: ["irrigation"] });
    owners.delete("pump");
    expect(visibility!(data)).toEqual({ visibility: "tabs", tabIds: [] });
    for (const payload of [null, { deviceId: "pump" }, { ruleId: "" }, { ruleId: 42 }]) {
      expect(visibility!(payload)).toEqual({ visibility: "admin" });
    }
  });

  it.each([
    [WS_STATE_CHANGE, "state-change"],
    [WS_DEVICE_REPORTING_CHANGED, "device-reporting-changed"],
  ])("%s uses the current device exposure", (event, type) => {
    const { mapping } = setup();
    const { messageType, visibility } = mapping(event);
    expect(messageType).toBe(type);
    expect(visibility!({ deviceId: "pump" })).toEqual({ visibility: "tabs", tabIds: ["equipment"] });
    expect(visibility!({ deviceId: "unknown", tabIds: ["equipment"] })).toEqual({ visibility: "tabs", tabIds: [] });
    expect(visibility!({ ruleId: "pump" })).toEqual({ visibility: "admin" });
  });

  it("uses the collection resolver for data store events", () => {
    const { mapping } = setup();
    for (const event of [DATA_STORE_WRITE, DATA_STORE_COLLECTION_DELETED]) {
      expect(mapping(event).visibility!({ collection: "history" })).toEqual({ visibility: "tabs", tabIds: ["reports"] });
    }
  });

  it("keeps private topics and unscoped events out of the public feed", () => {
    const { mapping } = setup();
    const raw = mapping(MQTT_RAW_MESSAGE).visibility!;
    expect(raw({ topic: "restricted/tank" })).toEqual({ visibility: "admin" });
    expect(raw({ topic: "public/tank" })).toEqual({ visibility: "public" });
    expect(mapping(AUTOMATION_EVENT).visibility).toBeUndefined();
    expect(mapping(SHARED_STATE_CHANGE).visibility).toBeUndefined();
  });

  it("uses captured tabs only for deletions and removes them from the client payload", () => {
    const { mapping, owners } = setup();
    const { visibility, payload } = mapping(CONFIGURATION_INVALIDATED);
    const update = { resource: "automation", id: "pump", revision: 3, tabIds: ["old"] };
    expect(visibility!(update)).toEqual({ visibility: "tabs", tabIds: ["water"] });
    owners.clear();
    const deletion = { ...update, deleted: true };
    expect(visibility!(deletion)).toEqual({ visibility: "tabs", tabIds: ["old"] });
    expect(payload!(deletion)).toEqual({ resource: "automation", id: "pump", revision: 3, deleted: true });
    for (const tabIds of [undefined, ["old", 42]]) {
      expect(visibility!({ ...deletion, tabIds })).toEqual({ visibility: "tabs", tabIds: [] });
    }
    expect(visibility!({ resource: "layout" })).toEqual({ visibility: "public" });
    expect(visibility!({ resource: "automation" })).toEqual({ visibility: "admin" });
    expect(visibility!(null)).toEqual({ visibility: "admin" });
    expect(payload!(null)).toBeNull();
  });
});

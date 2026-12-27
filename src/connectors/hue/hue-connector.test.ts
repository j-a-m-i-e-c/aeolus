// src/connectors/hue/hue-connector.test.ts — Comprehensive unit tests for Hue connector

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { DERIVED_FIELDS } from "../../core/types.js";
import { HueConnector, hueDeviceId } from "./hue-connector.js";

vi.mock("../../logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Mock global fetch for HTTP calls to Hue bridge
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

// ─── Test Data ───────────────────────────────────────────────────────────────

const MOCK_LIGHTS = {
  "1": {
    state: { on: true, bri: 254, hue: 0, sat: 0, ct: 370, colormode: "ct", reachable: true },
    type: "Extended color light",
    name: "Living Room",
    modelid: "LCT016",
    manufacturername: "Signify Netherlands B.V.",
    uniqueid: "00:11:22:33:44:55:66:77-0b",
    swversion: "1.90.1",
  },
  "2": {
    state: { on: false, bri: 100, reachable: true, colormode: "ct" as const },
    type: "Dimmable light",
    name: "Kitchen",
    modelid: "LWB014",
    manufacturername: "Signify Netherlands B.V.",
    uniqueid: "00:11:22:33:44:55:66:88-0b",
    swversion: "1.88.1",
  },
  "3": {
    state: { on: true, bri: 200, reachable: true, colormode: "ct" as const },
    type: "On/Off plug-in unit",
    name: "Plug",
    modelid: "LOM001",
    manufacturername: "Signify Netherlands B.V.",
    uniqueid: "00:11:22:33:44:55:66:99-0b",
    swversion: "1.88.1",
  },
};

// Device identities now derive from each light's immutable uniqueid (see H7),
// not the bridge-local index. Compute the expected ids from the same helper the
// connector uses so these tests track the identity scheme.
const ID1 = hueDeviceId(MOCK_LIGHTS["1"].uniqueid, "1");
const ID2 = hueDeviceId(MOCK_LIGHTS["2"].uniqueid, "2");
const ID3 = hueDeviceId(MOCK_LIGHTS["3"].uniqueid, "3");

const MOCK_CONFIG_NO_UPDATES = {
  swversion: "1956178040",
  apiversion: "1.56.0",
  swupdate2: { state: "noupdates", bridge: { state: "noupdates" } },
};

const MOCK_CONFIG_ALL_UPDATES = {
  swversion: "1956178040",
  apiversion: "1.56.0",
  swupdate2: { state: "allreadytoinstall", bridge: { state: "readytoinstall" } },
};

const MOCK_CONFIG_ANY_UPDATES = {
  swversion: "1956178040",
  apiversion: "1.56.0",
  swupdate2: { state: "anyreadytoinstall", bridge: { state: "readytoinstall" } },
};

const MOCK_CONFIG_LIGHTS_ONLY_UPDATES = {
  swversion: "1956178040",
  apiversion: "1.56.0",
  swupdate2: { state: "anyreadytoinstall", bridge: { state: "noupdates" } },
};

const MOCK_CONFIG_NO_SWUPDATE2 = {
  swversion: "1956178040",
  apiversion: "1.56.0",
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

function setupConnectedConnector() {
  mockFetch
    .mockResolvedValueOnce({ ok: true, json: async () => MOCK_LIGHTS })
    .mockResolvedValueOnce({ ok: true, json: async () => MOCK_CONFIG_NO_UPDATES });
}

function setupConnectedAndDiscovered() {
  // connect: lights + config
  mockFetch
    .mockResolvedValueOnce({ ok: true, json: async () => MOCK_LIGHTS })
    .mockResolvedValueOnce({ ok: true, json: async () => MOCK_CONFIG_NO_UPDATES });
  // discover
  mockFetch.mockResolvedValueOnce({ ok: true, json: async () => MOCK_LIGHTS });
}

function deferNextHueResponse() {
  let resolve!: (value: unknown) => void;
  const body = new Promise<unknown>((done) => { resolve = done; });
  mockFetch.mockResolvedValueOnce({ ok: true, json: () => body });
  return resolve;
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("HueConnector", () => {
  let connector: HueConnector;

  beforeEach(() => {
    vi.clearAllMocks();
    connector = new HueConnector({
      bridgeIp: "192.168.1.100",
      apiKey: "test-api-key",
    }, { localFetch: mockFetch });
  });

  afterEach(async () => {
    await connector.dispose();
  });

  describe("constructor", () => {
    it("creates instance with config", () => {
      expect(connector).toBeDefined();
    });

    it("handles missing config values gracefully", () => {
      const c = new HueConnector({}, { localFetch: mockFetch });
      expect(c).toBeDefined();
    });
  });

  describe("connect", () => {
    it("connects successfully when bridge responds", async () => {
      setupConnectedConnector();
      await connector.connect();
      const health = connector.getHealthStatus();
      expect(health.status).toBe("connected");
      expect(health.lastSeen).toBeGreaterThan(0);
      expect(String(mockFetch.mock.calls[0]?.[0])).toBe("https://192.168.1.100/api/test-api-key/lights");
    });

    it("throws and sets disconnected health when bridge returns error", async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 403 });
      await expect(connector.connect()).rejects.toThrow("403");
      const health = connector.getHealthStatus();
      expect(health.status).toBe("disconnected");
      expect(health.errorMessage).toContain("403");
    });

    it("rejects a Hue application error even when HTTP status is successful", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [{ error: { type: 1, description: "unauthorized user" } }],
      });
      await expect(connector.connect()).rejects.toThrow(/unauthorized user/);
      expect(connector.getHealthStatus().status).toBe("disconnected");
    });

    it("throws when bridge is unreachable", async () => {
      mockFetch.mockRejectedValue(new Error("ECONNREFUSED"));
      await expect(connector.connect()).rejects.toThrow("ECONNREFUSED");
    });

    it("sets updatesAvailable when firmware updates are ready (all)", async () => {
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: async () => MOCK_LIGHTS })
        .mockResolvedValueOnce({ ok: true, json: async () => MOCK_CONFIG_ALL_UPDATES });
      await connector.connect();
      const health = connector.getHealthStatus();
      expect(health.updatesAvailable).toBe(true);
      expect(health.updateType).toBe("both");
    });

    it("sets updateType to bridge when only bridge has updates", async () => {
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: async () => MOCK_LIGHTS })
        .mockResolvedValueOnce({ ok: true, json: async () => MOCK_CONFIG_ANY_UPDATES });
      await connector.connect();
      const health = connector.getHealthStatus();
      expect(health.updatesAvailable).toBe(true);
      expect(health.updateType).toBe("bridge");
    });

    it("sets updateType to lights when only lights have updates", async () => {
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: async () => MOCK_LIGHTS })
        .mockResolvedValueOnce({ ok: true, json: async () => MOCK_CONFIG_LIGHTS_ONLY_UPDATES });
      await connector.connect();
      const health = connector.getHealthStatus();
      expect(health.updatesAvailable).toBe(true);
      expect(health.updateType).toBe("lights");
    });

    it("handles missing swupdate2 in config", async () => {
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: async () => MOCK_LIGHTS })
        .mockResolvedValueOnce({ ok: true, json: async () => MOCK_CONFIG_NO_SWUPDATE2 });
      await connector.connect();
      const health = connector.getHealthStatus();
      expect(health.updatesAvailable).toBeUndefined();
    });

    it("handles config fetch failure gracefully", async () => {
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: async () => MOCK_LIGHTS })
        .mockResolvedValueOnce({ ok: false, status: 500 });
      await connector.connect();
      const health = connector.getHealthStatus();
      expect(health.status).toBe("connected");
      expect(health.updatesAvailable).toBeUndefined();
    });

    it("handles config fetch network error gracefully", async () => {
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: async () => MOCK_LIGHTS })
        .mockRejectedValueOnce(new Error("Network error"));
      await connector.connect();
      const health = connector.getHealthStatus();
      expect(health.status).toBe("connected");
    });
  });

  describe("disconnect", () => {
    it("clears an active search and discards partial results on disconnect", async () => {
      vi.useFakeTimers();
      try {
        setupConnectedConnector();
        await connector.connect();
        mockFetch
          .mockResolvedValueOnce({ ok: true, json: async () => [{ success: {} }] })
          .mockResolvedValueOnce({ ok: true, json: async () => ({ lastscan: "active", "4": { name: "Desk" } }) });
        await connector.searchForNewLights();
        await vi.advanceTimersByTimeAsync(5000);
        expect(connector.getSearchStatus()).toMatchObject({ active: true, newLights: [{ id: "4", name: "Desk" }] });

        await connector.disconnect();
        expect(connector.getSearchStatus()).toEqual({ active: false, startedAt: null, newLights: [], error: null });
        mockFetch.mockClear();
        await vi.advanceTimersByTimeAsync(40_000);
        expect(mockFetch).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("discoverDevices", () => {
    beforeEach(async () => {
      setupConnectedConnector();
      await connector.connect();
    });

    it("returns mapped devices from bridge API", async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => MOCK_LIGHTS });
      const devices = await connector.discoverDevices();
      expect(devices.length).toBe(3);
      expect(devices[0].integration).toBe("hue");
      expect(devices[0].name).toBe("Living Room");
      expect(devices[0].id).toBe(ID1);
      expect(devices[0][DERIVED_FIELDS]).toEqual(["archetype", "brightness", "gamutType", "ctMin", "ctMax"]);
      expect(devices[0].state.on).toBe(true);
      expect(devices[0].type).toBe("light");
      expect(devices[1].name).toBe("Kitchen");
      expect(devices[1].state.on).toBe(false);
    });

    it("retires the old light when a new uniqueid takes its bridge index", async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ "1": MOCK_LIGHTS["1"] }) });
      await connector.discoverDevices();
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ "1": MOCK_LIGHTS["3"] }) });
      const devices = await connector.discoverDevices();
      expect(devices.map((d) => d.id)).toEqual([ID3]);

      mockFetch.mockClear();
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [{ success: {} }] });
      await expect(connector.execute({ type: "on", deviceId: ID1, params: {} }))
        .rejects.toThrow("Unknown Hue device");
      expect(mockFetch).not.toHaveBeenCalled();
      expect(connector.getActionCatalog(ID1)).toBeUndefined();
      expect(connector.getActionCatalog(ID3)?.map((d) => d.type)).not.toContain("color");

      await connector.execute({ type: "on", deviceId: ID3, params: {} });
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringMatching(/\/lights\/1\/state$/),
        expect.objectContaining({ method: "PUT" }),
      );
    });

    it("retires all lights when the bridge returns an empty inventory", async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => MOCK_LIGHTS });
      await connector.discoverDevices();
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
      const devices = await connector.discoverDevices();
      expect(devices).toEqual([]);
      expect(connector.getActionCatalog(ID1)).toBeUndefined();
    });

    it("keeps the last complete inventory and timestamp if a later entry fails to map", async () => {
      const original = { ...MOCK_LIGHTS["1"], capabilities: { control: { ct: { min: 220, max: 400 } } } };
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ "1": original }) });
      await connector.discoverDevices();
      const { lastSeen } = connector.getHealthStatus();
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ "1": MOCK_LIGHTS["3"], "2": { ...MOCK_LIGHTS["2"], state: null } }),
      });
      await expect(connector.discoverDevices()).rejects.toThrow();
      expect(connector.getHealthStatus()).toMatchObject({ status: "disconnected", lastSeen });
      expect(connector.getActionCatalog(ID3)).toBeUndefined();
      expect(connector.getActionCatalog(ID2)).toBeUndefined();
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [{ success: {} }] });
      await connector.execute({ type: "color-temp", deviceId: ID1, params: {} });
      expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body)).toEqual({ ct: 220 });
    });

    it("rejects a malformed inventory instead of treating it as an empty bridge", async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => MOCK_LIGHTS });
      await connector.discoverDevices();
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [] });
      await expect(connector.discoverDevices()).rejects.toThrow();
      expect(connector.getActionCatalog(ID1)).toBeDefined();
    });

    it("does not restore an old route when overlapping discoveries finish out of order", async () => {
      const finishOlderScan = deferNextHueResponse();
      const first = connector.discoverDevices();
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ "1": MOCK_LIGHTS["3"] }) });
      await connector.discoverDevices();
      finishOlderScan({ "1": MOCK_LIGHTS["1"] });
      await expect(first).rejects.toThrow(/superseded/i);
      expect(connector.getHealthStatus().status).toBe("connected");
      expect(connector.getActionCatalog(ID1)).toBeUndefined();
      expect(connector.getActionCatalog(ID3)).toBeDefined();
    });

    it("throws and sets disconnected when bridge returns error", async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500 });
      await expect(connector.discoverDevices()).rejects.toThrow("500");
      const health = connector.getHealthStatus();
      expect(health.status).toBe("disconnected");
    });

    it("updates lastSeen timestamp on success", async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => MOCK_LIGHTS });
      await connector.discoverDevices();
      const health = connector.getHealthStatus();
      expect(health.lastSeen).toBeGreaterThan(0);
    });
  });

  describe("execute", () => {
    beforeEach(async () => {
      setupConnectedAndDiscovered();
      await connector.connect();
      await connector.discoverDevices();
    });

    it("executes toggle action (turns off when on)", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => MOCK_LIGHTS["1"],
      });
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [{ success: {} }] });

      await connector.execute({ type: "toggle", deviceId: ID1, params: {} });
      const putCall = mockFetch.mock.calls.find(
        (c) => c[1]?.method === "PUT" && c[0].includes("/lights/1/state"),
      );
      expect(putCall).toBeDefined();
      const body = JSON.parse(putCall![1].body);
      expect(body.on).toBe(false);
    });

    it("executes toggle action (turns on when off)", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ...MOCK_LIGHTS["1"], state: { ...MOCK_LIGHTS["1"].state, on: false } }),
      });
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [{ success: {} }] });

      await connector.execute({ type: "toggle", deviceId: ID1, params: {} });
      const putCall = mockFetch.mock.calls.find(
        (c) => c[1]?.method === "PUT" && c[0].includes("/lights/1/state"),
      );
      const body = JSON.parse(putCall![1].body);
      expect(body.on).toBe(true);
    });

    it("does not PUT a toggle if discovery reassigned the index while reading state", async () => {
      const finishRead = deferNextHueResponse();
      const toggle = connector.execute({ type: "toggle", deviceId: ID1, params: {} });
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ "1": MOCK_LIGHTS["3"] }) });
      await connector.discoverDevices();
      finishRead(MOCK_LIGHTS["1"]);
      await expect(toggle).rejects.toThrow(/changed/i);
      expect(mockFetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
    });

    it("does not toggle a different uniqueid returned by the bridge", async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => MOCK_LIGHTS["3"] });
      await expect(connector.execute({ type: "toggle", deviceId: ID1, params: {} }))
        .rejects.toThrow(/changed/i);
      expect(mockFetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
    });

    it("refuses to toggle a previously identified light if its identity disappears", async () => {
      const replacement = { ...MOCK_LIGHTS["3"], uniqueid: undefined };
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => replacement });
      await expect(connector.execute({ type: "toggle", deviceId: ID1, params: {} }))
        .rejects.toThrow(/changed/i);
      expect(mockFetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
    });

    it("can still toggle a light discovered and read without a uniqueid", async () => {
      const legacy = { ...MOCK_LIGHTS["1"], uniqueid: undefined };
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ "1": legacy }) });
      const [light] = await connector.discoverDevices();
      expect(light.id).toBe("hue-light-1");
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => legacy });
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [{ success: {} }] });
      await connector.execute({ type: "toggle", deviceId: light.id, params: {} });
      expect(mockFetch).toHaveBeenLastCalledWith(
        expect.stringContaining("/lights/1/state"),
        expect.objectContaining({ method: "PUT", body: JSON.stringify({ on: false }) }),
      );
    });

    it("refuses to toggle if the current on/off reading is missing", async () => {
      const malformed = { ...MOCK_LIGHTS["1"], state: {} };
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => malformed });
      await expect(connector.execute({ type: "toggle", deviceId: ID1, params: {} }))
        .rejects.toThrow(/state/i);
      expect(mockFetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
    });

    it("executes brightness action with clamping", async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [{ success: {} }] });
      await connector.execute({ type: "brightness", deviceId: ID1, params: { brightness: 300 } });
      const putCall = mockFetch.mock.calls[mockFetch.mock.calls.length - 1];
      const body = JSON.parse(putCall[1].body);
      expect(body.bri).toBe(254); // clamped to max
    });

    it("executes brightness action with zero", async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [{ success: {} }] });
      await connector.execute({ type: "brightness", deviceId: ID1, params: { brightness: -10 } });
      const putCall = mockFetch.mock.calls[mockFetch.mock.calls.length - 1];
      const body = JSON.parse(putCall[1].body);
      expect(body.bri).toBe(0); // clamped to min
    });

    it("throws when brightness is used on non-dimmable light", async () => {
      // hue-light-3 is "On/Off plug-in unit" which doesn't support brightness
      await expect(
        connector.execute({ type: "brightness", deviceId: ID3, params: { brightness: 100 } }),
      ).rejects.toThrow("does not support brightness");
    });

    it("executes color action", async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [{ success: {} }] });
      await connector.execute({ type: "color", deviceId: ID1, params: { hue: 30000, saturation: 200 } });
      const putCall = mockFetch.mock.calls[mockFetch.mock.calls.length - 1];
      const body = JSON.parse(putCall[1].body);
      expect(body.hue).toBeDefined();
      expect(body.sat).toBeDefined();
    });

    it("throws when color is used on non-color light", async () => {
      await expect(
        connector.execute({ type: "color", deviceId: ID2, params: { hue: 100, saturation: 100 } }),
      ).rejects.toThrow("does not support color");
    });

    it("executes color-temp action", async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [{ success: {} }] });
      await connector.execute({ type: "color-temp", deviceId: ID1, params: { ct: 300 } });
      const putCall = mockFetch.mock.calls[mockFetch.mock.calls.length - 1];
      const body = JSON.parse(putCall[1].body);
      expect(body.ct).toBeDefined();
    });

    it("throws when color-temp is used on non-ct light", async () => {
      await expect(
        connector.execute({ type: "color-temp", deviceId: ID3, params: { ct: 300 } }),
      ).rejects.toThrow("does not support color temperature");
    });

    it("executes rename action", async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [{ success: {} }] });
      await connector.execute({ type: "rename", deviceId: ID1, params: { name: "New Name" } });
      const putCall = mockFetch.mock.calls.find(
        (c) => c[1]?.method === "PUT" && c[0].includes("/lights/1") && !c[0].includes("/state"),
      );
      expect(putCall).toBeDefined();
      const body = JSON.parse(putCall![1].body);
      expect(body.name).toBe("New Name");
    });

    it("throws when rename has empty name", async () => {
      await expect(
        connector.execute({ type: "rename", deviceId: ID1, params: { name: "  " } }),
      ).rejects.toThrow("non-empty");
    });

    it("throws when rename API fails", async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500 });
      await expect(
        connector.execute({ type: "rename", deviceId: ID1, params: { name: "New" } }),
      ).rejects.toThrow("500");
    });

    it("executes delete action", async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [{ success: {} }] });
      await connector.execute({ type: "delete", deviceId: ID1, params: {} });
      const deleteCall = mockFetch.mock.calls.find(
        (c) => c[1]?.method === "DELETE",
      );
      expect(deleteCall).toBeDefined();
    });

    it("throws when delete API fails", async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 404 });
      await expect(
        connector.execute({ type: "delete", deviceId: ID1, params: {} }),
      ).rejects.toThrow("404");
    });

    it("throws for unsupported action type", async () => {
      await expect(
        connector.execute({ type: "unsupported", deviceId: ID1, params: {} }),
      ).rejects.toThrow("Unsupported action type");
    });

    it("throws for unknown device", async () => {
      await expect(
        connector.execute({ type: "toggle", deviceId: "hue-light-999", params: {} }),
      ).rejects.toThrow("Unknown Hue device");
    });

    it("throws when PUT state returns error", async () => {
      // toggle: GET state
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => MOCK_LIGHTS["1"],
      });
      // PUT state fails
      mockFetch.mockResolvedValueOnce({ ok: false, status: 503 });
      await expect(
        connector.execute({ type: "toggle", deviceId: ID1, params: {} }),
      ).rejects.toThrow("503");
    });

    it("treats a Hue application-level error inside HTTP 200 as command failure", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [{ error: { type: 201, description: "parameter not modifiable" } }],
      });
      await expect(
        connector.execute({ type: "brightness", deviceId: ID1, params: { brightness: 50 } }),
      ).rejects.toThrow("parameter not modifiable");
    });

    it("uses default brightness when param is missing", async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [{ success: {} }] });
      await connector.execute({ type: "brightness", deviceId: ID1, params: {} });
      const putCall = mockFetch.mock.calls[mockFetch.mock.calls.length - 1];
      const body = JSON.parse(putCall[1].body);
      expect(body.bri).toBe(254);
    });
  });

  describe("getHealthStatus", () => {
    it("returns disconnected before connect", () => {
      const health = connector.getHealthStatus();
      expect(health.status).toBe("disconnected");
    });

    it("returns connected status after connect", async () => {
      setupConnectedConnector();
      await connector.connect();
      const health = connector.getHealthStatus();
      expect(health.status).toBe("connected");
      expect(health.lastSeen).toBeGreaterThan(0);
    });

    it("does not include update fields when no updates available", async () => {
      setupConnectedConnector();
      await connector.connect();
      const health = connector.getHealthStatus();
      expect(health.updatesAvailable).toBeUndefined();
      expect(health.updateType).toBeUndefined();
    });
  });

  describe("searchForNewLights", () => {
    beforeEach(async () => {
      setupConnectedConnector();
      await connector.connect();
    });

    it("starts a Zigbee search and returns active state", async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [{ success: { "/lights": "Searching for new devices" } }] });
      const result = await connector.searchForNewLights();
      expect(result.active).toBe(true);
      expect(result.startedAt).toBeGreaterThan(0);
    });

    it("returns current state if search is already active", async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [{ success: {} }] });
      await connector.searchForNewLights();
      // Second call should return same state without new fetch
      const result = await connector.searchForNewLights();
      expect(result.active).toBe(true);
    });

    it("handles search start failure (HTTP error)", async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500 });
      const result = await connector.searchForNewLights();
      expect(result.active).toBe(false);
      expect(result.error).toContain("500");
    });

    it("handles search start failure (network error)", async () => {
      mockFetch.mockRejectedValueOnce(new Error("Network down"));
      const result = await connector.searchForNewLights();
      expect(result.active).toBe(false);
      expect(result.error).toContain("Network down");
    });
  });

  describe("getSearchStatus", () => {
    it("returns current search state", () => {
      const status = connector.getSearchStatus();
      expect(status.active).toBe(false);
      expect(status.startedAt).toBeNull();
      expect(status.newLights).toEqual([]);
      expect(status.error).toBeNull();
    });
  });

  describe("onConfigUpdate", () => {
    it.each([
      { patch: { bridgeIp: "192.168.1.200", apiKey: "new-key" }, expected: "192.168.1.200/api/new-key" },
      { patch: { bridgeIp: "10.0.0.1" }, expected: "10.0.0.1/api/test-api-key" },
    ])("uses the updated bridge and preserves omitted settings for $expected", async ({ patch, expected }) => {
      connector.onConfigUpdate(patch);
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => MOCK_LIGHTS });
      await connector.discoverDevices();
      expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([`https://${expected}/lights`]);
    });
  });

  describe("dispose", () => {
    it("cleans up all resources", async () => {
      setupConnectedConnector();
      await connector.connect();
      await connector.dispose();
      const health = connector.getHealthStatus();
      expect(health.status).toBe("disconnected");
      expect(health.lastSeen).toBe(0);
    });

    it("clears search poll timer", async () => {
      setupConnectedConnector();
      await connector.connect();
      // Start a search to create a timer
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [{ success: {} }] });
      await connector.searchForNewLights();
      await connector.dispose();
      const status = connector.getSearchStatus();
      expect(status.active).toBe(false);
    });
  });

  describe("getSetupSteps", () => {
    it("returns setup step descriptors", () => {
      const steps = connector.getSetupSteps();
      expect(steps.length).toBe(2);
      expect(steps[0].id).toBe("discover-bridges");
      expect(steps[1].id).toBe("press-button");
      expect(steps[1].fields).toBeDefined();
      expect(steps[1].fields!.length).toBeGreaterThan(0);
    });
  });

  describe("executeSetupStep", () => {
    it("discover-bridges returns bridges on success", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => [{ id: "bridge-1", internalipaddress: "192.168.1.50" }],
      });
      const result = await connector.executeSetupStep("discover-bridges", {});
      expect(result.success).toBe(true);
      expect(result.data?.bridgeIp).toBe("192.168.1.50");
      expect(result.data?.bridgeId).toBe("bridge-1");
    });

    it("discover-bridges handles multiple bridges", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => [
          { id: "bridge-1", internalipaddress: "192.168.1.50" },
          { id: "bridge-2", internalipaddress: "192.168.1.51" },
        ],
      });
      const result = await connector.executeSetupStep("discover-bridges", {});
      expect(result.success).toBe(true);
      expect(result.message).toContain("2 bridges");
    });

    it("discover-bridges returns failure when no bridges found", async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [] });
      const result = await connector.executeSetupStep("discover-bridges", {});
      expect(result.success).toBe(false);
      expect(result.message).toContain("No Hue bridges");
    });

    it("discover-bridges handles HTTP error", async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 503 });
      const result = await connector.executeSetupStep("discover-bridges", {});
      expect(result.success).toBe(false);
      expect(result.message).toContain("503");
    });

    it("discover-bridges handles network error", async () => {
      mockFetch.mockRejectedValueOnce(new Error("DNS failure"));
      const result = await connector.executeSetupStep("discover-bridges", {});
      expect(result.success).toBe(false);
      expect(result.message).toContain("DNS failure");
    });

    it("press-button pairs successfully", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => [{ success: { username: "generated-api-key" } }],
      });
      const result = await connector.executeSetupStep("press-button", { bridgeIp: "192.168.1.50", bridgeId: "001788FFFE123456" });
      expect(result.success).toBe(true);
      expect(String(mockFetch.mock.calls[mockFetch.mock.calls.length - 1]?.[0])).toBe("https://192.168.1.50/api");
      expect(result.data?.apiKey).toBe("generated-api-key");
      expect(result.complete).toBe(true);
    });

    it("uses the bridge id that matches a user-selected discovered bridge IP", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true, status: 200, json: async () => [{ success: { username: "new-key" } }],
      });
      const result = await connector.executeSetupStep("press-button", {
        bridgeIp: "192.168.1.60",
        bridgeId: "FIRST-BRIDGE",
        bridges: [
          { id: "FIRST-BRIDGE", internalipaddress: "192.168.1.50" },
          { id: "SECOND-BRIDGE", internalipaddress: "192.168.1.60" },
        ],
      });
      expect(result.success).toBe(true);
      expect(result.data).toEqual(expect.objectContaining({
        bridgeIp: "192.168.1.60",
        bridgeId: "SECOND-BRIDGE",
      }));
    });

    it("press-button reports a transport-level HTTP failure instead of parsing the body", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 502,
        json: async () => { throw new Error("should not be parsed"); },
      });
      const result = await connector.executeSetupStep("press-button", { bridgeIp: "192.168.1.50" });
      expect(result.success).toBe(false);
      expect(result.message).toContain("Pairing failed: HTTP 502");
    });

    it("press-button returns error when button not pressed (type 101)", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => [{ error: { type: 101, description: "link button not pressed" } }],
      });
      const result = await connector.executeSetupStep("press-button", { bridgeIp: "192.168.1.50" });
      expect(result.success).toBe(false);
      expect(result.message).toContain("Link button not pressed");
    });

    it("press-button returns error for other error types", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => [{ error: { type: 7, description: "invalid value" } }],
      });
      const result = await connector.executeSetupStep("press-button", { bridgeIp: "192.168.1.50" });
      expect(result.success).toBe(false);
      expect(result.message).toBe("invalid value");
    });

    it("press-button requires bridgeIp", async () => {
      const result = await connector.executeSetupStep("press-button", {});
      expect(result.success).toBe(false);
      expect(result.message).toContain("bridgeIp is required");
    });

    it("press-button handles unexpected response", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => [{}],
      });
      const result = await connector.executeSetupStep("press-button", { bridgeIp: "192.168.1.50" });
      expect(result.success).toBe(false);
      expect(result.message).toContain("Unexpected response");
    });

    it("press-button handles network error", async () => {
      mockFetch.mockRejectedValueOnce(new Error("Connection refused"));
      const result = await connector.executeSetupStep("press-button", { bridgeIp: "192.168.1.50" });
      expect(result.success).toBe(false);
      expect(result.message).toContain("Connection refused");
    });

    it("unknown step returns failure", async () => {
      const result = await connector.executeSetupStep("unknown-step", {});
      expect(result.success).toBe(false);
      expect(result.message).toContain("Unknown setup step");
    });
  });
});

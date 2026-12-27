// src/connectors/hue/hue-connector.ts — Philips Hue connector implementation

import type {
  Connector,
  ConnectorHealthStatus,
  DiscoveredDevice,
  SetupStepDescriptor,
  SetupStepResult,
  CapabilityDescriptor,
} from "../connector.interface.js";
import { DERIVED_FIELDS, type Action } from "../../core/types.js";
import logger from "../../logger.js";
import {
  mapTypeToCapabilities,
  extractDeviceState,
  clampHue,
  clampSaturation,
  clampCt,
} from "./capability-mapper.js";
import type { RawHueLight, CapabilitySet } from "./capability-mapper.js";
import { createHueLocalFetch, HUE_LOCAL_TIMEOUT_MS, type HueFetch, type HueHttpResponse } from "./hue-local-transport.js";

interface ZigbeeSearchState {
  active: boolean;
  startedAt: number | null;
  newLights: Array<{ id: string; name: string }>;
  error: string | null;
}

function idleSearch(): ZigbeeSearchState {
  return { active: false, startedAt: null, newLights: [], error: null };
}

interface HueDevice {
  index: string;
  capabilitySet: CapabilitySet;
  state: Record<string, unknown>;
}

/**
 * Build a stable, globally-unique Aeolus device id for a Hue light.
 *
 * Prefers the light's immutable `uniqueid` (Zigbee MAC + endpoint), sanitised
 * for use as an id. Falls back to the bridge-local index only when `uniqueid`
 * is absent (rare/old bridges), which is not globally unique — logged so it is
 * visible. See H7.
 */
export function hueDeviceId(uniqueId: string | undefined, index: string): string {
  if (uniqueId && uniqueId.trim() !== "") {
    const sanitised = uniqueId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    if (sanitised !== "") {
      return `hue-${sanitised}`;
    }
  }
  logger.warn(
    { index },
    "Hue light has no uniqueid — falling back to bridge-local index id, which is not unique across bridges",
  );
  return `hue-light-${index}`;
}

export class HueConnector implements Connector {
  private bridgeIp: string;
  private apiKey: string;
  private bridgeId: string;
  private readonly localFetch: HueFetch;
  private deviceMap = new Map<string, HueDevice>();
  private discoveryVersion = 0;
  private lastSuccessTimestamp = 0;
  private healthStatus: ConnectorHealthStatus = {
    status: "disconnected",
    lastSeen: 0,
  };
  private updatesAvailable = false;
  private updateType: "bridge" | "lights" | "both" | undefined = undefined;
  private searchState = idleSearch();
  private searchStart: Promise<ZigbeeSearchState> | null = null;
  private cancelSearchWait: (() => void) | null = null;
  private searchPollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(config: Record<string, unknown>, deps?: { localFetch?: HueFetch }) {
    this.bridgeIp = (config.bridgeIp as string) || "";
    this.apiKey = (config.apiKey as string) || "";
    this.bridgeId = (config.bridgeId as string) || "";
    this.localFetch = deps?.localFetch ?? createHueLocalFetch({
      getExpectedBridgeId: () => this.bridgeId || undefined,
      onObservedBridgeId: (bridgeId) => { this.bridgeId = bridgeId; },
    });
  }

  private get baseUrl(): string {
    return `https://${this.bridgeIp}/api/${this.apiKey}`;
  }

  private async readHueResponse<T>(response: HueHttpResponse, operation: string): Promise<T> {
    if (!response.ok) {
      throw new Error(`Hue API returned ${response.status} on ${operation}`);
    }
    const body = await response.json();
    if (Array.isArray(body)) {
      const errorEntry = body.find((entry) => {
        if (!entry || typeof entry !== "object") return false;
        return "error" in (entry as Record<string, unknown>);
      }) as { error?: { type?: number; description?: string } } | undefined;
      if (errorEntry?.error) {
        const suffix = errorEntry.error.type !== undefined ? ` (type ${errorEntry.error.type})` : "";
        throw new Error(`Hue API rejected ${operation}${suffix}: ${errorEntry.error.description ?? "unknown error"}`);
      }
    }
    return body as T;
  }

  private async assertHueActionSuccess(response: HueHttpResponse, operation: string): Promise<void> {
    await this.readHueResponse<unknown>(response, operation);
  }

  async connect(): Promise<void> {
    logger.info({ bridgeIp: this.bridgeIp }, "Connecting to Hue bridge");
    const res = await this.localFetch(`${this.baseUrl}/lights`);
    try {
      await this.readHueResponse<unknown>(res, "connect");
    } catch (err) {
      const msg = (err as Error).message;
      this.healthStatus = {
        status: "disconnected",
        lastSeen: this.lastSuccessTimestamp,
        errorMessage: msg,
      };
      throw err;
    }
    this.lastSuccessTimestamp = Date.now();
    this.healthStatus = {
      status: "connected",
      lastSeen: this.lastSuccessTimestamp,
    };

    // Fetch firmware update status from bridge config
    await this.fetchFirmwareStatus();

    logger.info("Hue bridge connected");
  }

  private async fetchFirmwareStatus(): Promise<void> {
    try {
      const configRes = await this.localFetch(`${this.baseUrl}/config`);
      const config = await this.readHueResponse<Record<string, unknown>>(configRes, "firmware status");
      const swupdate2 = config.swupdate2 as
        | {
            state?: string;
            bridge?: { state?: string };
          }
        | undefined;

      if (!swupdate2) {
        this.updatesAvailable = false;
        this.updateType = undefined;
        return;
      }

      const overallState = swupdate2.state;
      const hasUpdates =
        overallState === "anyreadytoinstall" ||
        overallState === "allreadytoinstall";

      if (!hasUpdates) {
        this.updatesAvailable = false;
        this.updateType = undefined;
        return;
      }

      this.updatesAvailable = true;

      const bridgeReady =
        swupdate2.bridge?.state === "readytoinstall" ||
        swupdate2.bridge?.state === "anyreadytoinstall" ||
        swupdate2.bridge?.state === "allreadytoinstall";

      // If bridge is ready and overall is ready, we need to determine if it's bridge-only,
      // lights-only, or both. The overall state being ready means at least something is ready.
      // If bridge.state indicates readiness, bridge has updates.
      // If overall state is ready but bridge is not, it's device/light updates only.
      if (bridgeReady && overallState === "allreadytoinstall") {
        this.updateType = "both";
      } else if (bridgeReady) {
        this.updateType = "bridge";
      } else {
        this.updateType = "lights";
      }
    } catch {
      // Network error fetching config — non-critical
      this.updatesAvailable = false;
      this.updateType = undefined;
    }
  }

  async disconnect(): Promise<void> {
    this.cancelLightSearch();
    logger.info("Hue connector disconnected");
  }

  async discoverDevices(): Promise<DiscoveredDevice[]> {
    // Polls, post-search refreshes and renames can overlap. Only the latest
    // request may publish an inventory or change discovery health.
    const version = ++this.discoveryVersion;
    const next = new Map<string, HueDevice>();
    const devices: DiscoveredDevice[] = [];
    try {
      const res = await this.localFetch(`${this.baseUrl}/lights`);
      const lights = await this.readHueResponse<Record<string, RawHueLight>>(res, "discover lights");
      if (version !== this.discoveryVersion) {
        throw new Error("Hue discovery superseded");
      }
      if (!lights || typeof lights !== "object" || Array.isArray(lights)) {
        throw new Error("Invalid Hue lights inventory");
      }

      for (const [index, light] of Object.entries(lights)) {
        if (!light || typeof light.name !== "string" || typeof light.type !== "string" ||
            typeof light.state?.on !== "boolean") {
          throw new Error(`Invalid Hue light at index ${index}`);
        }
        const deviceId = hueDeviceId(light.uniqueid, index);
        const capabilitySet = mapTypeToCapabilities(light.type);
        const { state, derivedFields } = extractDeviceState(light, capabilitySet);
        next.set(deviceId, { index, capabilitySet, state });
        devices.push({
          id: deviceId,
          name: light.name,
          type: "light",
          capabilities: capabilitySet.capabilities,
          state,
          [DERIVED_FIELDS]: derivedFields,
          integration: "hue",
          lastSeen: Date.now(),
        });
      }
    } catch (err) {
      if (version !== this.discoveryVersion) throw err;
      const msg = (err as Error).message;
      this.healthStatus = {
        status: "disconnected",
        lastSeen: this.lastSuccessTimestamp,
        errorMessage: msg,
      };
      throw err;
    }

    // A bridge index can be reused. Replace all routes, capabilities and
    // cached states together, including when the inventory is empty.
    this.deviceMap = next;
    this.lastSuccessTimestamp = Date.now();
    this.healthStatus = {
      status: "connected",
      lastSeen: this.lastSuccessTimestamp,
    };

    logger.info({ count: devices.length }, "Discovered Hue lights");
    return devices;
  }

  async execute(action: Action): Promise<void> {
    const device = this.deviceMap.get(action.deviceId);
    if (!device) {
      throw new Error(`Unknown Hue device: ${action.deviceId}`);
    }

    const { index: lightIndex, capabilitySet, state: deviceState } = device;
    const url = `${this.baseUrl}/lights/${lightIndex}/state`;

    let body: Record<string, unknown>;

    switch (action.type) {
      case "toggle": {
        const stateRes = await this.localFetch(`${this.baseUrl}/lights/${lightIndex}`);
        const light = await this.readHueResponse<RawHueLight>(stateRes, "read light state");
        // The index may have been reassigned while the read was in flight.
        if (this.deviceMap.get(action.deviceId)?.index !== lightIndex ||
            hueDeviceId(light.uniqueid, lightIndex) !== action.deviceId) {
          throw new Error(`Hue light changed during toggle: ${action.deviceId}`);
        }
        if (typeof light.state?.on !== "boolean") {
          throw new Error("Invalid Hue light state during toggle");
        }
        body = { on: !light.state.on };
        break;
      }
      case "on": {
        // Explicit on/off — advertised by the on/off capability and now
        // implemented so the catalog is truthful (see H5).
        body = { on: true };
        break;
      }
      case "off": {
        body = { on: false };
        break;
      }
      case "brightness": {
        if (!capabilitySet.hasBrightness) {
          throw new Error(
            `Light '${action.deviceId}' does not support brightness (type: ${this.getLightType(action.deviceId)})`,
          );
        }
        // Canonical contract is brightness 0–100 (percentage). Translate to the
        // Hue-native 0–254 scale (pre-promotion-release-gates gate 4, Req 4.3).
        const pct = Number(action.params.brightness ?? 100);
        const bri = Math.round(Math.min(100, Math.max(0, pct)) / 100 * 254);
        body = { bri };
        break;
      }
      case "color": {
        if (!capabilitySet.hasColor) {
          throw new Error(
            `Light '${action.deviceId}' does not support color (type: ${this.getLightType(action.deviceId)})`,
          );
        }
        const hue = clampHue(Number(action.params.hue ?? 0));
        const sat = clampSaturation(Number(action.params.saturation ?? 0));
        body = { hue, sat };
        break;
      }
      case "color-temp": {
        if (!capabilitySet.hasColorTemp) {
          throw new Error(
            `Light '${action.deviceId}' does not support color temperature (type: ${this.getLightType(action.deviceId)})`,
          );
        }
        const ctMin = (deviceState.ctMin as number) ?? 153;
        const ctMax = (deviceState.ctMax as number) ?? 500;
        const ct = clampCt(Number(action.params.ct ?? ctMin), ctMin, ctMax);
        body = { ct };
        break;
      }
      case "rename": {
        const newName = String(action.params.name ?? "").trim();
        if (!newName) {
          throw new Error("Rename requires a non-empty 'name' parameter");
        }
        const renameRes = await this.localFetch(`${this.baseUrl}/lights/${lightIndex}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: newName }),
        });
        await this.assertHueActionSuccess(renameRes, "rename");
        this.lastSuccessTimestamp = Date.now();
        this.healthStatus = { status: "connected", lastSeen: this.lastSuccessTimestamp };
        logger.info({ deviceId: action.deviceId, newName }, "Hue light renamed");
        return; // Early return — rename doesn't use /state endpoint
      }
      case "delete": {
        const deleteRes = await this.localFetch(`${this.baseUrl}/lights/${lightIndex}`, {
          method: "DELETE",
        });
        await this.assertHueActionSuccess(deleteRes, "delete");
        if (this.deviceMap.get(action.deviceId)?.index === lightIndex) {
          this.discoveryVersion++;
          this.deviceMap.delete(action.deviceId);
        }
        this.lastSuccessTimestamp = Date.now();
        this.healthStatus = { status: "connected", lastSeen: this.lastSuccessTimestamp };
        logger.info({ deviceId: action.deviceId }, "Hue light deleted from bridge");
        return; // Early return — delete doesn't use /state endpoint
      }
      default:
        throw new Error(`Unsupported action type: ${action.type}`);
    }

    const res = await this.localFetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    await this.assertHueActionSuccess(res, action.type);

    this.lastSuccessTimestamp = Date.now();
    this.healthStatus = {
      status: "connected",
      lastSeen: this.lastSuccessTimestamp,
    };

    logger.info(
      { deviceId: action.deviceId, action: action.type },
      "Hue action executed",
    );
  }

  private getLightType(deviceId: string): string {
    const state = this.deviceMap.get(deviceId)?.state;
    return (state?.lightType as string) ?? "unknown";
  }

  /**
   * Explicit per-device action catalog (see H5). Built from the device's
   * discovered `CapabilitySet` plus the bridge-management actions the connector
   * implements. This makes the connector the source of truth and avoids the
   * generic `CAPABILITY_ACTION_MAP` fallback, which is keyed `color-temp` while
   * Hue advertises the `color-temperature` capability (so `color-temp` was
   * being rejected before it reached `execute()`), and which has no
   * `rename`/`delete` entries.
   *
   * An action is advertised if and only if `execute()` implements it for the
   * device's capability set.
   */
  getActionCatalog(deviceId: string): CapabilityDescriptor[] | undefined {
    const capabilitySet = this.deviceMap.get(deviceId)?.capabilitySet;
    if (!capabilitySet) {
      return undefined;
    }

    const descriptors: CapabilityDescriptor[] = [
      { type: "toggle", label: "Toggle", description: "Toggle the light on or off", params: {} },
      { type: "on", label: "Turn On", description: "Turn the light on", params: {} },
      { type: "off", label: "Turn Off", description: "Turn the light off", params: {} },
    ];

    if (capabilitySet.hasBrightness) {
      descriptors.push({
        type: "brightness",
        label: "Set Brightness",
        description: "Set brightness level as a percentage (0–100)",
        params: {
          type: "object",
          required: ["brightness"],
          properties: {
            brightness: { type: "number", minimum: 0, maximum: 100 },
          },
        },
      });
    }

    if (capabilitySet.hasColor) {
      descriptors.push({
        type: "color",
        label: "Set Color",
        description: "Set hue and saturation",
        params: {
          type: "object",
          required: ["hue", "saturation"],
          properties: {
            hue: { type: "number", minimum: 0, maximum: 65535 },
            saturation: { type: "number", minimum: 0, maximum: 254 },
          },
        },
      });
    }

    if (capabilitySet.hasColorTemp) {
      descriptors.push({
        type: "color-temp",
        label: "Set Color Temperature",
        description: "Set color temperature in mireds",
        params: {
          type: "object",
          required: ["ct"],
          properties: {
            ct: { type: "number" },
          },
        },
      });
    }

    // Bridge-management actions the connector always implements.
    descriptors.push(
      {
        type: "rename",
        label: "Rename",
        description: "Rename the light on the bridge",
        params: {
          type: "object",
          required: ["name"],
          properties: { name: { type: "string" } },
        },
      },
      {
        type: "delete",
        label: "Delete",
        description: "Remove the light from the bridge",
        params: {},
      },
    );

    return descriptors;
  }

  getHealthStatus(): ConnectorHealthStatus & {
    updatesAvailable?: boolean;
    updateType?: "bridge" | "lights" | "both";
  } {
    return {
      ...this.healthStatus,
      ...(this.updatesAvailable
        ? { updatesAvailable: true, updateType: this.updateType }
        : {}),
    };
  }

  // The socket timeout measures inactivity. Also bound the full response,
  // including its body, so neither start nor refresh can hold a scan open.
  private async waitForSearchRequest(request: Promise<unknown>, timeoutMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Hue bridge request timed out")), timeoutMs);
      this.cancelSearchWait = () => reject(new Error("Hue light search cancelled"));
    });
    const cancel = this.cancelSearchWait;
    try {
      await Promise.race([request, timeout]);
    } finally {
      clearTimeout(timer);
      if (this.cancelSearchWait === cancel) this.cancelSearchWait = null;
    }
  }

  private cancelLightSearch(): void {
    this.cancelSearchWait?.();
    this.cancelSearchWait = null;
    if (this.searchPollTimer) clearInterval(this.searchPollTimer);
    this.searchPollTimer = null;
    this.searchStart = null;
    this.searchState = idleSearch();
    this.discoveryVersion++; // Invalidate a post-scan inventory read already in flight.
  }

  async searchForNewLights(): Promise<ZigbeeSearchState> {
    if (this.searchState.active) return this.getSearchStatus();
    if (this.searchStart) return this.searchStart;

    // Share the POST and keep the last result visible until the bridge replies.
    const pending = this.startLightSearch();
    this.searchStart = pending;
    try {
      return await pending;
    } finally {
      if (this.searchStart === pending) this.searchStart = null;
    }
  }

  private async startLightSearch(): Promise<ZigbeeSearchState> {
    const previous = this.searchState;
    const search = idleSearch();
    try {
      const start = this.localFetch(`${this.baseUrl}/lights`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }).then((res) => this.assertHueActionSuccess(res, "light search"));
      // Legacy bridges may need the initial handshake, TLS probe and pinned request.
      await this.waitForSearchRequest(start, 3 * HUE_LOCAL_TIMEOUT_MS);
    } catch (err) {
      search.error = `Could not start light search: ${err instanceof Error ? err.message : "unknown error"}`;
    }

    // A disconnect or bridge change replaces the state, invalidating this POST.
    if (this.searchState !== previous) return search;
    this.searchState = search;
    if (search.error) return { ...search };
    search.active = true;
    search.startedAt = Date.now();
    const deadline = search.startedAt + 40_000;
    let polling = false;

    const finish = async () => {
      if (this.searchPollTimer !== timer) return;
      clearInterval(timer);
      this.searchPollTimer = null;
      const refresh = this.discoverDevices();
      const version = this.discoveryVersion;
      try {
        await this.waitForSearchRequest(refresh, HUE_LOCAL_TIMEOUT_MS);
      } catch (err) {
        // Retire this inventory read without cancelling a newer discovery.
        if (this.discoveryVersion === version) this.discoveryVersion++;
        logger.warn({ error: err instanceof Error ? err.message : "unknown error" }, "Error refreshing devices after search");
      }
      search.active = false;
    };

    const poll = async () => {
      polling = true;
      try {
        const res = await this.localFetch(`${this.baseUrl}/lights/new`);
        if (res.ok) {
          const data = await this.readHueResponse<Record<string, unknown>>(res, "poll light search");
          if (this.searchPollTimer !== timer) return;
          const newLights: ZigbeeSearchState["newLights"] = [];
          for (const [id, value] of Object.entries(data)) {
            if (id === "lastscan" || !value || typeof value !== "object") continue;
            const light = value as { name?: string };
            newLights.push({ id, name: light.name ?? `Light ${id}` });
          }
          search.newLights = newLights;
          if (data.lastscan === "active" && Date.now() < deadline) return;
        }
      } catch (err) {
        if (this.searchPollTimer !== timer) return;
        logger.warn({ error: err instanceof Error ? err.message : "unknown error" }, "Error polling for new lights");
        if (Date.now() < deadline) return;
      } finally {
        polling = false;
      }
      await finish();
    };

    // Keep the final 40s check when idle. If an earlier poll is still
    // outstanding then, retire it and refresh without sending another poll.
    const timer = setInterval(() => {
      if (!polling) void poll();
      else if (Date.now() >= deadline) void finish();
    }, 5000);
    this.searchPollTimer = timer;
    return { ...search };
  }

  getSearchStatus(): ZigbeeSearchState {
    return { ...this.searchState };
  }

  onConfigUpdate(config: Record<string, unknown>): void {
    if ((config.bridgeIp !== undefined && config.bridgeIp !== this.bridgeIp) ||
        (config.apiKey !== undefined && config.apiKey !== this.apiKey) ||
        (config.bridgeId !== undefined && config.bridgeId !== this.bridgeId)) {
      this.cancelLightSearch();
    }
    if (config.bridgeIp !== undefined) {
      this.bridgeIp = config.bridgeIp as string;
    }
    if (config.apiKey !== undefined) {
      this.apiKey = config.apiKey as string;
    }
    if (config.bridgeId !== undefined) {
      this.bridgeId = config.bridgeId as string;
    }
    logger.info("Hue connector config updated");
  }

  async dispose(): Promise<void> {
    this.cancelLightSearch();
    this.deviceMap.clear();
    this.lastSuccessTimestamp = 0;
    this.healthStatus = { status: "disconnected", lastSeen: 0 };
    this.updatesAvailable = false;
    this.updateType = undefined;
    logger.info("Hue connector disposed");
  }

  getSetupSteps(): SetupStepDescriptor[] {
    return [
      {
        id: "discover-bridges",
        title: "Discover Bridges",
        description:
          "Search the local network for Philips Hue bridges using the Meethue discovery service.\n\n" +
          "**Prerequisites:**\n" +
          "• A Philips Hue bridge powered on and connected to the same LAN\n" +
          "• New lights powered on and within Zigbee range of the bridge\n" +
          "• The bridge must be reachable from the device running Aeolus (same subnet or routable)\n\n" +
          "**What Aeolus handles:**\n" +
          "• Discovers the bridge automatically on the local network\n" +
          "• Pairs with the bridge via the link button (no Hue app needed)\n" +
          "• Searches for and pairs new unpaired lights via Zigbee scan (no Hue app needed)\n" +
          "• Controls all lights on the bridge (toggle, brightness, color, color temperature)\n" +
          "• Polls for state changes every 60 seconds\n\n" +
          "**What Aeolus does NOT handle:**\n" +
          "• Factory-resetting a light paired to a different bridge (requires the Hue app or a Zigbee touchlink reset device)\n" +
          "• Firmware updates to lights or the bridge (use the Hue app)\n" +
          "• Creating or editing Hue Entertainment zones (use the Hue app)",
      },
      {
        id: "press-button",
        title: "Pair Bridge",
        description:
          "Press the large round link button on top of your Hue bridge. Aeolus checks automatically. If the 30-second window expires, press the button again and select Retry.",
        fields: [
          {
            id: "bridgeIp",
            label: "Bridge IP",
            type: "text",
            required: true,
            placeholder: "192.168.1.100",
            helpText: "Auto-filled from discovery. Change only if you have multiple bridges.",
          },
        ],
      },
    ];
  }

  async executeSetupStep(
    stepId: string,
    params: Record<string, unknown>,
  ): Promise<SetupStepResult> {
    switch (stepId) {
      case "discover-bridges":
        return this.discoverBridges();
      case "press-button":
        return this.pairBridge(params);
      default:
        return {
          success: false,
          message: `Unknown setup step: ${stepId}`,
        };
    }
  }

  private async discoverBridges(): Promise<SetupStepResult> {
    try {
      const res = await fetch("https://discovery.meethue.com/");
      if (!res.ok) {
        return {
          success: false,
          message: `Bridge discovery failed: HTTP ${res.status}`,
        };
      }
      const bridges = (await res.json()) as Array<{ id: string; internalipaddress: string }>;
      logger.info(
        { count: bridges.length },
        "Hue bridges discovered",
      );

      if (bridges.length === 0) {
        return {
          success: false,
          message: "No Hue bridges found on your network. Make sure the bridge is powered on and connected.",
        };
      }

      // Auto-select the first bridge IP so step 2 is pre-filled
      const firstBridgeIp = bridges[0].internalipaddress;
      const firstBridgeId = bridges[0].id;

      return {
        success: true,
        message: bridges.length === 1
          ? `Found your bridge at ${firstBridgeIp}. Press the link button on this bridge.`
          : `Found ${bridges.length} bridges. Pairing with ${firstBridgeIp}. Press the link button on that bridge.`,
        data: { bridges, bridgeIp: firstBridgeIp, bridgeId: firstBridgeId },
      };
    } catch (err) {
      return {
        success: false,
        message: `Bridge discovery failed: ${(err as Error).message}`,
      };
    }
  }

  private async pairBridge(
    params: Record<string, unknown>,
  ): Promise<SetupStepResult> {
    const bridgeIp = params.bridgeIp as string;
    const discoveredBridges = Array.isArray(params.bridges)
      ? params.bridges as Array<{ id?: string; internalipaddress?: string }>
      : [];
    const selectedDiscoveredBridge = discoveredBridges.find(
      (bridge) => bridge.internalipaddress === bridgeIp,
    );
    const bridgeId = selectedDiscoveredBridge?.id
      ?? (params.bridgeId as string | undefined)
      ?? this.bridgeId;
    if (!bridgeIp) {
      return { success: false, message: "bridgeIp is required" };
    }

    try {
      if (bridgeId) this.bridgeId = bridgeId;
      // Pairing is also local bridge traffic and must use TLS on current Hue firmware.
      // The transport is not bound to the configured IP; it validates the selected
      // bridge's certificate identity for whatever HTTPS URL this setup step uses.
      const res = await this.localFetch(`https://${bridgeIp}/api`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ devicetype: "aeolus#dashboard" }),
      });

      if (!res.ok) {
        return { success: false, message: `Pairing failed: HTTP ${res.status}` };
      }

      const result = (await res.json()) as Record<string, unknown>[];

      if (Array.isArray(result) && result[0]) {
        const first = result[0] as Record<string, unknown>;

        if (first.success) {
          const success = first.success as { username: string };
          logger.info({ bridgeIp }, "Hue bridge paired successfully");
          return {
            success: true,
            message: "Bridge paired successfully",
            data: { apiKey: success.username, bridgeIp, bridgeId: this.bridgeId || bridgeId },
            complete: true,
          };
        }

        if (first.error) {
          const error = first.error as { type: number; description: string };
          // Type 101 = link button not pressed
          if (error.type === 101) {
            return {
              success: false,
              message: "Link button not pressed. Press the button on the bridge within the pairing window.",
            };
          }
          return { success: false, message: error.description };
        }
      }

      return { success: false, message: "Unexpected response from bridge" };
    } catch (err) {
      return {
        success: false,
        message: `Pairing failed: ${(err as Error).message}`,
      };
    }
  }
}

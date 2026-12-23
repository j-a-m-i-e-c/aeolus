import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import tplink, { type Client, type PlugChild, type PlugSysinfo } from "tplink-smarthome-api";
import { KasaConnector } from "./kasa-connector.js";

// Exercise the pinned SDK's real child identity, aliases, relay cache and command
// receiver. Only discovery I/O and the final send are replaced.
describe("Kasa multi-outlet discovery", () => {
  let connector: KasaConnector;
  let children: PlugChild[];
  const send = vi.fn().mockResolvedValue({});

  beforeEach(async () => {
    vi.useFakeTimers();
    children = [
      { id: "00", alias: "First", state: 1 },
      { id: "01", alias: "Second", state: 0 },
    ];
    vi.spyOn(tplink.Client.prototype, "startDiscovery").mockImplementation(function (this: Client, options) {
      const sysInfo = {
        alias: "Strip", deviceId: "D001", model: "HS107", sw_ver: "1", hw_ver: "1",
        type: "IOT.SMARTPLUGSWITCH", mac: "000000000001", feature: "TIM",
        children: structuredClone(children),
      } as PlugSysinfo;
      // Inject the reply where the SDK normally accepts a discovery packet.
      this["createOrUpdateDeviceFromSysInfo"]({
        sysInfo, host: "fixture", breakoutChildren: options?.breakoutChildren ?? true,
      });
      return this;
    });
    vi.spyOn(tplink.Plug.prototype, "sendCommand").mockImplementation(send);
    connector = new KasaConnector({ discoveryTimeout: 10 });
    await connector.connect();
  });

  afterEach(async () => {
    await connector.dispose();
    vi.restoreAllMocks();
    send.mockClear();
    vi.useRealTimers();
  });

  async function scan() {
    const result = connector.discoverDevices();
    await vi.advanceTimersByTimeAsync(10);
    return result;
  }

  it("pairs each displayed outlet with its own relay for on, off and toggle", async () => {
    const devices = await scan();
    expect(devices.map(d => [d.id, d.name, d.state.on])).toEqual([
      ["kasa-d00100", "First", true],
      ["kasa-d00101", "Second", false],
    ]);
    for (const [deviceId, type] of [
      ["kasa-d00100", "toggle"], ["kasa-d00101", "toggle"],
      ["kasa-d00100", "on"], ["kasa-d00101", "off"],
    ]) {
      await connector.execute({ deviceId, type, params: {} });
    }
    expect(send.mock.calls.map(([body, child]) => [child, JSON.parse(body).system.set_relay_state.state]))
      .toEqual([["D00100", 0], ["D00101", 1], ["D00100", 1], ["D00101", 0]]);
  });

  it("keeps the original target after reordering and renaming the children", async () => {
    const [first] = await scan();
    children[0] = { id: "D00100", alias: "Renamed", state: 0 };
    children.reverse();
    const next = await scan();
    expect(next).toHaveLength(2);
    expect(next.find(d => d.id === first.id)).toMatchObject({ name: "Renamed", state: { on: false } });
    await connector.execute({ deviceId: first.id, type: "on", params: {} });
    expect(send.mock.calls[0][1]).toBe("D00100");
  });

  it("finds the same outlet after a missed scan and a fresh client connection", async () => {
    const [, second] = await scan();
    vi.mocked(tplink.Client.prototype.startDiscovery).mockImplementationOnce(function (this: Client) { return this; });
    expect(await scan()).toEqual([]);
    expect(connector.getHealthStatus().status).toBe("degraded");
    await connector.dispose();
    await connector.connect();
    children.reverse();
    const [rediscovered] = await scan();
    expect(rediscovered).toMatchObject({ id: second.id, name: second.name, state: { on: false } });
    await connector.execute({ deviceId: second.id, type: "toggle", params: {} });
    expect(send.mock.calls[0][1]).toBe("D00101");
  });

  it("never sends a legacy parent command to an arbitrary outlet", async () => {
    await scan();
    expect(connector.getActionCatalog("kasa-d001")).toEqual([]);
    await expect(connector.execute({ deviceId: "kasa-d001", type: "on", params: {} })).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it("retires a previously cached parent and ignores subsequent incomplete replies", async () => {
    const outlets = children;
    children = [];
    expect((await scan())[0].id).toBe("kasa-d001");
    children = outlets;
    expect(await scan()).toHaveLength(2);
    children = [];
    expect(await scan()).toEqual([]);
    await expect(connector.execute({ deviceId: "kasa-d001", type: "on", params: {} })).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it("does not invent zero energy readings from an empty meter cache", async () => {
    const [first] = await scan();
    expect(first.state).toEqual({ on: true, online: true });
  });
});

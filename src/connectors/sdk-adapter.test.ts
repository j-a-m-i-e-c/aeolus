import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { example } from "../../examples/polling-connector/index.js";
import { checkPollingFixture } from "../connector-sdk/testing.js";
import type { Reading } from "../connector-sdk/index.js";
import { DEVICE_STATE_CHANGE } from "../core/event-bus.js";
import type { Device, NormalizedEvent } from "../core/types.js";
import type { ConnectorRecord } from "./connector.interface.js";
import { ConnectorManager } from "./connector-manager.js";
import { PASSWORD_MASK, redactConfig } from "./connector-config.js";
import { adaptPollingConnector } from "./sdk-adapter.js";

vi.mock("../logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const config = { name: "Lamp", token: "simulated" };
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("private polling SDK", () => {
  it("checks the simulated author fixture and detects ignored cancellation", async () => {
    const fixture = example(vi.fn());
    await checkPollingFixture(fixture, config);
    const dispose = vi.fn();
    await expect(checkPollingFixture({
      ...fixture,
      create: ctx => ({ ...fixture.create(ctx), discover: async () => [], dispose }),
    }, config)).rejects.toThrow("ignored cancellation");
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("restores two owners, routes once, and never emits a synthetic observation", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const mod = adaptPollingConnector(example(send));
    const records = new Map<string, ConnectorRecord>();
    const store = {
      save: (r: ConnectorRecord) => records.set(r.id, structuredClone(r)),
      loadEnabled: () => [...records.values()], disable: (id: string) => records.delete(id),
    };
    const devices = new Map<string, Device>();
    const registry = {
      getAll: () => [...devices.values()], getById: (id: string) => devices.get(id),
      remove: (id: string) => devices.delete(id),
    };
    const bus = new EventEmitter();
    const observe = vi.fn((e: NormalizedEvent) => {
      devices.set(e.deviceId, {
        id: e.deviceId, type: e.deviceType, name: e.name!, state: e.state,
        integration: e.integration!, capabilities: e.capabilities!, lastSeen: e.timestamp,
        connectorInstanceId: e.connectorInstanceId,
      });
    });
    bus.on(DEVICE_STATE_CHANGE, observe);
    const boot = () => new ConnectorManager({ getModule: () => mod } as never,
      store as never, registry as never, bus);
    const first = boot();
    await expect(first.enable("example", { ...config, token: 12 })).rejects.toThrow();
    const a = await first.enable("example", config);
    const b = await first.enable("example", config);
    expect(devices.size).toBe(4);
    const ids = [...devices.keys()].sort();
    await first.disposeAll();
    expect(vi.getTimerCount()).toBe(0);
    devices.clear();
    const host = boot();
    await host.restoreFromStore();
    expect([...devices.keys()].sort()).toEqual(ids);
    const idFor = (owner: string, type: string) => [...devices.values()]
      .find(d => d.connectorInstanceId === owner && d.type === type)!.id;
    const plug = idFor(a, "plug");
    const meter = idFor(a, "sensor");
    const other = idFor(b, "plug");
    expect(host.getActionCatalog(plug).map(d => d.type)).toEqual(["on", "off"]);
    expect(host.getActionCatalog(meter)).toEqual([]);
    expect(host.getAcknowledgementCapability(plug)).toBeUndefined();
    observe.mockClear();
    const command = { deviceId: plug, type: "on", params: {} };
    for (const action of [
      { ...command, type: "toggle" }, { ...command, params: { on: true } },
      { ...command, deviceId: other },
    ]) expect((await host.executeAction(plug, action)).success).toBe(false);
    expect((await host.executeAction(meter, { ...command, deviceId: meter })).success).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(await host.executeAction(plug, command)).toEqual({ success: true });
    expect(send).toHaveBeenCalledWith(a, "on");
    send.mockRejectedValueOnce(new Error("timeout"));
    expect((await host.executeAction(plug, command)).success).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
    expect(observe).not.toHaveBeenCalled();

    await host.updateConfig(a, { name: "Desk", token: PASSWORD_MASK });
    expect(host.getActionCatalog(plug)).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(devices.get(plug)?.name).toBe("Desk");
    expect(records.get(a)?.config.token).toBe(config.token);
    expect(redactConfig(records.get(a)!.config, mod).token).toBe(PASSWORD_MASK);
    await host.disable(a);
    expect([...devices.keys()]).toEqual([idFor(b, "sensor"), other]);
    expect(vi.getTimerCount()).toBe(1);
    await host.disposeAll();
    expect(vi.getTimerCount()).toBe(0);
    expect(bus.listenerCount(DEVICE_STATE_CHANGE)).toBe(1);
  });

  it.each(["update", "disconnect", "dispose"] as const)("rejects late results after %s", async operation => {
    const fixture = example(vi.fn());
    const session = fixture.create({ instanceId: "a:b", config });
    const connector = adaptPollingConnector({ ...fixture, create: () => session })
      .createConnector(config, { instanceId: "a:b" });
    await connector.connect();
    const readings = await session.discover(new AbortController().signal);
    const [, plug] = await connector.discoverDevices();
    expect(plug.id).toBe("sdk:example:a%3Ab:plug%3A1");
    let finish!: (value: readonly Reading[]) => void;
    const late = new Promise<readonly Reading[]>(resolve => { finish = resolve; });
    const discover = vi.spyOn(session, "discover").mockReturnValueOnce(late);
    const pending = connector.discoverDevices();
    if (operation === "update") connector.onConfigUpdate(config);
    else await connector[operation]();
    expect(discover.mock.calls[0][0].aborted).toBe(true);
    finish(readings);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(connector.getActionCatalog!(plug.id)).toEqual([]);
    await connector.dispose();
  });

  it("fails closed on malformed snapshots and revokes vanished controls", async () => {
    const fixture = example(vi.fn());
    const session = fixture.create({ instanceId: "a", config });
    const mod = adaptPollingConnector({ ...fixture, create: () => session });
    expect(() => mod.createConnector(config)).toThrow("instance id");
    const connector = mod.createConnector(config, { instanceId: "a" });
    await connector.connect();
    const [, plug] = await connector.discoverDevices();
    const [, reading] = await session.discover(new AbortController().signal);
    const discover = vi.spyOn(session, "discover");
    for (const invalid of [[reading, reading], [{ ...reading, observedAt: 0 }],
      [{ ...reading, execute: undefined }], [{ ...reading, actions: ["delete"] }]]) {
      discover.mockResolvedValueOnce(invalid as Reading[]);
      await expect(connector.discoverDevices()).rejects.toThrow();
      expect(connector.getActionCatalog!(plug.id)).toEqual([]);
    }
    discover.mockResolvedValueOnce([{ ...reading, observedAt: 1 }]);
    expect((await connector.discoverDevices())[0].lastSeen).toBe(1);
    discover.mockResolvedValueOnce([]);
    await connector.discoverDevices();
    await expect(connector.execute({ deviceId: plug.id, type: "on", params: {} })).rejects.toThrow();
    await connector.dispose();
  });
});

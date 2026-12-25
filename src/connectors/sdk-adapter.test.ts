import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { checkPollingFixture } from "../connector-sdk/testing.js";
import type { Definition, Reading, SwitchAction } from "../connector-sdk/index.js";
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
let example: (send: (id: string, action: SwitchAction) => Promise<void>) => Definition;
let archive: Buffer;

// Exercise the compiled external project in every host test. Only the compiler
// is borrowed from the checkout. The consumer gets the SDK through npm.
beforeAll(() => {
  const root = resolve(import.meta.dirname, "../..");
  const load = createRequire(import.meta.url);
  const cli = load(join(root, "scripts/connector-sdk/npm-cli.mjs")).resolveNpmCli();
  function npm(cwd: string, ...args: string[]) {
    execFileSync(process.execPath, [cli, ...args], { cwd, stdio: "inherit" });
  }
  const workspace = mkdtempSync(join(tmpdir(), "aeolus-consumer-"));
  const consumer = join(workspace, "author");
  const host = join(workspace, "host");
  const install = ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
    "--no-save", "--package-lock=false"];
  try {
    mkdirSync(consumer);
    mkdirSync(host);
    for (const file of ["package.json", "tsconfig.json", "index.ts", "check.ts", "README.md"]) {
      copyFileSync(join(root, "examples/polling-connector", file), join(consumer, file));
    }
    const options = { cwd: consumer, stdio: "inherit" as const };
    execFileSync(process.execPath, [join(root, "scripts/connector-sdk/pack.mjs"), consumer], options);
    const compiler = dirname(load.resolve("typescript/package.json"));
    npm(consumer, ...install, "--include=dev", pathToFileURL(compiler).href);
    const sdk = join(consumer, "node_modules/@aeolus/connector-sdk");
    expect(readdirSync(sdk).sort()).toEqual(["dist", "package.json"]);
    expect(readdirSync(join(sdk, "dist")).sort()).toEqual([
      "index.d.ts", "index.js", "testing.d.ts", "testing.js",
    ]);
    npm(consumer, "run", "build");
    npm(consumer, "test");
    npm(consumer, "pack", "--offline", "--ignore-scripts", "--pack-destination", host);
    archive = readFileSync(join(host, "aeolus-example-polling-0.0.0.tgz"));
    rmSync(consumer, { recursive: true });

    // Load the installed connector by package name after deleting the author project.
    const manifest = join(host, "package.json");
    writeFileSync(manifest, JSON.stringify({ private: true, type: "module" }));
    npm(host, ...install, "./aeolus-example-polling-0.0.0.tgz");
    const hostLoad = createRequire(manifest);
    expect(readdirSync(join(host, "node_modules")).filter(name => !name.startsWith(".")))
      .toEqual(["aeolus-example-polling"]);
    example = hostLoad("aeolus-example-polling").example;
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}, 60_000);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("private polling SDK", () => {
  it("builds a pinned private registry shared with offline secrets tooling", async () => {
    const script = resolve(import.meta.dirname, "../../scripts/connector-sdk/verify-image.mjs");
    execFileSync(process.execPath, [script], { input: archive, timeout: 25_000 });
  }, 30_000);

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
      saveUpdate(r: ConnectorRecord, apply: () => void) { apply(); this.save(r); },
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

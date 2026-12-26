import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeviceRegistry } from "../core/device-registry.js";
import type { CommandService } from "./command-service.js";

// A failed native load and a refused allocation must both resolve with a
// failure before the script can read devices or issue commands.
async function attemptRun() {
  const { Sandbox } = await import("./sandbox.js");
  const commands: Pick<CommandService, "execute"> = { execute: vi.fn() };
  const registry: Pick<DeviceRegistry, "getAll"> = { getAll: vi.fn(() => []) };
  const sandbox = new Sandbox({
    commandService: commands as CommandService,
    deviceRegistry: registry as DeviceRegistry,
  });
  const result = await sandbox.execute(
    'automation({ actions: () => devices.action("pump", "on") });',
    { topic: "manual", deviceId: "", state: {}, timestamp: 1 },
    "rule-1",
  );
  expect(registry.getAll).not.toHaveBeenCalled();
  expect(commands.execute).not.toHaveBeenCalled();
  return result;
}

describe("automation sandbox startup", () => {
  afterEach(() => {
    vi.doUnmock("isolated-vm");
    vi.resetModules();
  });

  it("reports unavailable if the native addon cannot load", async () => {
    vi.doMock("isolated-vm", () => { throw new Error("Native binding missing"); });
    expect(await attemptRun()).toEqual({
      success: false, reason: "unavailable",
      error: "Sandbox execution unavailable — isolated-vm is not installed",
    });
  });

  it.each([
    { disposed: false, reason: "runtime" },
    { disposed: true, reason: "memory" },
  ])("keeps the context failure when cleanup also fails (disposed=$disposed)", async ({ disposed, reason }) => {
    const dispose = vi.fn(() => { throw new Error("cleanup failed"); });
    vi.doMock("isolated-vm", () => ({
      default: undefined,
      Isolate: class {
        isDisposed = disposed;
        createContext = vi.fn().mockRejectedValue(new Error("context unavailable"));
        dispose = dispose;
      },
    }));

    expect(await attemptRun()).toEqual({ success: false, reason, error: "context unavailable" });
    expect(dispose).toHaveBeenCalledOnce();
  });

  it.each(["unreadable", "non-string"])("reports a failed startup when the native diagnostic is %s", async kind => {
    const failure = Object.defineProperty(new Error(), "message", {
      get() {
        if (kind === "unreadable") throw new Error("private diagnostic");
        return { private: "diagnostic" };
      },
    });
    vi.doMock("isolated-vm", () => ({
      default: { Isolate: class { constructor() { throw failure; } } },
    }));
    expect(await attemptRun()).toEqual({
      success: false, reason: "runtime", error: "Sandbox error message unavailable",
    });
  });

  it("preserves a memory failure when construction fails before there is an isolate to dispose", async () => {
    vi.doMock("isolated-vm", () => ({
      default: {
        Isolate: class {
          constructor() {
            throw new RangeError("Array buffer allocation failed");
          }
        },
      },
    }));
    expect(await attemptRun()).toEqual({
      success: false, reason: "memory", error: "Array buffer allocation failed",
    });
  });
});

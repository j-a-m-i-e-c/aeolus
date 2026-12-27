import { describe, it, expect, vi } from "vitest";
import type { DeviceRegistry } from "../core/device-registry.js";
import type { ActionResult, Device } from "../core/types.js";
import { CommandResultCollector } from "./command-result-collector.js";
import type { CommandService } from "./command-service.js";
import { Sandbox, toPlainJson } from "./sandbox.js";

describe("toPlainJson", () => {
  it("preserves the plain report fields of an ActionResult", () => {
    const result = {
      success: false as const,
      error: "observation timed out",
      lifecycleState: "TIMED_OUT" as const,
      failureKind: "timeout",
      commandId: "cmd-1",
      correlationId: "corr-1",
    };
    expect(toPlainJson(result)).toEqual(result);
  });

  it("keeps booleans and nested data intact", () => {
    const result = { success: true, data: { on: true, brightness: 100, nested: { a: [1, 2] } } };
    expect(toPlainJson(result)).toEqual(result);
  });

  it("drops values ExternalCopy cannot clone rather than failing the transfer", () => {
    // A device handler's `data` is arbitrary; a function or symbol in it would make
    // ExternalCopy throw, which would reject inside the script instead of reporting
    // an outcome. Dropping them keeps the contract's report fields readable.
    expect(toPlainJson({ success: true, data: { fn: () => 1, sym: Symbol("s"), keep: 5 } }))
      .toStrictEqual({ success: true, data: { keep: 5 } });
  });

  it("survives a circular structure instead of throwing", () => {
    const circular: Record<string, unknown> = { success: false };
    circular.self = circular;
    expect(() => toPlainJson(circular)).not.toThrow();
    expect(toPlainJson(circular)).toBeNull();
  });

  it("normalises undefined to null so the transfer has a defined value", () => {
    expect(toPlainJson(undefined)).toBeNull();
  });
});

// Run the host callbacks registered by Sandbox.execute even without the native
// addon. A bare object would reach Logic as an opaque Reference. Mark copies so
// the test can distinguish them from bare results with the very same fields.
type ActionCallback = (target: string, action: string) => Promise<unknown>;
const runLogic = vi.fn<(refs: ReadonlyMap<string, ActionCallback>) => Promise<void>>();

vi.mock("isolated-vm", () => {
  class Reference {
    constructor(readonly invoke: ActionCallback) {}
  }
  return { default: {
    Reference,
    ExternalCopy: class {
      constructor(private readonly value: unknown) {}
      copyInto() { return { copied: structuredClone(this.value) }; }
    },
    Isolate: class {
      createContext() {
        const refs = new Map<string, ActionCallback>();
        return { global: {
          set(name: string, value: unknown) {
            if (value instanceof Reference) refs.set(name, value.invoke);
          },
          get: () => ({ apply: () => runLogic(refs), release() {} }),
        } };
      }
      compileScript() { return { run() {} }; }
      dispose() {}
    },
  } };
});

describe("sandbox command receipts", () => {
  it("copies single and bulk results to Logic and records originals in the issuing execution", async () => {
    const single = {
      success: false, commandId: "one", lifecycleState: "TIMED_OUT", error: "timeout",
      data: { keep: 5, fn: () => 1 },
    } satisfies ActionResult;
    const failed = { success: false, commandId: "two", error: "offline", data: { counter: 1n } };
    const sibling = { success: true, commandId: "three", data: { brightness: 42 } };
    let finishFirst!: () => void;
    const first = new Promise<ActionResult>(resolve => { finishFirst = () => resolve(single); });
    const execute = vi.fn<CommandService["execute"]>()
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce(failed)
      .mockResolvedValueOnce(sibling);
    const devices: Device[] = ["a", "b"].map(id => ({
      id, name: id, type: "light", capabilities: [], state: {}, integration: "test", lastSeen: 1,
    }));
    const commands: Pick<CommandService, "execute"> = { execute };
    const registry: Pick<DeviceRegistry, "getAll"> = { getAll: () => devices };
    const collector = new CommandResultCollector();
    const reserve = vi.spyOn(collector, "reserve");
    const sandbox = new Sandbox({
      commandService: commands as CommandService,
      deviceRegistry: registry as DeviceRegistry,
      collector,
    });

    // The native boundary loses the caller's AsyncLocalStorage. Give callbacks
    // a different active execution and settle the first command last.
    collector.open("owner");
    collector.open("other");
    let singleCopy: unknown, bulkCopy: unknown;
    runLogic.mockImplementationOnce(refs => collector.context.run("other", async () => {
      const pending = refs.get("__actionRef")!("a", "on");
      try {
        bulkCopy = await refs.get("__actionAllRef")!(JSON.stringify(["a", "b"]), "off");
      } finally {
        finishFirst();
      }
      singleCopy = await pending;
    }));

    const outcome = await collector.context.run("owner", () => sandbox.execute(
      "", { topic: "manual", deviceId: "", state: {}, timestamp: 1 }, "rule-1",
    ));
    expect(outcome).toEqual({ success: true });
    expect(singleCopy).toStrictEqual({ copied: { ...single, data: { keep: 5 } } });
    expect(bulkCopy).toStrictEqual({ copied: {
      total: 2, succeeded: 1, failed: 1,
      results: [
        { deviceId: "a", success: false, commandId: "two", error: "offline" },
        { deviceId: "b", ...sibling },
      ],
    } });

    expect(reserve.mock.calls).toEqual([["owner"], ["owner"], ["owner"]]);
    const receipts = collector.close("owner");
    expect(receipts).toHaveLength(3);
    for (const [index, result] of [single, failed, sibling].entries()) {
      expect(reserve.mock.invocationCallOrder[index]).toBeLessThan(execute.mock.invocationCallOrder[index]);
      expect(receipts[index]).toBe(result);
    }
    expect(single.data.fn).toBeTypeOf("function");
    expect(failed.data.counter).toBe(1n);
    expect(collector.close("other")).toEqual([]);
  });
});

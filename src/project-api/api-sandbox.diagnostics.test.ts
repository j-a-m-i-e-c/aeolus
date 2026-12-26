import { beforeEach, describe, expect, it, vi } from "vitest";
import { activeApiInvocations, invokeApiHandler } from "./api-sandbox.js";

// Simulate native allocation failures before a handler or state reader can run.
// Exercise the named-export shape of the binding as well as the default export
// covered by api-sandbox.construction.test.ts.
const native = vi.hoisted(() => ({
  allocate: vi.fn(),
  createContext: vi.fn(),
  dispose: vi.fn(),
}));
vi.mock("isolated-vm", () => ({
  default: undefined,
  Isolate: class {
    constructor() { native.allocate(); }
    isDisposed = false;
    createContext = native.createContext;
    dispose = native.dispose;
  },
}));

describe("Project API native errors", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  async function invoke() {
    const state = { get: vi.fn(), getAll: vi.fn() };
    const result = await invokeApiHandler("", "handle", { routeId: "r", params: {} }, state);
    expect(state.get).not.toHaveBeenCalled();
    expect(state.getAll).not.toHaveBeenCalled();
    expect(activeApiInvocations()).toBe(0);
    return result;
  }

  it("reports an unavailable isolate even if the allocation error cannot be read", async () => {
    const failure = Object.defineProperty(new Error(), "message", {
      get() { throw new Error("private diagnostic"); },
    });
    native.allocate.mockImplementationOnce(() => { throw failure; });
    expect(await invoke()).toMatchObject({
      ok: false, reason: "unavailable", detail: "Could not create the API sandbox: Sandbox error message unavailable",
    });
    expect(native.createContext).not.toHaveBeenCalled();
  });

  it("reads the native diagnostic once for both classification and reporting", async () => {
    const message = vi.fn().mockReturnValueOnce("Memory allocation failed").mockReturnValue("unrelated text");
    native.createContext.mockRejectedValueOnce(Object.defineProperty(new Error(), "message", { get: message }));
    expect(await invoke()).toMatchObject({ ok: false, reason: "memory", detail: "Memory allocation failed" });
    expect(message).toHaveBeenCalledOnce();
    expect(native.dispose).toHaveBeenCalledOnce();
  });

  it("returns a runtime failure when a malformed diagnostic and cleanup both fail", async () => {
    native.createContext.mockRejectedValueOnce(Object.defineProperty(new Error(), "message", { value: { private: true } }));
    native.dispose.mockImplementationOnce(() => { throw new Error("cleanup failed"); });
    expect(await invoke()).toMatchObject({ ok: false, reason: "runtime", detail: "Sandbox error message unavailable" });
    expect(native.dispose).toHaveBeenCalledOnce();
  });

  it("retains a plain string diagnostic when allocation fails", async () => {
    native.allocate.mockImplementationOnce(() => { throw "Allocation refused"; });
    expect(await invoke()).toMatchObject({
      ok: false, reason: "unavailable", detail: "Could not create the API sandbox: Allocation refused",
    });
  });
});

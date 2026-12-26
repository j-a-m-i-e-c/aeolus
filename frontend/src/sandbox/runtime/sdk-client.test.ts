// frontend/src/sandbox/runtime/sdk-client.test.ts — Unit tests for SDK client

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createSdkClient, type AeolusUiSdk } from "./sdk-client";
import { RPC_CHANNEL, type PropsPayload, type RpcResponse, type RpcEvent } from "../rpc-types";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function createFakePort() {
  const port = {
    postMessage: vi.fn(),
    onmessage: null as ((event: MessageEvent) => void) | null,
    onmessageerror: null,
    close: vi.fn(),
    start: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
  };
  return port as unknown as MessagePort & { onmessage: ((event: MessageEvent) => void) | null; postMessage: ReturnType<typeof vi.fn> };
}

function makeProps(overrides?: Partial<PropsPayload>): PropsPayload {
  return {
    entityType: "automation",
    ruleId: "rule-1",
    ruleName: "Test Rule",
    lastFired: null,
    enabled: true,
    devices: [],
    history: [],
    state: { temp: 22, mode: "cool" },
    ...overrides,
  };
}

function sendResponse(port: ReturnType<typeof createFakePort>, id: string, ok: boolean, result?: unknown, error?: { code: string; message: string }) {
  const response: RpcResponse = {
    channel: RPC_CHANNEL,
    kind: "response",
    id,
    ok,
    ...(ok ? { result } : { error: error as RpcResponse["error"] }),
  };
  port.onmessage?.({ data: response } as MessageEvent);
}

function sendStateEvent(port: ReturnType<typeof createFakePort>, key: string, value: unknown) {
  const event: RpcEvent = {
    channel: RPC_CHANNEL,
    kind: "event",
    event: "state",
    data: { key, value },
  };
  port.onmessage?.({ data: event } as MessageEvent);
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("createSdkClient", () => {
  let port: ReturnType<typeof createFakePort>;
  let sdk: AeolusUiSdk;

  beforeEach(() => {
    vi.useFakeTimers();
    port = createFakePort();
    sdk = createSdkClient(port as unknown as MessagePort, makeProps(), 100); // Short timeout for tests
  });

  afterEach(() => {
    sdk.dispose();
    vi.useRealTimers();
  });

  describe("read (synchronous from mirror)", () => {
    it("returns initial state values without sending a message", () => {
      expect(sdk.read("temp")).toBe(22);
      expect(sdk.read("mode")).toBe("cool");
      expect(port.postMessage).not.toHaveBeenCalled();
    });

    it("returns undefined for unknown keys", () => {
      expect(sdk.read("nonexistent")).toBeUndefined();
    });
  });

  describe("control (async, resolves after response)", () => {
    it("resolves with the command outcome the host reported", async () => {
      const promise = sdk.control("light-1", "toggle");

      // Extract the request id from the posted message
      const msg = port.postMessage.mock.calls[0][0];
      expect(msg.op).toBe("control");
      expect(msg.params.deviceId).toBe("light-1");
      expect(msg.params.actionType).toBe("toggle");

      // The result must reach the frame intact. This client used to await the
      // response and discard it, which is why a custom UI could not tell an accepted
      // command from a proven one — the whole point of the evidence ladder.
      const result = {
        success: true,
        commandId: "cmd-1",
        effectiveTier: "observed",
      };
      sendResponse(port, msg.id, true, result);
      await expect(promise).resolves.toEqual(result);
    });

    it("fails closed when the host reports success but sends no result", async () => {
      // A success response with no payload is a protocol violation. Resolving with
      // undefined would let a pane treat an unproven command as proven, so the client
      // reports a failure the UI can render instead.
      const promise = sdk.control("light-1", "toggle");
      const msg = port.postMessage.mock.calls[0][0];
      sendResponse(port, msg.id, true);
      await expect(promise).resolves.toEqual({
        success: false,
        error: "No result returned for control",
      });
    });

    it("rejects when host sends an error response", async () => {
      const promise = sdk.control("light-1", "toggle");
      const msg = port.postMessage.mock.calls[0][0];
      sendResponse(port, msg.id, false, undefined, { code: "OP_FAILED", message: "Device offline" });
      await expect(promise).rejects.toThrow("OP_FAILED: Device offline");
    });
  });

  it("correlates out-of-order replies while preserving event and device parameters", async () => {
    const fire = sdk.fire("set-level", { value: 0 });
    const control = sdk.control("light-1", "dim", { brightness: 0 });
    const [[event], [command]] = port.postMessage.mock.calls;
    expect(event).toMatchObject({ op: "fire", params: { eventName: "set-level", payload: { value: 0 } } });
    expect(command).toMatchObject({
      op: "control", params: { deviceId: "light-1", actionType: "dim", params: { brightness: 0 } },
    });
    expect(command.id).not.toBe(event.id);

    const result = { success: false, commandId: "cmd-1", failureKind: "timeout" };
    sendResponse(port, command.id, true, result);
    sendResponse(port, event.id, false);
    await expect(fire).rejects.toThrow("OP_FAILED: Operation failed");
    await expect(control).resolves.toEqual(result);
  });

  it("ignores late and wrong-channel success reports while a later command is pending", async () => {
    const first = sdk.control("light-1", "on");
    vi.advanceTimersByTime(101);
    await expect(first).rejects.toThrow("TIMEOUT");

    const next = sdk.control("light-1", "off");
    const [[expired], [current]] = port.postMessage.mock.calls;
    sendResponse(port, expired.id, true, { success: true });
    port.onmessage?.({ data: {
      channel: "other", kind: "response", id: current.id, ok: true, result: { success: true },
    } } as MessageEvent);
    sendResponse(port, current.id, true, { success: false, error: "offline" });
    await expect(next).resolves.toEqual({ success: false, error: "offline" });
  });

  describe("timeout", () => {
    it("rejects with TIMEOUT when no response arrives within budget", async () => {
      const promise = sdk.control("light-1", "toggle");
      vi.advanceTimersByTime(101);
      await expect(promise).rejects.toThrow("TIMEOUT");
    });
  });

  describe("save (optimistic mirror update)", () => {
    it("updates the local mirror immediately", async () => {
      const promise = sdk.save("target", 25);
      expect(sdk.read("target")).toBe(25);

      const msg = port.postMessage.mock.calls[0][0];
      sendResponse(port, msg.id, true);
      await promise;
    });
  });

  describe("subscribeState", () => {
    it("delivers state events to listeners", () => {
      const listener = vi.fn();
      sdk.subscribeState(listener);
      sendStateEvent(port, "temp", 30);
      expect(listener).toHaveBeenCalledWith("temp", 30);
      expect(sdk.read("temp")).toBe(30);
    });

    it("removes a saved key without confusing deletion with a null value", () => {
      const listener = vi.fn();
      sdk.subscribeState(listener);
      sendStateEvent(port, "temp", null);
      expect(sdk.read("temp")).toBeNull();
      sendStateEvent(port, "temp", undefined);
      expect(sdk.read("temp")).toBeUndefined();
      expect(sdk.getProps().state).toEqual({ mode: "cool" });
      expect(Object.hasOwn(sdk.getProps().state, "temp")).toBe(false);
      expect(listener.mock.calls).toEqual([["temp", null], ["temp", undefined]]);
    });

    it("removes omitted keys on reconnect but preserves live values across unrelated props", () => {
      const patch = (data: Partial<PropsPayload>) => {
        const event: RpcEvent = { channel: RPC_CHANNEL, kind: "event", event: "props", data };
        port.onmessage?.({ data: event } as MessageEvent);
      };
      sendStateEvent(port, "count", 3);
      patch({ enabled: false });
      expect(sdk.read("count")).toBe(3);
      patch({ state: { temp: 0 } });
      expect(sdk.read("count")).toBeUndefined();
      expect(sdk.read("mode")).toBeUndefined();
      expect(sdk.read("temp")).toBe(0);
      patch({ state: {} });
      expect(sdk.read("temp")).toBeUndefined();
    });

    it("reconciles a save when its first live echo was missed", async () => {
      const saved = sdk.save("draft", 1);
      const event: RpcEvent = { channel: RPC_CHANNEL, kind: "event", event: "props", data: { enabled: false } };
      port.onmessage?.({ data: event } as MessageEvent);
      expect(sdk.read("draft")).toBe(1);
      sendResponse(port, port.postMessage.mock.calls[0][0].id, true);
      await saved;
      const snapshot = { ...event, data: { state: makeProps().state } };
      port.onmessage?.({ data: snapshot } as MessageEvent);
      expect(sdk.read("draft")).toBeUndefined();
    });

    it("reconciles optimistic changes even when the host repeats the original snapshot values", async () => {
      const listener = vi.fn();
      sdk.subscribeState(listener);
      const writes = [sdk.save("temp", 40), sdk.save("draft", true)];
      expect(sdk.read("temp")).toBe(40);
      expect(sdk.read("draft")).toBe(true);
      for (const [message] of port.postMessage.mock.calls) sendResponse(port, message.id, true);
      await Promise.all(writes);

      sendStateEvent(port, "temp", 22);
      sendStateEvent(port, "draft", undefined);
      expect(sdk.read("temp")).toBe(22);
      expect(sdk.read("draft")).toBeUndefined();
      expect(sdk.getProps().state).toEqual({ temp: 22, mode: "cool" });
      expect(listener.mock.calls).toEqual([["temp", 22], ["draft", undefined]]);
    });

    it("unsubscribe stops delivery", () => {
      const listener = vi.fn();
      const unsub = sdk.subscribeState(listener);
      unsub();
      sendStateEvent(port, "temp", 99);
      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe("getProps", () => {
    it("returns the initial props", () => {
      const props = sdk.getProps();
      expect(props.ruleId).toBe("rule-1");
      expect(props.ruleName).toBe("Test Rule");
      expect(props.enabled).toBe(true);
    });

    it("reflects props patches", () => {
      const propsEvent: RpcEvent = {
        channel: RPC_CHANNEL,
        kind: "event",
        event: "props",
        data: { enabled: false, lastFired: 12345 },
      };
      port.onmessage?.({ data: propsEvent } as MessageEvent);
      expect(sdk.getProps().enabled).toBe(false);
      expect(sdk.getProps().lastFired).toBe(12345);
    });
  });

  describe("dispose", () => {
    it("rejects pending requests with SANDBOX_DESTROYED", async () => {
      const promise = sdk.fire("click");
      sdk.dispose();
      await expect(promise).rejects.toThrow("SANDBOX_DESTROYED");
    });
  });

  describe("privileged surface", () => {
    it("exposes no token, authFetch, or fetch member", () => {
      const sdkAny = sdk as unknown as Record<string, unknown>;
      expect(sdkAny.token).toBeUndefined();
      expect(sdkAny.authFetch).toBeUndefined();
      expect(sdkAny.fetch).toBeUndefined();
      expect(sdkAny.accessToken).toBeUndefined();
    });
  });
});

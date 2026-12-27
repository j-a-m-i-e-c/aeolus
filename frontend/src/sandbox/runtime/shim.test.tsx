// frontend/src/sandbox/runtime/shim.test.tsx — Unit tests for ShimHost + buildPanelProps

import { describe, it, expect, vi } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";
import { ShimHost, buildAutomationProps, buildPanelProps, type CustomPanelProps } from "./shim";
import { createSdkClient, type AeolusUiSdk } from "./sdk-client";
import { RPC_CHANNEL, type PropsPayload, type RpcRequest } from "../rpc-types";

function makeMockSdk(overrides?: Partial<PropsPayload>): AeolusUiSdk {
  const props: PropsPayload = {
    entityType: "automation",
    ruleId: "rule-1",
    ruleName: "Test Rule",
    lastFired: null,
    enabled: true,
    devices: [],
    history: [],
    state: { counter: 0 },
    ...overrides,
  };
  const stateMirror = new Map<string, unknown>(Object.entries(props.state));
  const stateListeners = new Set<(key: string, value: unknown) => void>();
  const propsListeners = new Set<(patch: Partial<PropsPayload>) => void>();
  let commandsMirror: unknown[] = [];
  const commandListeners = new Set<(commands: unknown[]) => void>();

  return {
    read: (key: string) => stateMirror.get(key),
    save: vi.fn(async (key: string, value: unknown) => { stateMirror.set(key, value); }),
    saveAndFire: vi.fn(async () => {}),
    fire: vi.fn(async () => {}),
    control: vi.fn(async () => ({ success: true, lifecycleState: "OBSERVED" })),
    publish: vi.fn(async () => {}),
    subscribeState: (listener) => { stateListeners.add(listener); return () => stateListeners.delete(listener); },
    subscribeProps: (listener) => { propsListeners.add(listener); return () => propsListeners.delete(listener); },
    recentCommands: () => commandsMirror,
    subscribeCommands: (listener) => { commandListeners.add(listener); return () => commandListeners.delete(listener); },
    getProps: () => props,
    dispose: vi.fn(),
    // Expose for test interaction:
    _emitState: (key: string, value: unknown) => { stateMirror.set(key, value); for (const l of stateListeners) l(key, value); },
    _emitProps: (patch: Partial<PropsPayload>) => { Object.assign(props, patch); for (const l of propsListeners) l(patch); },
    _emitCommands: (commands: unknown[]) => { commandsMirror = commands; for (const l of commandListeners) l(commands); },
  } as AeolusUiSdk & {
    _emitState: (k: string, v: unknown) => void;
    _emitProps: (p: Partial<PropsPayload>) => void;
    _emitCommands: (c: unknown[]) => void;
  };
}

it("keeps save and saveAndFire distinct and returns a failed device receipt across the frame port", async () => {
  const { port1, port2 } = new MessageChannel();
  const sdk = createSdkClient(port2, makeMockSdk().getProps());
  const requests: RpcRequest[] = [];
  const receipt = { success: false, commandId: "cmd-1", failureKind: "transport", commandHistoryRecorded: false };
  port1.onmessage = ({ data }: MessageEvent<RpcRequest>) => {
    if (data.channel !== RPC_CHANNEL || data.kind !== "request") return;
    requests.push(data);
    port1.postMessage({
      channel: RPC_CHANNEL, kind: "response", id: data.id, ok: true,
      result: data.op === "control" ? receipt : undefined,
    });
  };
  try {
    const props = buildAutomationProps(sdk);
    expect(props.save("target", 15)).toBeUndefined();
    expect(props.read("target")).toBe(15);
    expect(props.saveAndFire("target", 0)).toBeUndefined();
    expect(props.read("target")).toBe(0);
    expect(props.fire("mode", { automatic: false })).toBeUndefined();
    expect(props.publish("site/pump", "off")).toBeUndefined();
    // The control reply comes after every earlier request on this port.
    await expect(props.control("pump", "off", { delay: 0 })).resolves.toEqual(receipt);
    expect(requests.map(({ op, params }) => ({ op, params }))).toEqual([
      { op: "save", params: { key: "target", value: 15 } },
      { op: "saveAndFire", params: { key: "target", value: 0 } },
      { op: "fire", params: { eventName: "mode", payload: { automatic: false } } },
      { op: "publish", params: { topic: "site/pump", payload: "off" } },
      { op: "control", params: { deviceId: "pump", actionType: "off", params: { delay: 0 } } },
    ]);
  } finally {
    sdk.dispose();
    port1.close();
    port2.close();
  }
});

describe("ShimHost", () => {
  it("keeps panel map changes local and writes only through the SDK", () => {
    const sdk = makeMockSdk({ entityType: "panel", state: { level: 4 } });
    function Panel({ state, stateSet }: Partial<CustomPanelProps>) {
      return <>
        <button onClick={() => state!.set("level", 90)}>Preview</button>
        <button onClick={() => stateSet!("level", 0)}>Reset</button>
      </>;
    }
    render(<ShimHost sdk={sdk} entityType="panel" Component={Panel} />);
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(sdk.read("level")).toBe(4);
    expect(sdk.save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(sdk.save).toHaveBeenCalledExactlyOnceWith("level", 0);
    expect(sdk.saveAndFire).not.toHaveBeenCalled();
  });

  it("renders the wrapped component with reconstructed props", () => {
    const sdk = makeMockSdk();
    const TestComponent = (props: Record<string, unknown>) => (
      <div data-testid="custom">{String(props.ruleName)}</div>
    );

    render(<ShimHost sdk={sdk} entityType="automation" Component={TestComponent} />);
    expect(screen.getByTestId("custom")).toHaveTextContent("Test Rule");
  });

  it("re-renders when a state event arrives", () => {
    const sdk = makeMockSdk() as AeolusUiSdk & { _emitState: (k: string, v: unknown) => void };
    const TestComponent = (props: Record<string, unknown>) => (
      <div data-testid="counter">{String((props as { read: (k: string) => unknown }).read("counter"))}</div>
    );

    render(<ShimHost sdk={sdk} entityType="automation" Component={TestComponent} />);
    expect(screen.getByTestId("counter")).toHaveTextContent("0");

    act(() => sdk._emitState("counter", 42));
    expect(screen.getByTestId("counter")).toHaveTextContent("42");
  });

  it("re-renders when a props patch arrives", () => {
    const sdk = makeMockSdk() as AeolusUiSdk & { _emitProps: (p: Partial<PropsPayload>) => void };
    const TestComponent = (props: Record<string, unknown>) => (
      <div data-testid="enabled">{String(props.enabled)}</div>
    );

    render(<ShimHost sdk={sdk} entityType="automation" Component={TestComponent} />);
    expect(screen.getByTestId("enabled")).toHaveTextContent("true");

    act(() => sdk._emitProps({ enabled: false }));
    expect(screen.getByTestId("enabled")).toHaveTextContent("false");
  });

  it("re-renders when command activity arrives (§2.8)", () => {
    // Without this subscription a stage would be mirrored but not shown until some
    // unrelated state change happened to bump the version — which would look exactly
    // like the stages arriving all at once that the live feed exists to fix.
    const sdk = makeMockSdk() as AeolusUiSdk & { _emitCommands: (c: unknown[]) => void };
    const TestComponent = (props: Record<string, unknown>) => (
      <div data-testid="commands">{String((props.commands as unknown[]).length)}</div>
    );

    render(<ShimHost sdk={sdk} entityType="automation" Component={TestComponent} />);
    expect(screen.getByTestId("commands")).toHaveTextContent("0");

    act(() => sdk._emitCommands([{ commandId: "cmd-1" }, { commandId: "cmd-2" }]));
    expect(screen.getByTestId("commands")).toHaveTextContent("2");
  });
});

describe("buildPanelProps", () => {
  it("maps SDK methods to panel prop names", () => {
    const sdk = makeMockSdk({ entityType: "panel", ruleId: "panel-1", ruleName: "My Panel" });
    const props = buildPanelProps(sdk);

    expect(props.panelId).toBe("panel-1");
    expect(props.panelName).toBe("My Panel");
    expect(typeof props.deviceAction).toBe("function");
    expect(typeof props.mqttPublish).toBe("function");
    expect(typeof props.stateSet).toBe("function");
    expect(props.state).toBeInstanceOf(Map);
  });

  it("deviceAction returns the result of sdk.control", async () => {
    const sdk = makeMockSdk();
    const props = buildPanelProps(sdk);
    await expect(props.deviceAction("light-1", "toggle", { level: 50 }))
      .resolves.toEqual({ success: true, lifecycleState: "OBSERVED" });
    expect(sdk.control).toHaveBeenCalledWith("light-1", "toggle", { level: 50 });
  });

  it("mqttPublish calls sdk.publish", () => {
    const sdk = makeMockSdk();
    const props = buildPanelProps(sdk);
    props.mqttPublish("home/test", "payload");
    expect(sdk.publish).toHaveBeenCalledWith("home/test", "payload");
  });
});

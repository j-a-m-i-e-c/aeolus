import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { authFetch } from "../lib/auth-fetch";
import { RPC_CHANNEL, type PropsPayload, type RpcMessage } from "./rpc-types";
import { clearAutomationState, useAutomationStateStore } from "../store/automation-state-store";
import { SandboxHost } from "./SandboxHost";
import { SANDBOX_POOL_CAP, sandboxPool } from "./sandbox-pool";
import { sandboxBroker } from "./sandbox-host";

vi.mock("../lib/auth-fetch", () => ({ authFetch: vi.fn() }));
const ports: MessagePort[] = [];
beforeEach(() => {
  vi.mocked(authFetch).mockImplementation(async url =>
    String(url).endsWith("/ui-module") ? new Response("compiled module") : Response.json({ success: true }));
});
afterEach(() => {
  for (const port of ports.splice(0)) port.close();
  clearAutomationState();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function pane(reading: number, readOnly = false, enabled = true, generation?: number, ruleId = "tank") {
  const props: PropsPayload = {
    entityType: "automation", ruleId, ruleName: `Gauge ${ruleId}`,
    enabled, lastFired: null, devices: [], history: [], state: { reading },
  };
  return <SandboxHost entityType="automation" entityId={ruleId} readOnly={readOnly} hasUiSource props={props} generation={generation} />;
}

// Stand in for the iframe peer. The real host and broker communicate with this
// end of their MessageChannel. Chromium covers actual cross-window transfer.
function handshake(frame: HTMLIFrameElement) {
  const child = frame.contentWindow!;
  const outbound = vi.spyOn(child, "postMessage").mockImplementation(() => {});
  act(() => {
    window.dispatchEvent(new MessageEvent("message", {
      source: child, data: { channel: RPC_CHANNEL, kind: "handshake" },
    }));
  });
  expect(outbound).toHaveBeenCalledExactlyOnceWith({ channel: RPC_CHANNEL, kind: "ack" }, "*", [expect.any(MessagePort)]);
  const [, , [port]] = outbound.mock.calls[0] as unknown as [unknown, string, [MessagePort]];
  ports.push(port);
  const received: RpcMessage[] = [];
  port.onmessage = event => { received.push(event.data); };
  return { port, received };
}

it("keeps the current frame when a previous deployment finishes loading late", async () => {
  // The first fetch is still waiting on headers. The second is reading its body.
  // Neither transport honours cancellation, so both callbacks run after the switch.
  let finishFetch!: (response: Response) => void;
  let finishBody!: (source: string) => void;
  const pending = new Promise<Response>(resolve => { finishFetch = resolve; });
  const first = new Response("obsolete module");
  const readObsolete = vi.spyOn(first, "text");
  const second = new Response();
  const text = vi.spyOn(second, "text").mockImplementation(() =>
    new Promise(resolve => { finishBody = resolve; }));
  vi.mocked(authFetch)
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce(second)
    .mockResolvedValueOnce(new Response("current module"));

  const view = render(pane(1, false, true, 1));
  view.rerender(pane(2, false, true, 2));
  await vi.waitFor(() => expect(text).toHaveBeenCalledOnce());
  view.rerender(pane(3, false, true, 3));
  const current = await screen.findByTitle<HTMLIFrameElement>("Custom UI sandbox");
  const { received } = handshake(current);
  await vi.waitFor(() => expect(received[0]).toMatchObject({
    kind: "init", moduleSource: "current module", props: { state: { reading: 3 } },
  }));

  await act(async () => {
    finishBody("outdated module");
    finishFetch(first);
  });
  expect(readObsolete).not.toHaveBeenCalled();
  expect(screen.getByTitle("Custom UI sandbox")).toBe(current);
  view.rerender(pane(4, false, true, 3));
  await vi.waitFor(() => expect(received.at(-1)).toMatchObject({
    kind: "event", event: "props", data: { state: { reading: 4 } },
  }));
  view.unmount();
  expect(sandboxBroker.size).toBe(0);
  expect(sandboxPool.size).toBe(0);
});

it("forwards a zero reading without rebuilding the frame or duplicating an unchanged patch", async () => {
  const view = render(pane(20));
  const frame = await screen.findByTitle<HTMLIFrameElement>("Custom UI sandbox");
  const { received } = handshake(frame);
  await vi.waitFor(() => expect(received[0]).toMatchObject({
    kind: "init", moduleSource: "compiled module", props: { state: { reading: 20 } },
  }));
  view.rerender(pane(20));
  view.rerender(pane(0));
  await vi.waitFor(() => expect(received.slice(1)).toMatchObject([
    { kind: "event", event: "props", data: { state: { reading: 20 } } },
    { kind: "event", event: "props", data: { state: { reading: 0 } } },
  ]));
  expect(screen.getByTitle("Custom UI sandbox")).toBe(frame);
});

it("reconciles missed writes on equal snapshots and uncached removals, scoped to the pane", async () => {
  const store = useAutomationStateStore.getState();
  store.initRuleState("tank", { reading: 0 });
  const view = render(pane(0));
  const frame = await screen.findByTitle<HTMLIFrameElement>("Custom UI sandbox");
  const { received } = handshake(frame);
  const patches = () => received.filter(m => m.kind === "event" && m.event === "props");
  await vi.waitFor(() => expect(patches()).toHaveLength(1));
  act(() => store.initRuleState("other", {}));
  view.rerender(pane(0));
  act(() => store.initRuleState("tank", { reading: 0 }));
  await vi.waitFor(() => expect(patches()).toHaveLength(2));
  act(() => store.deleteRuleState("tank", "missed"));
  await vi.waitFor(() => expect(patches()).toHaveLength(3));
  expect(patches()).toEqual(Array(3).fill(expect.objectContaining({
    data: expect.objectContaining({ state: { reading: 0 } }),
  })));
  view.rerender(pane(0, false, false));
  await vi.waitFor(() => expect(patches()).toHaveLength(4));
  expect(patches().at(-1)).toMatchObject({ data: { enabled: false } });
  expect(patches().at(-1)).not.toHaveProperty("data.state");
  expect(screen.getByTitle("Custom UI sandbox")).toBe(frame);
  view.unmount();
});

it("releases the old frame and denies device control on its read-only replacement", async () => {
  const request = {
    channel: RPC_CHANNEL, kind: "request", id: "control", op: "control",
    params: { deviceId: "pump", actionType: "toggle" },
  };
  const view = render(pane(7));
  const original = await screen.findByTitle<HTMLIFrameElement>("Custom UI sandbox");
  const writable = handshake(original);
  writable.port.postMessage(request);
  await vi.waitFor(() => expect(writable.received).toContainEqual(expect.objectContaining({
    kind: "response", id: "control", ok: true, result: { success: true },
  })));
  expect(authFetch).toHaveBeenCalledWith(expect.stringContaining("/api/devices/pump/action"), expect.anything());

  view.rerender(pane(7, true));
  const replacement = await screen.findByTitle<HTMLIFrameElement>("Custom UI sandbox");
  expect(original.isConnected).toBe(false);
  expect(sandboxPool.size).toBe(0);
  expect(sandboxBroker.size).toBe(0);
  const reader = handshake(replacement);
  vi.mocked(authFetch).mockClear();
  reader.port.postMessage(request);
  await vi.waitFor(() => expect(reader.received).toContainEqual(expect.objectContaining({
    kind: "response", id: "control", ok: true, result: expect.objectContaining({ success: false }),
  })));
  expect(authFetch).not.toHaveBeenCalled();
  view.unmount();
  expect(sandboxPool.size).toBe(0);
  expect(sandboxBroker.size).toBe(0);
});

it("pauses the oldest panel until resumed with fresh state and permissions", async () => {
  const first = render(pane(7));
  const host = within(first.container);
  const original = await host.findByTitle<HTMLIFrameElement>("Custom UI sandbox");
  const writable = handshake(original);
  const others = Array.from({ length: SANDBOX_POOL_CAP }, (_, index) =>
    render(pane(1, false, true, undefined, String(index))));
  for (const view of others) {
    handshake(await within(view.container).findByTitle<HTMLIFrameElement>("Custom UI sandbox"));
  }

  expect(original.isConnected).toBe(false);
  expect(host.getByRole("status")).toHaveTextContent(/paused/i);
  const resume = host.getByRole("button", { name: /resume panel.*gauge tank/i });
  expect(resume).toHaveAccessibleDescription(/may pause another panel/i);
  expect(screen.getAllByTitle("Custom UI sandbox")).toHaveLength(SANDBOX_POOL_CAP);
  expect(sandboxPool.size).toBe(SANDBOX_POOL_CAP);
  expect(sandboxBroker.size).toBe(SANDBOX_POOL_CAP);

  // A change of permissions or live readings must not steal a slot back.
  vi.mocked(authFetch).mockClear();
  first.rerender(pane(0, true, false));
  expect(authFetch).not.toHaveBeenCalled();
  expect(resume).toBeVisible();
  vi.mocked(authFetch).mockResolvedValueOnce(new Response("fresh module"));
  fireEvent.click(resume);
  const replacement = await host.findByTitle<HTMLIFrameElement>("Custom UI sandbox");
  expect(replacement).not.toBe(original);
  const reader = handshake(replacement);
  await vi.waitFor(() => expect(reader.received[0]).toMatchObject({
    kind: "init", moduleSource: "fresh module", props: { enabled: false, state: { reading: 0 } },
  }));
  expect(authFetch).toHaveBeenCalledOnce();
  expect(host.queryByRole("status")).toBeNull();
  expect(screen.getByRole("button", { name: /resume panel.*gauge 0/i })).toBeVisible();
  expect(sandboxPool.size).toBe(SANDBOX_POOL_CAP);
  expect(sandboxBroker.size).toBe(SANDBOX_POOL_CAP);

  // Neither the stale writable port nor the new read-only frame can act.
  vi.mocked(authFetch).mockClear();
  const request = {
    channel: RPC_CHANNEL, kind: "request", op: "control",
    params: { deviceId: "pump", actionType: "toggle" },
  };
  writable.port.postMessage({ ...request, id: "stale" });
  reader.port.postMessage({ ...request, id: "current" });
  await vi.waitFor(() => expect(reader.received).toContainEqual(expect.objectContaining({
    kind: "response", id: "current", result: expect.objectContaining({ success: false }),
  })));
  expect(authFetch).not.toHaveBeenCalled();

  first.unmount();
  expect(sandboxPool.size).toBe(SANDBOX_POOL_CAP - 1);
  expect(screen.getByRole("button", { name: /resume panel.*gauge 0/i })).toBeVisible();
  for (const view of others) view.unmount();
  expect(sandboxPool.size).toBe(0);
  expect(sandboxBroker.size).toBe(0);
});

it("reports a missing handshake and removes the stalled frame at the deadline", async () => {
  vi.useFakeTimers();
  await act(async () => { render(pane(7)); });
  act(() => { vi.advanceTimersByTime(4999); });
  expect(screen.getByTitle("Custom UI sandbox")).toBeInTheDocument();
  act(() => { vi.advanceTimersByTime(1); });
  expect(screen.getByText(/handshake timeout/)).toBeVisible();
  expect(screen.queryByTitle("Custom UI sandbox")).toBeNull();
  expect(sandboxPool.size).toBe(0);
  expect(sandboxBroker.size).toBe(0);
});

it("removes a failed module and releases its broker registration after handshake", async () => {
  render(pane(7));
  const frame = await screen.findByTitle<HTMLIFrameElement>("Custom UI sandbox");
  handshake(frame);
  expect(sandboxPool.size).toBe(1);
  expect(sandboxBroker.size).toBe(1);
  act(() => {
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow, data: { channel: RPC_CHANNEL, kind: "fatal", message: "Import failed" },
    }));
  });
  expect(screen.getByText("Import failed")).toBeVisible();
  expect(frame.isConnected).toBe(false);
  expect(sandboxPool.size).toBe(0);
  expect(sandboxBroker.size).toBe(0);
});

it.each(["resolves", "rejects"])("keeps the replacement when a superseded module body %s late", async (outcome) => {
  const response = new Response();
  let finish!: () => void;
  const read = vi.spyOn(response, "text").mockImplementation(() => new Promise<string>((resolve, reject) => {
    finish = () => outcome === "resolves" ? resolve("old module") : reject(new Error("obsolete error"));
  }));
  vi.mocked(authFetch).mockResolvedValueOnce(response);
  const view = render(pane(7));
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());

  view.rerender(pane(8, true));
  const current = await screen.findByTitle<HTMLIFrameElement>("Custom UI sandbox");
  const { received } = handshake(current);
  await act(async () => finish());
  expect(screen.getByTitle("Custom UI sandbox")).toBe(current);
  expect(screen.queryByText("obsolete error")).toBeNull();
  await vi.waitFor(() => expect(received[0]).toMatchObject({
    kind: "init", moduleSource: "compiled module", props: { state: { reading: 8 } },
  }));
  expect(sandboxBroker.size).toBe(1);
});

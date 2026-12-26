import { act } from "react";
import { expect, it, onTestFinished, vi } from "vitest";
import { RPC_CHANNEL, type RpcInit } from "../rpc-types";
import { loadModule } from "./module-loader";

vi.mock("./module-loader", async (original) => ({
  ...await original<typeof import("./module-loader")>(),
  loadModule: vi.fn(),
}));

async function openFrame(beforeAck?: () => void) {
  // Each import represents a new iframe with a one-time handshake.
  vi.resetModules();
  const root = document.createElement("div");
  root.id = "sandbox-root";
  document.body.appendChild(root);
  const { port1, port2 } = new MessageChannel();
  const previousExternals = globalThis.__SANDBOX_EXTERNALS__;
  const host = vi.spyOn(window.parent, "postMessage").mockImplementation(() => {});
  onTestFinished(() => {
    host.mockRestore();
    globalThis.__SANDBOX_EXTERNALS__ = previousExternals;
    port1.close();
    port2.close();
    root.remove();
    document.documentElement.removeAttribute("data-aeolus-capture-mode");
    vi.mocked(loadModule).mockReset();
  });

  await import("./entry");
  expect(host).toHaveBeenCalledExactlyOnceWith({ channel: RPC_CHANNEL, kind: "handshake" }, "*");
  beforeAck?.();
  window.dispatchEvent(new MessageEvent("message", {
    data: { channel: RPC_CHANNEL, kind: "ack" }, ports: [port2],
  }));
  const init: RpcInit = {
    channel: RPC_CHANNEL, kind: "init", entityType: "automation", moduleSource: "delayed",
    props: {
      entityType: "automation", ruleId: "gauge", ruleName: "Gauge", lastFired: null,
      enabled: true, devices: [], history: [], state: {},
    },
  };
  return { root, port1, port2, host, init };
}

it("waits for the SDK port and ignores unrelated messages before init", async () => {
  const unrelated = new MessageChannel();
  onTestFinished(() => { unrelated.port1.close(); unrelated.port2.close(); });
  const { port1, init, host } = await openFrame(() => {
    window.dispatchEvent(new MessageEvent("message", { data: { channel: RPC_CHANNEL, kind: "ack" } }));
    for (const data of [null, { channel: "other", kind: "ack" }, { channel: RPC_CHANNEL, kind: "event" }]) {
      window.dispatchEvent(new MessageEvent("message", { data, ports: [unrelated.port2] }));
    }
  });
  expect(unrelated.port2.onmessage).toBeNull();
  vi.mocked(loadModule).mockRejectedValueOnce(new Error("Expected module"));
  port1.postMessage(null);
  port1.postMessage({ ...init, channel: "other", moduleSource: "wrong channel" });
  port1.postMessage({ ...init, kind: "event", moduleSource: "wrong kind" });
  port1.postMessage(init);
  await vi.waitFor(() => expect(host).toHaveBeenLastCalledWith({
    channel: RPC_CHANNEL, kind: "fatal", message: "Expected module",
  }, "*"));
  expect(loadModule).toHaveBeenCalledExactlyOnceWith(init.moduleSource);
});

it("renders the update received while the authored module is loading", async () => {
  type View = Awaited<ReturnType<typeof loadModule>>;
  let finishImport!: (view: View) => void;
  const loading = new Promise<View>(resolve => { finishImport = resolve; });
  vi.mocked(loadModule).mockReturnValue(loading);
  const { root, port1, port2, init } = await openFrame();
  port1.postMessage(init);
  await vi.waitFor(() => expect(loadModule).toHaveBeenCalledOnce());

  // Ensure delivery before resolving the import. There is no later replay.
  const delivered = new Promise<void>(resolve => {
    port2.addEventListener("message", () => resolve(), { once: true });
  });
  port1.postMessage({
    channel: RPC_CHANNEL, kind: "event", event: "state", data: { key: "value", value: "tank:18" },
  });
  await delivered;
  await act(async () => {
    finishImport(({ read }) => String((read as (key: string) => unknown)("value")));
  });
  expect(root.textContent).toBe("tank:18");
});

it("reports a missing mount before importing the module", async () => {
  const { root, port1, host, init } = await openFrame();
  root.remove();
  port1.postMessage(init);
  await vi.waitFor(() => expect(host).toHaveBeenLastCalledWith({
    channel: RPC_CHANNEL, kind: "fatal", message: "Sandbox root element missing",
  }, "*"));
  expect(loadModule).not.toHaveBeenCalled();
  expect(host).toHaveBeenCalledTimes(2);
});

it.each([
  [new Error("Import failed"), "Import failed"],
  [null, "Failed to load custom UI module"],
])("reports %s and detaches the SDK on an import failure", async (reason, message) => {
  vi.mocked(loadModule).mockRejectedValueOnce(reason);
  const { root, port1, port2, host, init } = await openFrame();
  port1.postMessage(init);
  await vi.waitFor(() => expect(host).toHaveBeenLastCalledWith({
    channel: RPC_CHANNEL, kind: "fatal", message,
  }, "*"));
  expect(host).toHaveBeenCalledTimes(2);
  expect(port2.onmessage).toBeNull();
  expect(root).toBeEmptyDOMElement();
});

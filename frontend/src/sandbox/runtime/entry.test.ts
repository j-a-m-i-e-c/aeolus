import { act } from "react";
import { expect, it, vi } from "vitest";
import { RPC_CHANNEL, type RpcInit } from "../rpc-types";
import { loadModule } from "./module-loader";

vi.mock("./module-loader", async (original) => ({
  ...await original<typeof import("./module-loader")>(),
  loadModule: vi.fn(),
}));

it("renders the update received while the authored module is loading", async () => {
  type View = Awaited<ReturnType<typeof loadModule>>;
  let finishImport!: (view: View) => void;
  const loading = new Promise<View>(resolve => { finishImport = resolve; });
  vi.mocked(loadModule).mockReturnValue(loading);
  const root = document.createElement("div");
  root.id = "sandbox-root";
  document.body.appendChild(root);
  const { port1, port2 } = new MessageChannel();
  try {
    await import("./entry");
    window.dispatchEvent(new MessageEvent("message", {
      data: { channel: RPC_CHANNEL, kind: "ack" }, ports: [port2],
    }));
    port1.postMessage({
      channel: RPC_CHANNEL, kind: "init", entityType: "automation", moduleSource: "delayed",
      props: {
        entityType: "automation", ruleId: "gauge", ruleName: "Gauge", lastFired: null,
        enabled: true, devices: [], history: [], state: {},
      },
    } satisfies RpcInit);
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
  } finally {
    port1.close();
    port2.close();
    root.remove();
  }
});

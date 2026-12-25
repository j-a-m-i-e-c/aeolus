import { once } from "node:events";
import { request } from "node:http";
import { expect, it, vi } from "vitest";
import { isolateServer } from "../__test-helpers__/server-lifecycle.js";
import { AutomationEngine } from "../automations/automation-engine.js";
import { getDatabase } from "../db/database.js";
import logger from "../logger.js";

it("stops automation admission before HTTP drains and enforces one five-second deadline", async () => {
  const { signals, exit, dispose, disconnect, start } = isolateServer();
  const count = vi.spyOn(AutomationEngine.prototype, "ruleCount", "get");
  const stop = vi.spyOn(AutomationEngine.prototype, "dispose");
  const { server, port } = await start();
  const db = getDatabase();
  const close = vi.spyOn(server, "close");
  const warn = vi.spyOn(logger, "warn");
  const health = await fetch("http://127.0.0.1:" + port + "/api/health", { signal: AbortSignal.timeout(3000) });
  expect(await health.json()).toMatchObject({ ruleCount: 0 });
  const engine = count.mock.instances.find(instance => instance instanceof AutomationEngine);
  if (!engine) throw new Error("Health check did not query the live engine");
  const action = vi.fn();
  engine.register({ id: "manual", topic: "", triggerType: "none", action });
  expect(engine.ruleCount).toBe(1);

  // Withhold 100 Continue so a real loopback request keeps server.close pending.
  const pending = once(server, "checkContinue", { signal: AbortSignal.timeout(3000) });
  const client = request({
    host: "127.0.0.1", port, method: "POST", agent: false,
    headers: { Expect: "100-continue", "Content-Length": 2 },
  });
  const clientError = vi.fn();
  client.on("error", clientError); // Destroying the unfinished request resets its socket.
  try {
    client.flushHeaders();
    await pending;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    signals.emit("SIGTERM");
    vi.advanceTimersByTime(2500);
    signals.emit("SIGINT"); // A repeat signal must not restart the deadline.
    expect(stop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledBefore(close);
    expect(server.listening).toBe(false);
    await expect(engine.fire("manual", { topic: "", deviceId: "", state: {}, timestamp: 1 }))
      .resolves.toMatchObject({ success: false, executionId: "", failureReason: expect.stringContaining("stopped") });
    expect(action).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2499); // 4,999 ms since the first signal.
    expect(clientError).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
    expect(disconnect).not.toHaveBeenCalled();
    expect(db.open).toBe(true);
    vi.advanceTimersByTime(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("forcing exit"));
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  } finally {
    // The exit spy returns. Let the suspended handler finish before restoring process.
    client.destroy();
    vi.useRealTimers();
    if (!server.listening) await vi.waitFor(() => expect(db.open).toBe(false), { timeout: 3000 });
  }
  expect(dispose).toHaveBeenCalledOnce();
  expect(disconnect).toHaveBeenCalledOnce();
}, 15000);

import { once } from "node:events";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import { createAdminToken, isolateServer } from "../__test-helpers__/server-lifecycle.js";
import { getDatabase } from "../db/database.js";
import logger from "../logger.js";

it("drains dashboard sockets before cleanup even when a peer ignores the close handshake", async () => {
  const { signals, exit, dispose, disconnect, start } = isolateServer();
  const { port } = await start();
  const db = getDatabase();
  const url = `ws://127.0.0.1:${port}/ws`;
  const dashboard = new WebSocket(url);
  const awaitingAuth = new WebSocket(url);
  const stalled = new WebSocket(url);
  const sockets = [dashboard, awaitingAuth, stalled];
  try {
    await Promise.all(sockets.map(ws => once(ws, "open", { signal: AbortSignal.timeout(3000) })));
    const snapshot = once(dashboard, "message", { signal: AbortSignal.timeout(3000) });
    dashboard.send(JSON.stringify({ type: "auth", token: createAdminToken() }));
    expect(JSON.parse(String((await snapshot)[0]))).toMatchObject({ type: "snapshot" });

    stalled.pause(); // Never reads or replies to the server's close frame.
    const closes = [dashboard, awaitingAuth].map(ws => once(ws, "close", { signal: AbortSignal.timeout(3000) }));
    const warn = vi.spyOn(logger, "warn");
    signals.emit("SIGTERM");
    signals.emit("SIGINT");
    const replies = await Promise.all(closes);
    expect(replies.map(([code]) => code)).toEqual([1001, 1001]);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(0), { timeout: 3000 });
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("forcing exit"));
    expect(dispose).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(db.open).toBe(false);
  } finally {
    for (const ws of sockets) ws.terminate();
  }
}, 15000);

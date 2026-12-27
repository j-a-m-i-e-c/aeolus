import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import WebSocket from "ws";
import { createCollectionOwnershipStore } from "../../src/auth/collection-ownership-store.ts";
import { createResourceOwnershipStore } from "../../src/auth/resource-ownership-store.ts";
import { generateAccessToken } from "../../src/auth/token-service.ts";
import { createPrivateTopicStore } from "../../src/mqtt/private-topic-store.ts";
import { createDashboardMappings } from "../../src/websocket/dashboard-mappings.ts";
import { WsServer } from "../../src/websocket/ws-server.ts";
import { WS_STATE_CHANGE } from "../../src/core/event-bus.ts";
import { measure } from "./measurements.mjs";

// One extra connection without the device tab checks the delivery boundary.
// A final ordered marker makes late or duplicate deliveries observable.
export async function fanout({ db, registry, exposure, samples, clients }) {
  const bus = new EventEmitter();
  const server = createServer();
  const mappings = createDashboardMappings({
    deviceExposureResolver: exposure,
    ownershipStore: createResourceOwnershipStore(db),
    collectionOwnershipStore: createCollectionOwnershipStore(db),
    privateTopicStore: createPrivateTopicStore(db),
  }).filter(m => m.eventName === WS_STATE_CHANGE);
  const end = "bench:end";
  mappings.push({ eventName: end, messageType: end, visibility: () => ({ visibility: "public" }) });
  const ws = new WsServer(server, registry, bus, mappings, exposure);
  const sockets = [];
  const counts = new Array(clients + 1).fill(0);
  let phase;
  let failure;
  const fail = error => {
    failure ??= error;
    phase?.reject(error);
  };

  function expectFrames(type, total) {
    if (failure) throw failure;
    const { promise, resolve, reject } = Promise.withResolvers();
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${type}`)), 5000);
    phase = { type, missing: new Set(Array.from({ length: total }, (_, i) => i)), resolve, reject };
    return promise.finally(() => clearTimeout(timer));
  }

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `ws://127.0.0.1:${server.address().port}/ws`;
    const connected = expectFrames("snapshot", clients + 1);
    for (let index = 0; index <= clients; index++) {
      const user = index < clients ? "reader" : "other";
      const token = generateAccessToken({ userId: user, username: user, role: "user", groupId: user });
      const socket = new WebSocket(url);
      sockets.push(socket);
      socket.on("error", fail);
      socket.on("open", () => socket.send(JSON.stringify({ type: "auth", token })));
      socket.on("message", bytes => {
        try {
          const { type, data } = JSON.parse(bytes.toString());
          assert.equal(type, phase.type, "Out of order delivery");
          assert.ok(phase.missing.delete(index), "Duplicate or unintended delivery");
          if (type === "snapshot") {
            assert.deepEqual(Object.keys(data), index < clients ? ["unit-0"] : []);
          } else if (type === "state-change") {
            assert.equal(data.deviceId, "unit-0");
            assert.equal(data.state.sample, counts[index]++, "Wrong sequence");
          }
          if (!phase.missing.size) phase.resolve();
        } catch (error) { fail(error); }
      });
    }
    await connected;
    let sequence = 0;
    const result = await measure(samples, () => {
      const received = expectFrames("state-change", clients);
      bus.emit(WS_STATE_CHANGE, { deviceId: "unit-0", state: { sample: sequence++ }, timestamp: Date.now() });
      return received;
    });
    const complete = expectFrames(end, clients + 1);
    bus.emit(end, {});
    await complete;
    if (failure) throw failure;
    assert.deepEqual(counts, [...new Array(clients).fill(sequence), 0]);
    return result;
  } finally {
    for (const socket of sockets) socket.terminate();
    ws.closeAll();
    await new Promise(resolve => server.close(resolve));
  }
}

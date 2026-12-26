// Real loopback TLS and Remote instances. The publishers simulate route grants,
// not the Aeolus permission store or its UI.
import https from "node:https";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { AeolusRemoteConnector } from "./connector.js";
import { PEER_CERT, PEER_KEY, PRIVATE_CA_CERT } from "../../__test-helpers__/private-ca.fixture.js";

vi.mock("../../logger.js", () => ({ default: { warn: vi.fn() } }));

const tank = "/api/exposed/v1/farm/tank";
const power = "/api/exposed/v1/farm/power";
const now = Date.UTC(2026, 11, 23);
const key = (digit: string) => `aeo_${digit.repeat(16)}_${digit.repeat(43)}`;
const servers: https.Server[] = [];
const consumers: AeolusRemoteConnector[] = [];

afterEach(async () => {
  await Promise.all(consumers.splice(0).map(c => c.dispose()));
  await Promise.all(servers.splice(0).map(s => new Promise<void>(resolve => {
    s.close(() => resolve());
    s.closeAllConnections();
  })));
});

async function publisher() {
  const grants = new Map<string, { token: string; value: number; observedAt: number }>();
  let offline = false;
  const server = https.createServer({ cert: PEER_CERT, key: PEER_KEY }, (req, res) => {
    if (offline) { req.socket.destroy(); return; }
    const grant = grants.get(req.url ?? "");
    if (req.method !== "GET" || !grant || req.headers.authorization !== `Bearer ${grant.token}`) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ value: grant.value, observedAt: grant.observedAt }));
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP listener");
  const baseUrl = `https://127.0.0.1:${address.port}`;
  return { grants, baseUrl, dropConnections: () => { offline = true; } };
}

function config(baseUrl: string, endpointPath: string, apiKey: string) {
  return {
    baseUrl, endpointPath, apiKey, trustedCertificate: PRIVATE_CA_CERT,
    displayName: "Farm", sourceTimeField: "observedAt", requireSourceTime: true,
    pollIntervalSeconds: 10, staleAfterSeconds: 60,
  };
}

function consumer(id: string, settings: ReturnType<typeof config>) {
  const instance = new AeolusRemoteConnector(settings, id, { now: () => now });
  consumers.push(instance);
  return instance;
}

async function read(instance: AeolusRemoteConnector) {
  const devices = await instance.discoverDevices();
  expect(devices).toHaveLength(1);
  const device = devices[0]!;
  expect(instance.getActionCatalog(device.id)).toEqual([]);
  return device;
}

it("separates two routes and two publishers even with identical display names and paths", async () => {
  const a = await publisher();
  const b = await publisher();
  a.grants.set(tank, { token: key("1"), value: 62, observedAt: now });
  a.grants.set(power, { token: key("2"), value: 310, observedAt: now - 61_000 });
  b.grants.set(tank, { token: key("3"), value: 18, observedAt: now });
  const first = consumer("a-tank", config(a.baseUrl, tank, key("1")));
  const second = consumer("a-power", config(a.baseUrl, power, key("2")));
  const third = consumer("b-tank", config(b.baseUrl, tank, key("3")));
  const devices = await Promise.all([first, second, third].map(read));
  expect(new Set(devices.map(d => d.id)).size).toBe(3);
  expect(devices.map(d => d.name)).toEqual(["Farm", "Farm", "Farm"]);
  expect(devices.map(d => d.state)).toMatchObject([
    { data: { value: 62 }, stale: false },
    { data: { value: 310 }, stale: true, staleReason: "source-age" },
    { data: { value: 18 }, stale: false },
  ]);

  a.grants.delete(tank);
  a.grants.set(power, { token: key("2"), value: 312, observedAt: now + 121_000 });
  expect((await read(first)).state).toMatchObject({
    data: null, stale: true, staleReason: "not-found-or-not-granted", lastKnown: { data: { value: 62 } },
  });
  expect((await read(second)).state).toMatchObject({ staleReason: "source-clock-ahead", stale: true });
  expect((await read(third)).state).toMatchObject({ data: { value: 18 }, stale: false });
  expect([first, second, third].map(c => c.getHealthStatus().status))
    .toEqual(["disconnected", "degraded", "connected"]);
});

it("withdraws the old reading on key change and distinguishes network loss from a new session", async () => {
  const a = await publisher();
  a.grants.set(tank, { token: key("1"), value: 62, observedAt: now });
  const first = consumer("a-tank", config(a.baseUrl, tank, key("1")));
  const original = await read(first);
  expect(original.state).toMatchObject({ data: { value: 62 }, stale: false });
  const updated = config(a.baseUrl, tank, key("2"));
  first.onConfigUpdate(updated);
  expect((await read(first)).state).toMatchObject({ data: null, lastKnown: null, httpStatus: 404 });
  a.grants.set(tank, { token: key("2"), value: 63, observedAt: now });
  expect((await read(first)).state).toMatchObject({ data: { value: 63 }, stale: false });

  a.dropConnections();
  expect((await read(first)).state).toMatchObject({
    data: { value: 63 }, stale: true, staleReason: "network",
  });
  await first.dispose();
  expect(await read(consumer("a-tank", updated))).toMatchObject({
    id: original.id, state: { data: null, lastKnown: null, stale: true, lastSuccessAt: null },
  });
});

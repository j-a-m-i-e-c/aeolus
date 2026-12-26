import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const probe = fileURLToPath(new URL("../backend-health.mjs", import.meta.url));

function check(port, stdin = false) {
  const args = stdin ? ["--input-type=module", "-"] : [probe];
  const child = run(process.execPath, args, {
    env: { ...process.env, PORT: String(port) }, timeout: 8000,
  });
  if (stdin) child.child.stdin.end(readFileSync(probe));
  return child;
}

async function listen(t, reply) {
  const server = createServer(reply);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return server.address().port;
}

test("image and hosted stdin probes use the configured port and accept a disconnected broker", async t => {
  const requests = [];
  const port = await listen(t, (req, res) => {
    requests.push([req.method, req.url]);
    res.end('{"mqtt":"disconnected"}');
  });
  await check(port);
  await check(port, true);
  assert.deepEqual(requests, [["GET", "/api/health"], ["GET", "/api/health"]]);
});

test("rejects redirects without following them, server errors and truncated responses", async t => {
  const requests = [];
  const port = await listen(t, (req, res) => {
    requests.push(req.url);
    if (req.url !== "/api/health") res.end("wrong endpoint");
    else if (requests.length === 1) res.writeHead(302, { Location: "/other" }).end();
    else if (requests.length === 2) res.writeHead(503).end();
    else res.writeHead(200, { "Content-Length": "20", Connection: "close" }).end("short");
  });
  for (let i = 0; i < 3; i++) await assert.rejects(check(port), { code: 1 });
  assert.deepEqual(requests, Array(3).fill("/api/health"));
});

test("the absolute deadline applies even with a continuously active response", async t => {
  let writes = 0;
  const port = await listen(t, (_req, res) => {
    const interval = setInterval(() => {
      writes++;
      res.write("x");
    }, 100);
    res.on("close", () => clearInterval(interval));
  });
  await assert.rejects(check(port), { code: 1 });
  assert.ok(writes > 1);
});

test("invalid ports fail without probing a fallback service", async () => {
  for (const port of ["0", "65536", "3001/other"]) {
    await assert.rejects(check(port), { code: 1, stderr: "" });
  }
});

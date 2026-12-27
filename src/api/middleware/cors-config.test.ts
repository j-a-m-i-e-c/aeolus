import { describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { config } from "../../config.js";
import { corsMiddleware } from "./cors-config.js";

vi.mock("../../config.js", () => ({
  config: { frontendPort: 3000, corsOrigins: ["https://panel.example.org:9443", "null", ""] },
}));

function dashboard(trustedProxy = false) {
  const app = express();
  if (trustedProxy) app.set("trust proxy", "loopback");
  app.use(corsMiddleware);
  app.get("/data", (_req, res) => res.sendStatus(200));
  return app;
}

describe("dashboard CORS", () => {
  it.each([
    ["unit.local:3001", "http://unit.local:3000"],
    ["192.168.1.2:3001", "http://192.168.1.2:3000"],
    ["[::1]:3001", "http://[::1]:3000"],
    ["unit.local:3001", "http://unit.local:3001"],
    ["unit.local:3001", "https://panel.example.org:9443"],
  ])("allows the dashboard for %s from %s", async (host, origin) => {
    const response = await request(dashboard()).options("/data")
      .set("Host", host).set("Origin", origin).set("Access-Control-Request-Method", "GET");
    expect(response.status).toBe(204);
    expect(response.headers["access-control-allow-origin"]).toBe(origin);
    expect(response.headers["access-control-allow-credentials"]).toBe("true");
  });

  it.each(["http://unit.local:8000", "http://other.local:3000", "http://192.168.1.3:3000",
    "https://unit.local:3000", "https://panel.example.org:9444", "null", "invalid"])(
    "does not grant credentialed access to %s", async origin => {
      const response = await request(dashboard()).get("/data")
        .set("Host", "unit.local:3001").set("Origin", origin);
      expect(response.headers["access-control-allow-origin"]).toBeUndefined();
      expect(response.headers["access-control-allow-credentials"]).toBeUndefined();
    },
  );

  it.each([8080, null])("replaces the default dashboard grant when the port is %s", async port => {
    const previous = config.frontendPort;
    config.frontendPort = port;
    try {
      const get = async (origin: string) => (await request(dashboard()).get("/data")
        .set("Host", "unit.local:3001").set("Origin", origin)).headers["access-control-allow-origin"];
      expect(await get("http://unit.local:3000")).toBeUndefined();
      expect(await get("http://unit.local:8080")).toBe(port ? "http://unit.local:8080" : undefined);
    } finally {
      config.frontendPort = previous;
    }
  });

  it.each([true, false])("uses the HTTPS scheme only from a trusted proxy (trusted=%s)", async trusted => {
    const response = await request(dashboard(trusted)).get("/data")
      .set("Host", "unit.local").set("Origin", "https://unit.local").set("X-Forwarded-Proto", "https");
    expect(response.headers["access-control-allow-origin"]).toBe(trusted ? "https://unit.local" : undefined);
  });
});

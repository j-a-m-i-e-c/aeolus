import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import type { Request, Response, NextFunction } from "express";
import type { Registry } from "prom-client";
import { configuredMetricsToken, METRICS_UNAVAILABLE_BODY, metricsAuthGuard, tokensMatch } from "./metrics-auth.js";
import { createPrometheusMetricsRoute } from "../api/routes/metrics.routes.js";
import { PUBLIC_ROUTES } from "../auth/auth-middleware.js";

vi.mock("../logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

interface GuardResult {
  nextCalled: boolean;
  statusCode: number | null;
  body: unknown;
  headers: Record<string, string>;
}

function runGuard(authorization?: string): GuardResult {
  const headers: Record<string, string> = {};
  if (authorization !== undefined) headers.authorization = authorization;
  const result: GuardResult = { nextCalled: false, statusCode: null, body: undefined, headers: {} };
  const response = {
    status(code: number) { result.statusCode = code; return response; },
    json(data: unknown) { result.body = data; return response; },
    setHeader(name: string, value: string) { result.headers[name.toLowerCase()] = value; return response; },
  };
  const next: NextFunction = () => { result.nextCalled = true; };
  metricsAuthGuard({ headers } as Request, response as unknown as Response, next);
  return result;
}

describe("metricsAuthGuard (F9)", () => {
  const originalEnv = process.env.METRICS_TOKEN;
  beforeEach(() => { delete process.env.METRICS_TOKEN; });
  afterEach(() => {
    if (originalEnv !== undefined) process.env.METRICS_TOKEN = originalEnv;
    else delete process.env.METRICS_TOKEN;
  });

  describe("without a configured token", () => {
    it.each([
      ["unset", undefined],
      ["empty", ""],
      ["blank", "   "],
    ])("refuses every request when METRICS_TOKEN is %s", (_label, value) => {
      if (value !== undefined) process.env.METRICS_TOKEN = value;
      for (const authorization of [undefined, "Bearer ", "Bearer anything", `Bearer ${value ?? ""}`]) {
        const result = runGuard(authorization);
        expect(result.nextCalled).toBe(false);
        expect(result.statusCode).toBe(503);
        expect(result.body).toEqual(METRICS_UNAVAILABLE_BODY);
      }
    });

    it("does not say why metrics are unavailable", () => {
      expect(JSON.stringify(METRICS_UNAVAILABLE_BODY)).not.toMatch(/token|METRICS_|config/i);
    });
  });

  describe("with a configured token", () => {
    beforeEach(() => { process.env.METRICS_TOKEN = "my-secret-token"; });

    it.each([
      ["missing", undefined],
      ["another scheme", "Basic bXktc2VjcmV0LXRva2Vu"],
      ["an empty bearer", "Bearer "],
      ["the wrong token", "Bearer wrong-token"],
      ["a shorter prefix", "Bearer my-secret"],
      ["a longer token", "Bearer my-secret-token-and-more"],
      ["a differently cased token", "Bearer MY-SECRET-TOKEN"],
      ["a token without a scheme", "my-secret-token"],
    ])("returns 401 for %s", (_label, authorization) => {
      const result = runGuard(authorization);
      expect(result.nextCalled).toBe(false);
      expect(result.statusCode).toBe(401);
      expect(result.body).toEqual({ error: "Unauthorized" });
      expect(result.headers["www-authenticate"]).toBe("Bearer");
    });

    it("accepts the exact token with the Bearer scheme in any case", () => {
      expect(runGuard("Bearer my-secret-token").nextCalled).toBe(true);
      expect(runGuard("bearer my-secret-token").nextCalled).toBe(true);
    });

    it("reads METRICS_TOKEN on each request", () => {
      expect(runGuard("Bearer my-secret-token").nextCalled).toBe(true);
      process.env.METRICS_TOKEN = "new-token";
      expect(runGuard("Bearer my-secret-token").statusCode).toBe(401);
      expect(runGuard("Bearer new-token").nextCalled).toBe(true);
      delete process.env.METRICS_TOKEN;
      expect(runGuard("Bearer new-token").statusCode).toBe(503);
    });
  });
});

describe("tokensMatch", () => {
  it("compares unequal lengths without throwing", () => {
    expect(tokensMatch("", "x")).toBe(false);
    expect(tokensMatch("short", "a-much-longer-secret-value")).toBe(false);
    expect(tokensMatch("a".repeat(10_000), "a")).toBe(false);
  });

  it("matches only identical strings", () => {
    expect(tokensMatch("same-token", "same-token")).toBe(true);
    expect(tokensMatch("same-token", "same-tokeN")).toBe(false);
    expect(tokensMatch("é", "e\u0301")).toBe(false);
  });
});

describe("configuredMetricsToken", () => {
  it("treats unset and blank values as not configured", () => {
    expect(configuredMetricsToken({})).toBeNull();
    expect(configuredMetricsToken({ METRICS_TOKEN: "" })).toBeNull();
    expect(configuredMetricsToken({ METRICS_TOKEN: " \t" })).toBeNull();
    expect(configuredMetricsToken({ METRICS_TOKEN: "abc" })).toBe("abc");
  });
});

describe("GET /metrics through the real route (F9)", () => {
  const originalEnv = process.env.METRICS_TOKEN;
  let base = "";
  let close: () => Promise<void> = async () => {};

  beforeEach(async () => {
    delete process.env.METRICS_TOKEN;
    const registry = { metrics: vi.fn().mockResolvedValue("aeolus_secret_metric 1\n") } as unknown as Registry;
    const app = express();
    app.use("/", createPrometheusMetricsRoute({ getRegistry: () => registry }));
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
    close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  });
  afterEach(async () => {
    await close();
    if (originalEnv !== undefined) process.env.METRICS_TOKEN = originalEnv;
    else delete process.env.METRICS_TOKEN;
  });

  it("serves nothing while no token is configured", async () => {
    const res = await fetch(`${base}/metrics`);
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual(METRICS_UNAVAILABLE_BODY);
    expect(text).not.toContain("aeolus_secret_metric");
  });

  it("requires the configured bearer token", async () => {
    process.env.METRICS_TOKEN = "scrape-token";
    const denied = await fetch(`${base}/metrics`, { headers: { authorization: "Bearer nope" } });
    expect(denied.status).toBe(401);
    expect(await denied.text()).not.toContain("aeolus_secret_metric");
    const allowed = await fetch(`${base}/metrics`, { headers: { authorization: "Bearer scrape-token" } });
    expect(allowed.status).toBe(200);
    expect(await allowed.text()).toContain("aeolus_secret_metric 1");
  });

  it("leaves /api/metrics/summary behind dashboard authentication", () => {
    expect(PUBLIC_ROUTES).toContainEqual({ method: "GET", path: "/metrics" });
    expect(PUBLIC_ROUTES.some((route) => route.path.startsWith("/api/metrics"))).toBe(false);
  });
});

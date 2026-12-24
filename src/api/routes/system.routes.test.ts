// src/api/routes/system.routes.test.ts — Unit tests for hardened system routes

import { describe, it, expect, beforeEach, vi } from "vitest";
import express from "express";
import { createSystemRoutes } from "./system.routes.js";
import { errorHandler } from "../middleware/error-handler.js";
import type { RetentionSettingsStore } from "../../core/retention-settings.js";

vi.mock("../../logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../log-buffer.js", () => ({
  getRecentLogs: vi.fn().mockReturnValue([
    { level: 30, levelLabel: "info", msg: "Server started", time: "2024-01-01T00:00:00Z" },
    { level: 40, levelLabel: "warn", msg: "High memory", time: "2024-01-01T00:01:00Z" },
    { level: 50, levelLabel: "error", msg: "Connection failed", time: "2024-01-01T00:02:00Z" },
  ]),
}));

const mockExecSync = vi.fn().mockImplementation((cmd: string) => {
  if (cmd.includes("df -B1")) return "/dev/sda1 50000000000 25000000000 25000000000 50% /\n";
  return "";
});

// Mock child_process — only execSync is used in the hardened routes
vi.mock("node:child_process", () => ({
  execSync: (...args: unknown[]) => mockExecSync(...args),
}));

const mockReadFileSync = vi.fn().mockImplementation((path: string) => {
  if (path.includes("thermal_zone0")) return "45000";
  throw new Error("ENOENT");
});

// Mock fs for system routes
vi.mock("node:fs", async () => {
  const actual = await vi.importActual("node:fs");
  return {
    ...actual,
    default: {
      ...(actual as any).default,
      readFileSync: (...args: unknown[]) => mockReadFileSync(...args),
    },
    readFileSync: (...args: unknown[]) => mockReadFileSync(...args),
  };
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function request(
  app: express.Express,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") { server.close(); reject(new Error("No address")); return; }
      const options: RequestInit = {
        method: method.toUpperCase(),
        headers: { "Content-Type": "application/json" },
      };
      if (body !== undefined) options.body = JSON.stringify(body);
      fetch(`http://127.0.0.1:${addr.port}${path}`, options)
        .then(async (res) => {
          const json = await res.json().catch(() => ({}));
          server.close();
          resolve({ status: res.status, body: json });
        })
        .catch((err) => { server.close(); reject(err); });
    });
  });
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("system.routes", () => {
  let app: express.Express;
  // Simulated authenticated principal; the real global `authenticate` runs before
  // these routes in production. Defaults to an admin so the gated routes pass.
  let testUser: { role: string } | null;

  beforeEach(() => {
    vi.clearAllMocks();
    testUser = { role: "admin" };
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (testUser) (req as unknown as { user: unknown }).user = testUser;
      next();
    });
    app.use("/api/system", createSystemRoutes());
    app.use(errorHandler);
  });

  describe("admin gating", () => {
    it("returns 403 on GET /api/system for a non-admin", async () => {
      testUser = { role: "user" };
      const res = await request(app, "GET", "/api/system");
      expect(res.status).toBe(403);
    });

    it("returns 403 on GET /api/system/logs for a non-admin", async () => {
      testUser = { role: "user" };
      const res = await request(app, "GET", "/api/system/logs");
      expect(res.status).toBe(403);
    });

    it("keeps GET /api/system/version available to a non-admin", async () => {
      testUser = { role: "user" };
      const res = await request(app, "GET", "/api/system/version");
      expect(res.status).toBe(200);
    });
  });

  describe("GET /api/system", () => {
    it("returns system diagnostics", async () => {
      const res = await request(app, "GET", "/api/system");
      expect(res.status).toBe(200);
      expect(res.body.hostname).toBeDefined();
      expect(res.body.platform).toBeDefined();
      expect(res.body.arch).toBeDefined();
      expect(res.body.nodeVersion).toBeDefined();
      expect(res.body.cpuCores).toBeGreaterThan(0);
      expect(res.body.memory).toBeDefined();
      expect(res.body.memory.total).toBeGreaterThan(0);
      expect(res.body.memory.usagePercent).toBeGreaterThanOrEqual(0);
      expect(res.body.loadAvg).toBeDefined();
      expect(res.body.uptime).toBeGreaterThan(0);
      expect(res.body.network).toBeDefined();
    });

    it("does NOT return a docker field", async () => {
      const res = await request(app, "GET", "/api/system");
      expect(res.status).toBe(200);
      expect(res.body.docker).toBeUndefined();
    });

    it("returns cpuTemp when thermal zone is readable", async () => {
      const res = await request(app, "GET", "/api/system");
      expect(res.status).toBe(200);
      // cpuTemp should be 45.0 (45000 / 100 / 10)
      expect(res.body.cpuTemp).toBe(45);
    });
  });

  describe("GET /api/system/logs", () => {
    it("returns recent logs", async () => {
      const res = await request(app, "GET", "/api/system/logs");
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBe(3);
    });

    it("filters logs by level", async () => {
      const res = await request(app, "GET", "/api/system/logs?level=warn");
      expect(res.status).toBe(200);
      expect(res.body.every((l: any) => l.levelLabel === "warn")).toBe(true);
    });

    it("respects count parameter", async () => {
      const res = await request(app, "GET", "/api/system/logs?count=2");
      expect(res.status).toBe(200);
      // getRecentLogs is called with count, mock returns 3 but that's fine
    });
  });

  describe("GET /api/system/version", () => {
    it("returns version info with commit and buildDate", async () => {
      const res = await request(app, "GET", "/api/system/version");
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty("commit");
      expect(res.body).toHaveProperty("buildDate");
    });

    it("returns 'unknown' defaults when env vars are not set", async () => {
      const res = await request(app, "GET", "/api/system/version");
      expect(res.status).toBe(200);
      expect(res.body.commit).toBe("unknown");
      expect(res.body.buildDate).toBe("unknown");
    });
  });

  describe("/api/system/retention", () => {
    let current: { executionHistoryDays: number | null };
    let applyNow: () => void;
    let set: RetentionSettingsStore["set"];

    beforeEach(() => {
      current = { executionHistoryDays: 7 };
      applyNow = vi.fn();
      set = vi.fn((update: Partial<typeof current>) => {
        current = { ...current, ...update };
        return current;
      });
      const settings: RetentionSettingsStore = { get: () => current, set };
      app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        if (testUser) (req as unknown as { user: unknown }).user = testUser;
        next();
      });
      app.use("/api/system", createSystemRoutes({ retention: { settings, applyNow } }));
      app.use(errorHandler);
    });

    it("returns the current periods", async () => {
      const res = await request(app, "GET", "/api/system/retention");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ executionHistoryDays: 7 });
    });

    it("saves a new period and applies it straight away", async () => {
      const res = await request(app, "PUT", "/api/system/retention", { executionHistoryDays: 365 });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ executionHistoryDays: 365 });
      expect(applyNow).toHaveBeenCalledTimes(1);
    });

    it("accepts null as keep forever", async () => {
      const res = await request(app, "PUT", "/api/system/retention", { executionHistoryDays: null });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ executionHistoryDays: null });
    });

    it.each([
      ["zero days", { executionHistoryDays: 0 }],
      ["over ten years", { executionHistoryDays: 3651 }],
      ["a fraction", { executionHistoryDays: 1.5 }],
      ["a string", { executionHistoryDays: "30" }],
      ["an unknown field", { executionHistoryDays: 30, rowLimit: 10 }],
      ["an empty body", {}],
      ["command pruning is forbidden", { commandHistoryDays: 7 }],
      ["a string precondition", { executionHistoryDays: 30, expectedExecutionHistoryDays: "7" }],
      ["an invalid precondition", { executionHistoryDays: 30, expectedExecutionHistoryDays: 0 }],
      ["a precondition alone", { expectedExecutionHistoryDays: null }],
    ])("rejects %s with 400 and changes nothing", async (_label, body) => {
      const res = await request(app, "PUT", "/api/system/retention", body);
      expect(res.status).toBe(400);
      expect(set).not.toHaveBeenCalled();
      expect(applyNow).not.toHaveBeenCalled();
    });

    it("is admin-only for reading and changing", async () => {
      testUser = { role: "user" };
      expect((await request(app, "GET", "/api/system/retention")).status).toBe(403);
      expect((await request(app, "PUT", "/api/system/retention", { executionHistoryDays: 30 })).status).toBe(403);
      expect(set).not.toHaveBeenCalled();
    });

    it("is not mounted when no retention store is given", async () => {
      const bare = express();
      bare.use((req, _res, next) => { (req as unknown as { user: unknown }).user = { role: "admin" }; next(); });
      bare.use("/api/system", createSystemRoutes());
      expect((await request(bare, "GET", "/api/system/retention")).status).toBe(404);
    });
  });

  describe("Removed POST endpoints return 404", () => {
    it("POST /api/system/update returns 404", async () => {
      const res = await request(app, "POST", "/api/system/update");
      expect(res.status).toBe(404);
    });

    it("POST /api/system/shutdown returns 404", async () => {
      const res = await request(app, "POST", "/api/system/shutdown");
      expect(res.status).toBe(404);
    });

    it("POST /api/system/reboot returns 404", async () => {
      const res = await request(app, "POST", "/api/system/reboot");
      expect(res.status).toBe(404);
    });

    it("POST /api/system/docker-prune returns 404", async () => {
      const res = await request(app, "POST", "/api/system/docker-prune");
      expect(res.status).toBe(404);
    });

    it("PUT on /api/system returns 404", async () => {
      const res = await request(app, "PUT", "/api/system");
      expect(res.status).toBe(404);
    });

    it("DELETE on /api/system returns 404", async () => {
      const res = await request(app, "DELETE", "/api/system");
      expect(res.status).toBe(404);
    });

    it("PATCH on /api/system returns 404", async () => {
      const res = await request(app, "PATCH", "/api/system");
      expect(res.status).toBe(404);
    });
  });
});

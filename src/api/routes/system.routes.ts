// src/api/routes/system.routes.ts — Host diagnostics and admin-managed settings

import { Router } from "express";
import { asyncHandler } from "../middleware/async-handler.js";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { getRecentLogs } from "../../log-buffer.js";
import { requireAdmin } from "../../auth/auth-middleware.js";
import { BadRequestError, ConflictError, ForbiddenError } from "../middleware/error-handler.js";
import { validate } from "../middleware/validate.js";
import { retentionSettingsBodySchema } from "../schemas/system.schemas.js";
import { networkingUpdate, type AutomationNetworking } from "../../security/automation-networking.js";
import logger from "../../logger.js";
import type { RetentionSettingsStore } from "../../core/retention-settings.js";

const VALID_LOG_LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"];

function getCpuTemp(): number | null {
  try {
    const raw = fs.readFileSync("/sys/class/thermal/thermal_zone0/temp", "utf-8").trim();
    const millidegrees = Number(raw);
    if (!raw || !Number.isFinite(millidegrees)) return null;
    return Math.round(millidegrees / 100) / 10;
  } catch {
    return null;
  }
}

function getDiskUsage(): { total: number; used: number; free: number; usagePercent: number } | null {
  try {
    const output = execSync("df -B1 / | tail -1", { encoding: "utf-8", timeout: 5000 });
    const parts = output.trim().split(/\s+/);
    const total = Number(parts[1]);
    const used = Number(parts[2]);
    const free = Number(parts[3]);
    // An empty or truncated df row can still reach us when tail succeeds.
    if (![total, used, free].every(Number.isFinite) || total <= 0) return null;
    const usagePercent = Math.min(100, Math.max(0, Math.round((used / total) * 100)));
    return { total, used, free, usagePercent };
  } catch {
    return null;
  }
}

function getNetworkInterfaces(): ReturnType<typeof os.networkInterfaces> {
  try {
    return os.networkInterfaces();
  } catch {
    // A restricted host may deny enumeration. Keep the network list empty
    // and the other diagnostics available without exposing the OS error.
    return {};
  }
}

interface LocalVersionInfo {
  version: string;
  commit: string;
  buildDate: string;
}

interface ReleaseCheckInfo extends LocalVersionInfo {
  latestVersion: string | null;
  updateAvailable: boolean | null;
  checkedAt: string;
  error?: string;
}

function readLocalVersionInfo(): LocalVersionInfo {
  let version = process.env.AEOLUS_VERSION || "0.0.0-dev";
  let commit = process.env.BUILD_COMMIT || "unknown";
  let buildDate = process.env.BUILD_DATE || "unknown";

  for (const candidate of [
    path.join(process.cwd(), "dist", "build-info.json"),
    path.join(process.cwd(), "build-info.json"),
  ]) {
    try {
      const info = JSON.parse(fs.readFileSync(candidate, "utf-8")) as {
        version?: string; commit?: string; buildDate?: string;
      };
      if (info.version) version = info.version;
      if (info.commit) commit = info.commit;
      if (info.buildDate) buildDate = info.buildDate;
      break;
    } catch {
      // Try the next build-info location.
    }
  }

  if (version === "0.0.0-dev") {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf-8")) as { version?: string };
      if (pkg.version) version = pkg.version;
    } catch {
      // Development/source checkouts may not have package metadata at cwd.
    }
  }

  return { version, commit, buildDate };
}

function normalizeSemver(value: string): [number, number, number] | null {
  const match = value.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isNewerSemver(latest: string, current: string): boolean | null {
  const a = normalizeSemver(latest);
  const b = normalizeSemver(current);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return false;
}

export interface SystemRouteDeps {
  networking?: Pick<AutomationNetworking, "get" | "set">;
  /** History retention, edited on the System page. Routes are omitted when absent. */
  retention?: {
    settings: RetentionSettingsStore;
    /** Apply a changed setting now rather than at the next scheduled run. */
    applyNow: () => void;
  };
}

export function createSystemRoutes(deps: SystemRouteDeps = {}): Router {
  const router = Router();

  if (deps.networking) {
    const { networking } = deps;
    const path = "/automation-networking";
    router.use(path, requireAdmin, (req, res, next) => {
      // Demo readers have access to some host diagnostics, never LAN settings.
      if (req.user?.sessionType === "public-demo") throw new ForbiddenError();
      res.set("Cache-Control", "no-store");
      next();
    });
    router.get(path, (_req, res) => { res.json(networking.get()); });
    router.put(path, validate({ body: networkingUpdate }), (req, res) => {
      const result = networking.set(req.body);
      if ("conflict" in result) throw new ConflictError("Automation networking or project availability changed. Reload and review your choices.");
      if ("error" in result) throw new BadRequestError(result.error);
      const { settings } = result;
      logger.info({
        actor: req.user?.userId, revision: settings.revision, enabled: settings.enabled,
        networks: settings.networks.length, projects: settings.projects.filter(project => project.allowed).length,
      }, "Automation networking updated");
      res.json(settings);
    });
  }

  if (deps.retention) {
    const { settings, applyNow } = deps.retention;

    /** GET /api/system/retention — how long automation execution logs are kept (admin only). */
    router.get("/retention", requireAdmin, (_req, res) => {
      res.set("Cache-Control", "no-store").json(settings.get());
    });

    /**
     * PUT /api/system/retention — change history retention (admin only).
     * Shortening it prunes old execution logs immediately. Never affects command evidence.
     */
    router.put("/retention", requireAdmin, validate({ body: retentionSettingsBodySchema }), (req, res) => {
      const { executionHistoryDays, expectedExecutionHistoryDays } = req.body;
      const updated = settings.set({ executionHistoryDays }, expectedExecutionHistoryDays);
      if (!updated) throw new ConflictError("History retention changed. Review the current setting before saving again.");
      applyNow();
      res.json(updated);
    });
  }

  /**
   * GET /api/system — host diagnostics (admin only).
   * Exposes hostname, network addresses, CPU/memory/disk and runtime details, so
   * it is restricted to admins. The version/health endpoint below stays available
   * to any authenticated user.
   */
  router.get("/", requireAdmin, (_req, res) => {
    const cpus = os.cpus();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const memoryUsagePercent = totalMem > 0
      ? Math.min(100, Math.max(0, Math.round((usedMem / totalMem) * 100)))
      : 0;

    const cpuLoad = os.loadavg();
    const disk = getDiskUsage();
    const cpuTemp = getCpuTemp();

    const networkInterfaces = getNetworkInterfaces();
    const ips: { name: string; address: string }[] = [];
    for (const [name, addrs] of Object.entries(networkInterfaces)) {
      for (const addr of addrs || []) {
        if (addr.family === "IPv4" && !addr.internal) {
          ips.push({ name, address: addr.address });
        }
      }
    }

    res.json({
      hostname: os.hostname(),
      platform: os.platform(),
      arch: os.arch(),
      nodeVersion: process.version,
      cpuModel: cpus[0]?.model || "Unknown",
      cpuCores: cpus.length,
      cpuTemp,
      loadAvg: {
        "1m": cpuLoad[0],
        "5m": cpuLoad[1],
        "15m": cpuLoad[2],
      },
      memory: {
        total: totalMem,
        used: usedMem,
        free: freeMem,
        usagePercent: memoryUsagePercent,
      },
      disk,
      network: ips,
      uptime: os.uptime(),
    });
  });

  /** GET /api/system/logs — recent application logs (admin only) */
  router.get("/logs", requireAdmin, (req, res) => {
    const rawCount = Number(req.query.count);
    const count = Number.isFinite(rawCount) && rawCount >= 1 && rawCount <= 200
      ? Math.floor(rawCount)
      : 100;
    const level = req.query.level as string | undefined;

    if (level && !VALID_LOG_LEVELS.includes(level)) {
      res.json([]);
      return;
    }

    let logs = getRecentLogs(count);
    if (level) {
      logs = logs.filter((l) => l.levelLabel === level);
    }
    res.json(logs);
  });

  /** GET /api/system/version — local build information only; no network I/O. */
  router.get("/version", (_req, res) => {
    res.json(readLocalVersionInfo());
  });

  /**
   * POST /api/system/version/check — explicit, admin-only release lookup.
   * Update checks never run merely because somebody opened the System page.
   */
  router.post("/version/check", requireAdmin, asyncHandler(async (_req, res) => {
    const local = readLocalVersionInfo();
    const checkedAt = new Date().toISOString();
    try {
      const response = await fetch(
        "https://api.github.com/repos/j-a-m-i-e-c/aeolus/releases/latest",
        {
          headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "Aeolus-update-check",
          },
          signal: AbortSignal.timeout(5000),
        },
      );
      if (response.status === 404) {
        const data: ReleaseCheckInfo = { ...local, latestVersion: null, updateAvailable: false, checkedAt };
        res.json(data);
        return;
      }
      if (!response.ok) {
        res.status(502).json({ ...local, latestVersion: null, updateAvailable: null, checkedAt, error: `GitHub returned HTTP ${response.status}` });
        return;
      }
      const release = await response.json() as { tag_name?: string };
      const latestVersion = release.tag_name ?? null;
      const updateAvailable = latestVersion ? isNewerSemver(latestVersion, local.version) : false;
      const data: ReleaseCheckInfo = { ...local, latestVersion, updateAvailable, checkedAt };
      if (updateAvailable === null) data.error = "Current or latest version is not valid semantic versioning";
      res.json(data);
    } catch (err) {
      res.status(502).json({
        ...local,
        latestVersion: null,
        updateAvailable: null,
        checkedAt,
        error: `Release check failed: ${(err as Error).message}`,
      });
    }
  }));

  return router;
}

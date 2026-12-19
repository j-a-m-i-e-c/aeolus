// src/api/routes/deployment.routes.ts — deployment history of an automation (F2-D1,
// ADR-0028), on /api/automations:
//
//   GET  /:id/deployments                     newest first, with retention usage
//   GET  /:id/deployments/:generation         one deployment with its source
//   POST /:id/deployments/:generation/pin     pin or unpin
//   POST /:id/deployments/preview             what restoring one would change; pure
//
// History is source: reading it needs read on the automation, as reading current source
// does, and responses are never cached. Pinning and preview need write, and a non-admin
// cannot act on an admin-authored automation. Preview compiles the historical source with
// today's compiler and compares; it writes, registers, publishes and emits nothing.
// Nothing here restores (D3).
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import type { Database as DatabaseType } from "better-sqlite3";
import { asyncHandler } from "../middleware/async-handler.js";
import { AppError, BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../middleware/error-handler.js";
import type { PermissionLevel } from "../../auth/permission-service.js";
import { AutomationProjectCompileError, compileAutomationProject } from "../../automations/automation-project.js";
import { encodeDeployment, type DeploymentContent } from "../../project-deployments/deployment-content.js";
import type { DeploymentStore } from "../../project-deployments/deployment-store.js";
import type { ActivationService } from "../../project-deployments/activation-service.js";
import type { RoleBindings } from "../../project-package/role-bindings.js";
import type { PackageRole } from "../../project-package/package-codec.js";
import logger from "../../logger.js";

/** Preview compiles running at once; more get 503. */
export const MAX_CONCURRENT_PREVIEWS = 2;
const MAX_PROBLEMS = 20;

export interface DeploymentRouteOptions {
  db: DatabaseType;
  deployments: DeploymentStore;
  requireAutomation: (level: PermissionLevel) => RequestHandler;
  roleBindings?: Pick<RoleBindings, "evaluate">;
  /** Runtime status and the active generation (F2-D2). */
  activation?: Pick<ActivationService, "status" | "activeGeneration">;
  publicDemo?: boolean;
}

const pinBodySchema = z.object({ pinned: z.boolean() }).strict();
const previewBodySchema = z.object({
  fromGeneration: z.number().int().min(1),
  /** Keep the current trigger and condition pair (the default), or take the historical pair. */
  trigger: z.enum(["current", "historical"]).default("current"),
}).strict();

function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader("Cache-Control", "no-store");
  next();
}

function generationOf(req: Request): number {
  const value = Number(req.params.generation);
  if (!Number.isInteger(value) || value < 1) throw new BadRequestError("generation must be a positive integer");
  return value;
}

type FileChange = "unchanged" | "changed" | "added" | "removed";

function diffFiles(current: DeploymentContent["project"]["files"], candidate: DeploymentContent["project"]["files"]) {
  const before = new Map(current.map((file) => [file.path, file.content]));
  const after = new Map(candidate.map((file) => [file.path, file.content]));
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  return paths.map((path) => {
    const a = before.get(path);
    const b = after.get(path);
    const change: FileChange = a === undefined ? "added" : b === undefined ? "removed" : a === b ? "unchanged" : "changed";
    return {
      path, change,
      currentBytes: a === undefined ? null : Buffer.byteLength(a, "utf8"),
      restoredBytes: b === undefined ? null : Buffer.byteLength(b, "utf8"),
    };
  });
}

const rolesOf = (content: DeploymentContent): PackageRole[] =>
  ((content.declarations?.requirements as { roles?: PackageRole[] } | undefined)?.roles) ?? [];

export function createDeploymentRoutes(options: DeploymentRouteOptions): Router {
  const router = Router();
  const { db, deployments } = options;
  let previewsRunning = 0;

  const guard: RequestHandler = (_req, _res, next) => next(options.publicDemo ? new ForbiddenError("Deployment history is not available in the public demo") : undefined);
  const ruleOf = (id: string) => db.prepare("SELECT id, rule_type, enabled, revision, authored_unrestricted FROM automation_rules WHERE id = ?").get(id) as
    { id: string; rule_type: string | null; enabled: number; revision: number; authored_unrestricted: number } | undefined;
  /** Mutating history follows the edit rule: a non-admin cannot change an admin-authored automation. */
  const mayChange = (req: Request, rule: { authored_unrestricted: number }) => {
    if (rule.authored_unrestricted === 1 && req.user?.role !== "admin") throw new ForbiddenError();
  };

  /** GET /:id/deployments — newest first; `before` and `limit` page through it. */
  router.get("/:id/deployments", guard, noStore, options.requireAutomation("read"), (req, res) => {
    const id = String(req.params.id);
    const rule = ruleOf(id);
    if (!rule) throw new NotFoundError("Automation not found");
    const before = req.query.before === undefined ? undefined : Number(req.query.before);
    const limit = req.query.limit === undefined ? undefined : Number(req.query.limit);
    if (before !== undefined && (!Number.isInteger(before) || before < 1)) throw new BadRequestError("before must be a positive integer");
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new BadRequestError("limit must be a positive integer");
    const supported = rule.rule_type === "script";
    res.json({
      automationId: id,
      supported,
      revision: rule.revision,
      activeGeneration: options.activation?.activeGeneration(id) ?? null,
      /** "running", "stopped", "not-running" (with a reason) or "paused" by a drain; null before startup. */
      runtime: options.activation?.status(id) ?? null,
      deployments: supported ? deployments.list(id, { before, limit }) : [],
      usage: deployments.usage(id),
    });
  });

  /** GET /:id/deployments/:generation — one deployment, with its source. */
  router.get("/:id/deployments/:generation", guard, noStore, options.requireAutomation("read"), (req, res) => {
    const id = String(req.params.id);
    if (!ruleOf(id)) throw new NotFoundError("Automation not found");
    const deployment = deployments.get(id, generationOf(req));
    if (!deployment) throw new NotFoundError("Deployment not found");
    res.json(deployment);
  });

  /** POST /:id/deployments/:generation/pin — `{ pinned }`. Does not advance the revision. */
  router.post("/:id/deployments/:generation/pin", guard, noStore, options.requireAutomation("write"), (req, res) => {
    const id = String(req.params.id);
    const rule = ruleOf(id);
    if (!rule) throw new NotFoundError("Automation not found");
    mayChange(req, rule);
    const generation = generationOf(req);
    const { pinned } = pinBodySchema.parse(req.body);
    const updated = deployments.setPinned(id, generation, pinned);
    if (!updated) throw new NotFoundError("Deployment not found");
    logger.info({ automationId: id, generation, pinned, actor: req.user?.userId }, pinned ? "Deployment pinned" : "Deployment unpinned");
    res.json({ deployment: updated, usage: deployments.usage(id) });
  });

  /**
   * POST /:id/deployments/preview — what restoring `fromGeneration` would change, from
   * the current stored state: files, trigger and condition, package declarations, how
   * current bindings fill its roles, whether its source compiles today, and its Project
   * API against the published snapshot. Writes nothing.
   */
  router.post("/:id/deployments/preview", guard, noStore, options.requireAutomation("write"), asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const rule = ruleOf(id);
    if (!rule) throw new NotFoundError("Automation not found");
    mayChange(req, rule);
    if (rule.rule_type !== "script") {
      const error = new ConflictError("Only Automation Projects have deployment history");
      error.details = { reason: "not-a-project" };
      throw error;
    }
    const body = previewBodySchema.parse(req.body);
    const from = deployments.get(id, body.fromGeneration);
    if (!from) throw new NotFoundError("Deployment not found");
    const current = deployments.currentContent(id)!;

    const pair = body.trigger === "historical" ? from.content : current.content;
    const candidate = encodeDeployment({ ...from.content, trigger: pair.trigger, condition: pair.condition });

    if (previewsRunning >= MAX_CONCURRENT_PREVIEWS) {
      const busy = new AppError(503, "Too many previews are being compiled; try again shortly");
      busy.details = { reason: "busy" };
      throw busy;
    }
    previewsRunning += 1;
    let compile: { ok: true; api: { contentHash: string; routes: string[] } | null } | { ok: false; problems: Array<{ path?: string; line: number; column: number; message: string }> };
    try {
      const compiled = await compileAutomationProject({
        files: candidate.content.project.files.map(({ path, content }) => ({ path, content })),
        logicEntry: candidate.content.project.logicEntry,
        uiEntry: candidate.content.project.uiEntry,
      });
      compile = { ok: true, api: compiled.api ? { contentHash: compiled.api.contentHash, routes: compiled.api.routes.map((r) => r.id) } : null };
    } catch (error) {
      if (!(error instanceof AutomationProjectCompileError)) throw error;
      compile = { ok: false, problems: error.details.slice(0, MAX_PROBLEMS).map((d) => ({ ...(d.path ? { path: d.path } : {}), line: d.line, column: d.column, message: d.message })) };
    } finally {
      previewsRunning -= 1;
    }

    const currentRoles = rolesOf(current.content);
    const candidateRoles = rolesOf(candidate.content);
    const bindings = options.roleBindings?.evaluate(id, candidateRoles) ?? [];
    const activationProblems = bindings
      .filter((binding) => !binding.optional && binding.status !== "bound")
      .map((binding) => ({ role: binding.role, message: binding.problem ?? "This required role is not bound to a device" }));
    const published = db.prepare(`SELECT a.published_snapshot_id AS snapshotId, s.content_hash AS contentHash
        FROM project_apis a LEFT JOIN project_api_snapshots s ON s.id = a.published_snapshot_id WHERE a.automation_id = ?`)
      .get(id) as { snapshotId: string | null; contentHash: string | null } | undefined;
    const candidateApi = compile.ok ? compile.api : null;

    res.json({
      automationId: id,
      /** Send this as If-Match when restoring (D3); a change after the preview is a 409 then. */
      basedOnRevision: rule.revision,
      enabled: rule.enabled === 1,
      fromGeneration: from.generation,
      currentGeneration: deployments.newest(id)?.generation ?? null,
      candidateFingerprint: candidate.fingerprint,
      identicalToCurrent: candidate.fingerprint === current.fingerprint,
      compile: compile.ok ? { ok: true } : compile,
      files: diffFiles(current.content.project.files, candidate.content.project.files),
      entries: {
        logicEntry: { current: current.content.project.logicEntry, restored: candidate.content.project.logicEntry },
        uiEntry: { current: current.content.project.uiEntry, restored: candidate.content.project.uiEntry },
      },
      trigger: {
        selected: body.trigger,
        current: { trigger: current.content.trigger, condition: current.content.condition },
        historical: { trigger: from.content.trigger, condition: from.content.condition },
        differs: JSON.stringify([current.content.trigger, current.content.condition]) !== JSON.stringify([from.content.trigger, from.content.condition]),
      },
      declarations: {
        current: current.content.declarations?.package ?? null,
        restored: candidate.content.declarations?.package ?? null,
        rolesAdded: candidateRoles.filter((r) => !currentRoles.some((c) => c.name === r.name)).map((r) => r.name),
        rolesRemoved: currentRoles.filter((c) => !candidateRoles.some((r) => r.name === c.name)).map((c) => c.name),
      },
      bindings,
      activation: { ready: activationProblems.length === 0, problems: activationProblems },
      api: {
        declares: candidateApi !== null,
        contentHash: candidateApi?.contentHash ?? null,
        routes: candidateApi?.routes ?? [],
        published: Boolean(published?.snapshotId),
        publishedContentHash: published?.contentHash ?? null,
        matchesPublished: Boolean(published?.contentHash && candidateApi && candidateApi.contentHash === published.contentHash),
        /** A restore never publishes; serving the restored handlers needs an admin to publish them. */
        republishRequired: Boolean(published?.snapshotId && candidateApi && candidateApi.contentHash !== published.contentHash),
      },
    });
  }));

  return router;
}

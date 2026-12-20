// src/api/routes/deployment.routes.ts — deployment history of an automation (F2-D1,
// ADR-0028), on /api/automations:
//
//   GET  /:id/deployments                     newest first, with retention usage
//   GET  /:id/deployments/:generation         one deployment with its source
//   POST /:id/deployments/:generation/pin     pin or unpin
//   POST /:id/deployments/preview             what restoring one would change; pure
//   POST /:id/deployments/:generation/restore restore it as a new deployment (F2-D3)
//
// History is source: reading it needs read on the automation, as reading current source
// does, and responses are never cached. Pinning, preview and restore need write, and a
// non-admin cannot act on an admin-authored automation. Preview compiles the historical
// source with today's compiler and compares; it writes, registers, publishes and emits
// nothing.
//
// A restore is a forward deployment (ADR-0028): a new generation with the old source and
// package declarations, `origin: "restored"`, advancing the revision. It keeps the current
// trigger and condition unless the historical pair is chosen, keeps current bindings
// (removing only those of roles the restored version no longer declares), and touches no
// runtime state, evidence, command, credential, grant or published API snapshot. An
// enabled automation is drained first, under the activation service's restore lease, so
// no other save, enable or restore can reactivate it meanwhile and two versions never run
// at once. Any refusal after the drain reconciles the active version again.
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import type { Database as DatabaseType } from "better-sqlite3";
import { asyncHandler } from "../middleware/async-handler.js";
import { AppError, BadRequestError, ForbiddenError, NotFoundError } from "../middleware/error-handler.js";
import { mutationIdFromRequest, requireIfMatchRevision } from "../middleware/revision-precondition.js";
import type { PermissionLevel } from "../../auth/permission-service.js";
import { AutomationProjectCompileError, compileAutomationProject, saveAutomationProject, type CompiledAutomationProject } from "../../automations/automation-project.js";
import { encodeDeployment, type DeploymentContent } from "../../project-deployments/deployment-content.js";
import type { DeploymentStore } from "../../project-deployments/deployment-store.js";
import { DEFAULT_DRAIN_TIMEOUT_MS, MAX_DRAIN_TIMEOUT_MS, type ActivationService, type RuntimeStatus } from "../../project-deployments/activation-service.js";
import { MAX_DEPLOYMENT_NOTE_LENGTH } from "../../db/migrations/028-deployment-notes.js";
import type { RoleBindings } from "../../project-package/role-bindings.js";
import type { PackageRole } from "../../project-package/package-codec.js";
import { eventBus, CONFIGURATION_INVALIDATED } from "../../core/event-bus.js";
import logger from "../../logger.js";
import { planEventReductions, withDeploymentReevaluation } from "../../event-subscriptions/re-evaluation.js";

/** Preview compiles running at once; more get 503. */
export const MAX_CONCURRENT_PREVIEWS = 2;
const MAX_PROBLEMS = 20;

export interface DeploymentRouteOptions {
  db: DatabaseType;
  deployments: DeploymentStore;
  requireAutomation: (level: PermissionLevel) => RequestHandler;
  roleBindings?: Pick<RoleBindings, "evaluate" | "write" | "isInstalledPackage">;
  /**
   * The activation authority (F2-D2): runtime status, the active generation, and for
   * restore (F2-D3) the restore lease. Without it, restore is unavailable.
   */
  activation?: Pick<ActivationService, "status" | "activeGeneration"> & Partial<Pick<ActivationService, "beginRestore" | "restoring" | "runningCount">>;
  publicDemo?: boolean;
}

const pinBodySchema = z.object({ pinned: z.boolean() }).strict();
const previewBodySchema = z.object({
  fromGeneration: z.number().int().min(1),
  /** Keep the current trigger and condition pair (the default), or take the historical pair. */
  trigger: z.enum(["current", "historical"]).default("current"),
}).strict();
const restoreBodySchema = z.object({
  trigger: z.enum(["current", "historical"]).default("current"),
  /** Why, recorded immutably on the new deployment. */
  note: z.string().trim().min(1).max(MAX_DEPLOYMENT_NOTE_LENGTH).optional(),
  /** Restore it disabled: for a version whose required roles current bindings cannot fill. */
  disable: z.boolean().default(false),
  /** How long to wait for running executions of an enabled automation. */
  drainTimeoutMs: z.number().int().min(0).max(MAX_DRAIN_TIMEOUT_MS).default(DEFAULT_DRAIN_TIMEOUT_MS),
}).strict();

/** A refusal with `details.reason`, and the runtime the automation was left in when known. */
function refusal(status: number, message: string, details: Record<string, unknown>): AppError {
  const error = new AppError(status, message);
  error.details = details;
  return error;
}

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
  const notAProject = () => refusal(409, "Only Automation Projects have deployment history", { reason: "not-a-project" });
  const revisionChanged = (revision: number | null) =>
    refusal(409, "This automation changed on the server after the preview, so nothing was restored. Preview it again.", { reason: "revision-changed", revision });
  const hasTable = (name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

  type Problem = { path?: string; line: number; column: number; message: string };
  /** Compile a candidate with today's compiler. Previews and restores share the concurrency limit. */
  async function compileCandidate(content: DeploymentContent): Promise<{ ok: true; compiled: CompiledAutomationProject } | { ok: false; problems: Problem[] }> {
    if (previewsRunning >= MAX_CONCURRENT_PREVIEWS) {
      throw refusal(503, "Too many previews are being compiled; try again shortly", { reason: "busy" });
    }
    previewsRunning += 1;
    try {
      const compiled = await compileAutomationProject({
        files: content.project.files.map(({ path, content: text }) => ({ path, content: text })),
        logicEntry: content.project.logicEntry,
        uiEntry: content.project.uiEntry,
      });
      return { ok: true, compiled };
    } catch (error) {
      if (!(error instanceof AutomationProjectCompileError)) throw error;
      return { ok: false, problems: error.details.slice(0, MAX_PROBLEMS).map((d) => ({ ...(d.path ? { path: d.path } : {}), line: d.line, column: d.column, message: d.message })) };
    } finally {
      previewsRunning -= 1;
    }
  }

  /** Required roles of `roles` that current bindings cannot fill now. */
  const bindingProblems = (id: string, roles: PackageRole[]) => (options.roleBindings?.evaluate(id, roles) ?? [])
    .filter((binding) => !binding.optional && binding.status !== "bound")
    .map((binding) => ({ role: binding.role, message: binding.problem ?? "This required role is not bound to a device" }));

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
    if (rule.rule_type !== "script") throw notAProject();
    const body = previewBodySchema.parse(req.body);
    const from = deployments.get(id, body.fromGeneration);
    if (!from) throw new NotFoundError("Deployment not found");
    const current = deployments.currentContent(id)!;

    const pair = body.trigger === "historical" ? from.content : current.content;
    const candidate = encodeDeployment({ ...from.content, trigger: pair.trigger, condition: pair.condition });

    const result = await compileCandidate(candidate.content);
    const compile = result.ok
      ? { ok: true as const, api: result.compiled.api ? { contentHash: result.compiled.api.contentHash, routes: result.compiled.api.routes.map((r) => r.id) } : null }
      : result;

    const currentRoles = rolesOf(current.content);
    const candidateRoles = rolesOf(candidate.content);
    const bindings = options.roleBindings?.evaluate(id, candidateRoles) ?? [];
    const activationProblems = bindingProblems(id, candidateRoles);
    const published = db.prepare(`SELECT a.published_snapshot_id AS snapshotId, s.content_hash AS contentHash
        FROM project_apis a LEFT JOIN project_api_snapshots s ON s.id = a.published_snapshot_id WHERE a.automation_id = ?`)
      .get(id) as { snapshotId: string | null; contentHash: string | null } | undefined;
    const candidateApi = compile.ok ? compile.api : null;

    res.json({
      automationId: id,
      /** Send this as If-Match when restoring; a change after the preview is a 409 then. */
      basedOnRevision: rule.revision,
      enabled: rule.enabled === 1,
      /** Executions running now: restoring an enabled automation waits for them to finish. */
      running: options.activation?.runningCount?.(id) ?? 0,
      runtime: options.activation?.status(id) ?? null,
      /** Another restore holds the automation now; a restore would be refused. */
      restoring: options.activation?.restoring?.(id) ?? false,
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

  /**
   * POST /:id/deployments/:generation/restore — `{ trigger?, note?, disable?, drainTimeoutMs? }`
   * with the previewed revision as If-Match. Creates a new deployment from that version,
   * drains an enabled automation first, and returns the new deployment and `runtime`.
   */
  router.post("/:id/deployments/:generation/restore", guard, noStore, options.requireAutomation("write"), asyncHandler(async (req, res) => {
    const activation = options.activation;
    if (!activation?.beginRestore) throw refusal(409, "Restore is not available on this installation", { reason: "restore-unavailable" });
    const id = String(req.params.id);
    const rule = ruleOf(id);
    if (!rule) throw new NotFoundError("Automation not found");
    mayChange(req, rule);
    if (rule.rule_type !== "script") throw notAProject();
    const generation = generationOf(req);
    const expectedRevision = requireIfMatchRevision(req);
    const body = restoreBodySchema.parse(req.body ?? {});
    if (rule.revision !== expectedRevision) throw revisionChanged(rule.revision);
    const from = deployments.get(id, generation);
    if (!from) throw new NotFoundError("Deployment not found");

    const current = deployments.currentContent(id)!;
    const pair = body.trigger === "historical" ? from.content : current.content;
    const candidate = encodeDeployment({ ...from.content, trigger: pair.trigger, condition: pair.condition });
    if (candidate.fingerprint === current.fingerprint) {
      throw refusal(409, "The automation already runs exactly this version, so there is nothing to restore", { reason: "already-current" });
    }
    if (!candidate.content.declarations && options.roleBindings?.isInstalledPackage(id)) {
      throw refusal(409, "This version has no package declarations, and an installed package must keep them", { reason: "declarations-required" });
    }
    const roles = rolesOf(candidate.content);
    const actor = req.user?.userId ?? "unknown";

    // From here until end(), no other save, enable or restore can activate this automation.
    const lease = activation.beginRestore(id);
    let failure: unknown = null;
    let restored: { generation: number; revision: number } | null = null;
    try {
      const compiled = await compileCandidate(candidate.content);
      if (!compiled.ok) {
        throw refusal(422, "This version does not compile with today's compiler, so it was not restored", { reason: "compile-failed", problems: compiled.problems });
      }
      if (rule.enabled === 1 && !body.disable) {
        const problems = bindingProblems(id, roles);
        if (problems.length) {
          throw refusal(409, "A required role of this version is not bound to a usable device. Bind it, or restore it disabled.", { reason: "bindings-incomplete", problems });
        }
      }
      const drained = await lease.drain(body.drainTimeoutMs);
      if (!drained.idle) {
        throw refusal(409, `Executions were still running after ${drained.timeoutMs} ms, so nothing was restored and the current version runs again`, {
          reason: "drain-timeout", running: drained.running, timeoutMs: drained.timeoutMs,
        });
      }
      // F3-E2: the approvals the restored version ends, journaled with the restore as one
      // intent. Restoring a digest an approval was made for never brings that approval back;
      // only an approval that still matches stays.
      const reevaluation = planEventReductions(db, id, compiled.compiled.events, Date.now(), actor, "restore");
      restored = withDeploymentReevaluation(db, reevaluation, () => {
        const now = db.prepare("SELECT revision, enabled FROM automation_rules WHERE id = ?").get(id) as { revision: number; enabled: number } | undefined;
        if (!now) throw new NotFoundError("Automation not found");
        if (now.revision !== expectedRevision) throw revisionChanged(now.revision);
        if (now.enabled === 1 && !body.disable) {
          const problems = bindingProblems(id, roles);
          if (problems.length) {
            throw refusal(409, "A required role of this version is not bound to a usable device. Bind it, or restore it disabled.", { reason: "bindings-incomplete", problems });
          }
        }
        const c = compiled.compiled;
        const { trigger, condition } = candidate.content;
        db.prepare(`UPDATE automation_rules
          SET script_source = ?, compiled_js = ?, structured_metadata = NULL, ui_source = ?, compiled_ui = ?,
              trigger_type = ?, trigger_topic = ?, cron_expression = ?, condition_type = ?, condition_value = ?,
              enabled = CASE WHEN ? = 1 THEN 0 ELSE enabled END, revision = revision + 1
          WHERE id = ? AND revision = ?`)
          .run(c.logicSource, c.compiledJs, c.uiSource, c.compiledUi,
            trigger.type, trigger.topic, trigger.cronExpression, condition?.type ?? null, condition?.value ?? null,
            body.disable ? 1 : 0, id, expectedRevision);
        saveAutomationProject(db, id, c);
        writeDeclarations(id, candidate.content.declarations, actor);
        removeUndeclaredBindings(id, roles, actor);
        const capture = lease.commit({ origin: "restored", actor, restoredFromGeneration: from.generation, note: body.note ?? null });
        if (!capture?.created || capture.fingerprint !== candidate.fingerprint) {
          throw new Error("The stored version after the restore does not match the version chosen");
        }
        return { generation: capture.generation, revision: expectedRevision + 1 };
      });
    } catch (error) {
      failure = error;
    }
    // Reconciles the restored version, or the current one again after a refusal.
    const runtime: RuntimeStatus | null = lease.end();
    if (failure || !restored) {
      if (failure instanceof AppError) failure.details = { ...((failure.details as Record<string, unknown> | undefined) ?? {}), runtime };
      logger.warn({ automationId: id, fromGeneration: from.generation, actor, error: failure instanceof Error ? failure.message : String(failure) }, "Restore refused");
      throw failure;
    }
    eventBus.emit(CONFIGURATION_INVALIDATED, { resource: "automation", id, revision: restored.revision, mutationId: mutationIdFromRequest(req) });
    logger.info({ automationId: id, fromGeneration: from.generation, generation: restored.generation, trigger: body.trigger, disabled: body.disable, actor, noted: body.note !== undefined }, "Deployment restored");
    const deployment = deployments.get(id, restored.generation)!;
    const { content: _content, ...summary } = deployment;
    res.json({ automationId: id, revision: restored.revision, deployment: summary, runtime });
  }));

  /** Write a restored version's package declarations, keeping the original install provenance. */
  function writeDeclarations(id: string, declarations: DeploymentContent["declarations"], actor: string): void {
    if (!hasTable("automation_package_metadata")) return;
    if (!declarations) {
      db.prepare("DELETE FROM automation_package_metadata WHERE automation_id = ?").run(id);
      return;
    }
    const meta = declarations.package;
    db.prepare(`INSERT INTO automation_package_metadata
        (automation_id, package_id, name, version, description, license, requirements, updated_by, updated_at)
        VALUES (@id, @packageId, @name, @version, @description, @license, @requirements, @actor, @at)
        ON CONFLICT(automation_id) DO UPDATE SET package_id = excluded.package_id, name = excluded.name,
          version = excluded.version, description = excluded.description, license = excluded.license,
          requirements = excluded.requirements, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
      .run({
        id, packageId: meta.id, name: meta.name, version: meta.version,
        description: meta.description ?? null, license: meta.license ?? null,
        requirements: JSON.stringify(declarations.requirements), actor, at: Date.now(),
      });
  }

  /** Bindings stay current: only a role the restored version no longer declares loses its binding. */
  function removeUndeclaredBindings(id: string, roles: PackageRole[], actor: string): void {
    if (!hasTable("automation_role_bindings")) return;
    const bound = db.prepare("SELECT role FROM automation_role_bindings WHERE automation_id = ?").pluck().all(id) as string[];
    const removed = bound.filter((role) => !roles.some((declared) => declared.name === role));
    if (removed.length === 0) return;
    if (options.roleBindings) options.roleBindings.write(id, Object.fromEntries(removed.map((role) => [role, null])), actor, Date.now());
    else for (const role of removed) db.prepare("DELETE FROM automation_role_bindings WHERE automation_id = ? AND role = ?").run(id, role);
  }

  return router;
}

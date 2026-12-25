// src/api/routes/project-package.routes.ts — Portable Automation Projects (F1, checkpoints 2 and 3).
//
// Two routers:
//   - on /api/automations: an automation's package metadata, its export, and its device
//     role bindings;
//   - on /api/project-packages: inspecting a package, the inert Library, and installing a
//     Library entry as a new, disabled automation. Admin only.
//
// Nothing here enables, registers, publishes or runs anything. Inspect writes nothing.
// Importing stores the verified document in library_projects and nothing else. Installing
// creates a disabled automation with its metadata and bindings, registers no rule, and
// creates no Project API record, client, key or grant; enabling is the existing toggle,
// which refuses while a required role is not usable. Package bodies use their own media
// type and a 2 MiB text parser, so the general 1 MiB JSON limit is unchanged.
import { randomUUID } from "node:crypto";
import express, { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import type { Database as DatabaseType } from "better-sqlite3";
import { asyncHandler } from "../middleware/async-handler.js";
import { AppError, ConflictError, ForbiddenError, NotFoundError } from "../middleware/error-handler.js";
import { mutationIdFromRequest, requireIfMatchRevision } from "../middleware/revision-precondition.js";
import { eventBus, CONFIGURATION_INVALIDATED } from "../../core/event-bus.js";
import type { PermissionLevel } from "../../auth/permission-service.js";
import { AUTOMATION_TRIGGER_TYPES, type Device } from "../../core/types.js";
import { eventContractsFromFiles, type EventContracts } from "../../automations/event-contracts.js";
import { readAutomationProject, AutomationProjectCompileError, compileAutomationProject, type AutomationProject, type CompiledAutomationProject } from "../../automations/automation-project.js";
import type { AuthorizationScope } from "../../automations/automation-scope-resolver.js";
import { resolveTriggerConfig } from "./automation-trigger.js";
import { checkInstallation, installationReceipt } from "./installation-receipt.js";
import { insertScriptAutomation } from "./script-create.js";
import { deviceProblem, type RoleBindings } from "../../project-package/role-bindings.js";
import type { ActivationService } from "../../project-deployments/activation-service.js";
import {
  decodeProjectPackage,
  MAX_PACKAGE_BYTES,
  PACKAGE_FILE_EXTENSION,
  parseDeclarations,
  type PackageDocument,
  type PackageProblem,
  type PackageSummary,
} from "../../project-package/package-codec.js";
import { createPackageStore, PackageStoreError, type Actor, type PackageStoreReason } from "../../project-package/package-store.js";
import logger from "../../logger.js";

export const PACKAGE_MEDIA_TYPE = "application/vnd.aeolus.project-package+json";
/** Compile checks running at once; more get 503. Each is an in-memory esbuild run. */
export const MAX_CONCURRENT_COMPILE_CHECKS = 2;
const MAX_CANDIDATES_PER_ROLE = 50;
const MAX_PROBLEM_CHARS = 300;

/** Shown with every inspected or stored package. */
const NOTICES = [
  "Checksums show the package has not changed since it was exported. They do not show who wrote it.",
  "The credential check finds known key shapes only. It cannot prove the source holds no secrets; read it before you install it.",
  "Installed code runs with the authority of the automation it becomes, and can command any device that automation can reach.",
];
/** The trust decision enabling an installed automation is. Returned with every install. */
export const TRUST_NOTICE = "Imported projects contain executable automation code. Enabling this project allows it to run using your installation's automation permissions, including controlling physical devices and accessing permitted network and event capabilities. Device bindings configure which hardware the project expects; they do not restrict all other capabilities. Review the source and enable only projects you trust.";
const API_NOTICE = "The package declares a Project API. It stays unpublished here until an admin publishes it from Endpoints with a local slug, and no client, key or grant comes with it.";

const STATUS: Record<PackageStoreReason, number> = {
  "not-found": 404,
  "not-a-project": 409,
  "has-condition": 409,
  "no-package-metadata": 409,
  "revision-changed": 409,
  "version-conflict": 409,
  "stored-package-invalid": 409,
  invalid: 422,
};

function storeError(error: unknown): never {
  if (error instanceof PackageStoreError) {
    const mapped = new AppError(STATUS[error.reason], error.message);
    mapped.details = { reason: error.reason, ...(error.problems.length ? { problems: error.problems } : {}), ...(error.libraryId ? { libraryId: error.libraryId } : {}) };
    throw mapped;
  }
  throw error;
}

function refused(stage: "validation" | "compile", problems: PackageProblem[]): AppError {
  const error = new AppError(422, "The package was refused");
  error.details = { reason: "package-refused", stage, problems };
  return error;
}

function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader("Cache-Control", "no-store");
  next();
}

const actorOf = (req: Request): Actor => ({ userId: req.user?.userId ?? "unknown", username: req.user?.username ?? "unknown" });

/** A package upload: the document itself as the body, in its own media type, at most 2 MiB. */
const packageBody: RequestHandler[] = [
  (req, _res, next) => {
    if (!req.is(PACKAGE_MEDIA_TYPE)) {
      next(new AppError(415, `Send the package document as ${PACKAGE_MEDIA_TYPE}`));
      return;
    }
    next();
  },
  express.text({ type: PACKAGE_MEDIA_TYPE, limit: MAX_PACKAGE_BYTES }),
];

const projectOf = (document: PackageDocument): AutomationProject => ({
  files: document.project.files.map(({ path, content }) => ({ path, content })),
  logicEntry: document.project.logicEntry,
  uiEntry: document.project.uiEntry,
});

// Response fields only. The portable document and its checksum are unchanged.
// Never look up installation-specific bindings, approvals or producer ids.
function eventSummary(events: EventContracts | null) {
  return events ? {
    publishes: Array.from(events.publishes.values(), ({ name, version }) => ({ name, version })),
    subscribes: events.subscribes.map(({ alias, event, version }) => ({ alias, event, version })),
  } : undefined;
}

function savedEvents(files: readonly { path: string; content: string }[]) {
  try {
    return eventSummary(eventContractsFromFiles(files));
  } catch (error) {
    // Older library entries can predate contract validation. Keep their source readable.
    if (error instanceof AutomationProjectCompileError) return null;
    throw error;
  }
}

/**
 * Compiling packages, at most two at a time across inspect, import and install. Bundling
 * resolves and transforms source; it never evaluates it. Throws a 422 with the problems.
 */
function createPackageCompiler() {
  let running = 0;
  async function compile(project: AutomationProject): Promise<CompiledAutomationProject> {
    if (running >= MAX_CONCURRENT_COMPILE_CHECKS) {
      const busy = new AppError(503, "Too many packages are being checked; try again shortly");
      busy.details = { reason: "busy" };
      throw busy;
    }
    running += 1;
    try {
      return await compileAutomationProject(project);
    } catch (error) {
      if (error instanceof AutomationProjectCompileError) {
        throw refused("compile", error.details.slice(0, 20).map((detail) => ({
          ...(detail.path ? { at: detail.path } : {}),
          message: `${detail.line}:${detail.column} ${detail.message}`.slice(0, MAX_PROBLEM_CHARS),
        })));
      }
      throw error;
    } finally {
      running -= 1;
    }
  }
  /** Decode, then compile-check. */
  async function check(text: unknown): Promise<{ document: PackageDocument; summary: PackageSummary & { events: ReturnType<typeof eventSummary> } }> {
    const decoded = decodeProjectPackage(text);
    if (!decoded.ok) throw refused("validation", decoded.problems);
    const compiled = await compile(projectOf(decoded.document));
    return { document: decoded.document, summary: { ...decoded.summary, events: eventSummary(compiled.events) } };
  }
  return { compile, check };
}

function bindingsRefused(problems: Array<{ role: string; message: string }>): AppError {
  const error = new AppError(422, "The device bindings were refused");
  error.details = { reason: "invalid-bindings", problems };
  return error;
}

const ROLE_KEY = z.string().min(1).max(32);
const DEVICE_ID = z.string().min(1).max(255);
const submissionId = z.string().regex(/^[0-9a-f]{32}$/);
const installBodySchema = z.object({
  submission: z.object({ id: submissionId, digest: z.string().regex(/^[0-9a-f]{64}$/) }).strict().optional(),
  name: z.string().trim().min(1).max(200).optional(),
  /** The trigger, reviewed for this site. Required: a package's topic is only a suggestion. */
  trigger: z.object({
    type: z.enum(AUTOMATION_TRIGGER_TYPES),
    topic: z.string().max(500).optional(),
    cronExpression: z.string().max(200).optional(),
  }).strict(),
  bindings: z.record(ROLE_KEY, DEVICE_ID).optional(),
}).strict();
const bindingsBodySchema = z.object({ bindings: z.record(ROLE_KEY, DEVICE_ID.nullable()) }).strict();

function notices(document: PackageDocument): string[] {
  return document.project.files.some((file) => file.path === "api/routes.json") ? [...NOTICES, API_NOTICE] : NOTICES;
}

// ─── /api/automations/:id/package… ───────────────────────────────────────────

export interface AutomationPackageRouteOptions {
  db: DatabaseType;
  requireAutomation: (level: PermissionLevel) => RequestHandler;
  roleBindings: RoleBindings;
  /** The automation's authorization scope: a scoped automation may bind only devices its tab exposes. */
  scopeOf?: (automationId: string) => AuthorizationScope;
  /** Local devices, for the binding candidates the activation review offers. Read only. */
  devices?: () => Device[];
  /**
   * The activation authority (F2-D2): package declarations are deployable, so a metadata
   * change is a new active deployment, and the running rule takes its generation.
   */
  activation?: Pick<ActivationService, "commit" | "reconcile">;
  publicDemo?: boolean;
}

export function createAutomationPackageRoutes(options: AutomationPackageRouteOptions): Router {
  const router = Router();
  const store = createPackageStore(options.db);
  const guard: RequestHandler = (_req, _res, next) => next(options.publicDemo ? new ForbiddenError("Packages are not available in the public demo") : undefined);

  /** GET /api/automations/:id/package-metadata — the package identity and requirements set on an automation. */
  router.get("/:id/package-metadata", guard, noStore, options.requireAutomation("read"), (req, res) => {
    const metadata = store.getMetadata(String(req.params.id));
    if (!metadata) throw new NotFoundError("This automation has no package metadata");
    res.json({ ...metadata, events: savedEvents(readAutomationProject(options.db, metadata.automationId)?.files ?? []) });
  });

  /**
   * PUT /api/automations/:id/package-metadata — set it. If-Match is the project
   * revision, which this advances, as a source save does.
   */
  router.put("/:id/package-metadata", guard, noStore, options.requireAutomation("write"), (req, res) => {
    const automationId = String(req.params.id);
    const authority = options.db.prepare("SELECT authored_unrestricted FROM automation_rules WHERE id = ?").get(automationId) as { authored_unrestricted: number } | undefined;
    // As for every other edit: a non-admin cannot change an admin-authored automation.
    if (authority?.authored_unrestricted === 1 && req.user?.role !== "admin") throw new ForbiddenError();
    const expectedRevision = requireIfMatchRevision(req);
    const parsed = parseDeclarations(req.body);
    if (!parsed.ok) {
      const error = new AppError(422, "The package metadata was refused");
      error.details = { reason: "invalid", problems: parsed.problems };
      throw error;
    }
    let revision: number;
    try {
      // One transaction: the metadata, the revision it advances, and the deployment it makes.
      revision = options.db.transaction(() => {
        const advanced = store.setMetadata(automationId, parsed.value, expectedRevision, actorOf(req));
        options.activation?.commit(automationId, { origin: "metadata", actor: actorOf(req).userId });
        return advanced;
      })();
    } catch (error) {
      storeError(error);
    }
    options.activation?.reconcile(automationId);
    eventBus.emit(CONFIGURATION_INVALIDATED, { resource: "automation", id: automationId, revision, mutationId: mutationIdFromRequest(req) });
    res.setHeader("ETag", `"${revision}"`);
    res.json({ ...store.getMetadata(automationId)!, revision, events: savedEvents(readAutomationProject(options.db, automationId)?.files ?? []) });
  });

  /**
   * GET /api/automations/:id/package — export the project as a package document. The
   * ETag is the project revision it was taken from; an If-Match that no longer matches
   * is refused rather than exporting newer source.
   */
  router.get("/:id/package", guard, noStore, options.requireAutomation("read"), (req, res) => {
    const automationId = String(req.params.id);
    const expectedRevision = req.header("if-match") ? requireIfMatchRevision(req) : undefined;
    let exported: ReturnType<typeof store.exportPackage>;
    try {
      exported = store.exportPackage(automationId, expectedRevision);
    } catch (error) {
      storeError(error);
    }
    logger.info({ automationId, packageId: exported.packageId, version: exported.version, revision: exported.revision, actor: req.user?.userId }, "Automation exported as a package");
    res.setHeader("Content-Type", `${PACKAGE_MEDIA_TYPE}; charset=utf-8`);
    res.setHeader("Content-Disposition", `attachment; filename="${exported.packageId}-${exported.version}${PACKAGE_FILE_EXTENSION}"`);
    res.setHeader("ETag", `"${exported.revision}"`);
    res.send(exported.text);
  });

  /** GET /api/automations/:id/role-bindings — each declared role, its device, and whether it is usable now. */
  router.get("/:id/role-bindings", guard, noStore, options.requireAutomation("read"), (req, res) => {
    const automationId = String(req.params.id);
    const bindings = options.roleBindings.list(automationId);
    if (!bindings) throw new NotFoundError("This automation has no package metadata, so it declares no roles");
    const problems = options.roleBindings.activationProblems(automationId);
    res.json({ automationId, bindings, activation: { ready: problems.length === 0, problems } });
  });

  /**
   * GET /api/automations/:id/activation — everything enabling this automation decides on,
   * read together: its current revision (send it as If-Match to enable), its package and
   * the digest it was installed from, each role's binding, readiness and candidate
   * devices, and for an installed package the exact trust notice. Writes nothing.
   * Candidates come from the same rule the guard applies. A scoped automation is offered
   * only devices its tab exposes, and only an admin is offered devices for an
   * unrestricted one, since only an admin can bind them.
   */
  router.get("/:id/activation", guard, noStore, options.requireAutomation("read"), (req, res) => {
    const automationId = String(req.params.id);
    const rule = options.db.prepare("SELECT name, enabled, revision FROM automation_rules WHERE id = ?").get(automationId) as { name: string; enabled: number; revision: number } | undefined;
    if (!rule) throw new NotFoundError("Automation not found");
    const metadata = store.getMetadata(automationId);
    const views = options.roleBindings.list(automationId);
    if (!metadata || !views) throw new NotFoundError("This automation has no package metadata, so there is no package to activate");
    const scope = options.scopeOf?.(automationId);
    const all = options.devices?.() ?? [];
    const offered = scope?.kind === "scoped" ? all.filter((device) => scope.deviceIds.has(device.id)) : req.user?.role === "admin" ? all : [];
    const problems = options.roleBindings.activationProblems(automationId);
    const installed = metadata.installedFromDigest !== null;
    res.setHeader("ETag", `"${rule.revision}"`);
    res.json({
      automationId,
      name: rule.name,
      enabled: rule.enabled === 1,
      revision: rule.revision,
      package: metadata.package,
      installedFrom: installed ? { digest: metadata.installedFromDigest } : null,
      bindings: views.map((view) => {
        const role = metadata.requirements.roles.find((candidate) => candidate.name === view.role)!;
        const candidates = offered.filter((device) => deviceProblem(role, device) === null);
        return {
          ...view,
          candidateCount: candidates.length,
          candidates: candidates.slice(0, MAX_CANDIDATES_PER_ROLE).map((device) => ({ id: device.id, name: device.name, type: device.type })),
        };
      }),
      activation: { ready: problems.length === 0, problems },
      trustNotice: installed ? TRUST_NOTICE : null,
    });
  });

  /**
   * PUT /api/automations/:id/role-bindings — bind roles to local devices, or clear them
   * with null. Write on the automation (never interact); a non-admin cannot change an
   * admin-authored automation. If-Match is the project revision, which this advances.
   * Every binding is checked against the registry now; a scoped automation may bind only
   * devices its tab exposes. A required role cannot be cleared while the automation is
   * enabled.
   */
  router.put("/:id/role-bindings", guard, noStore, options.requireAutomation("write"), (req, res) => {
    const automationId = String(req.params.id);
    const rule = options.db.prepare("SELECT authored_unrestricted, enabled FROM automation_rules WHERE id = ?").get(automationId) as { authored_unrestricted: number; enabled: number } | undefined;
    if (rule?.authored_unrestricted === 1 && req.user?.role !== "admin") throw new ForbiddenError();
    const expectedRevision = requireIfMatchRevision(req);
    const { bindings } = bindingsBodySchema.parse(req.body);
    const scope = options.scopeOf?.(automationId);
    const allowed = scope?.kind === "scoped" ? (deviceId: string) => scope.deviceIds.has(deviceId) : undefined;
    const revision = options.db.transaction(() => {
      const roles = options.roleBindings.declaredRoles(automationId);
      if (!roles) {
        const error = new ConflictError("Set the package metadata, which declares the roles, before binding devices");
        error.details = { reason: "no-package-metadata" };
        throw error;
      }
      const problems = options.roleBindings.proposalProblems(roles, bindings, allowed);
      if (rule?.enabled === 1) {
        for (const [role, deviceId] of Object.entries(bindings)) {
          if (deviceId === null && roles.some((r) => r.name === role && r.optional !== true)) problems.push({ role, message: "A required role cannot be cleared while the automation is enabled; disable it first" });
        }
      }
      if (problems.length) throw bindingsRefused(problems);
      const bumped = options.db.prepare("UPDATE automation_rules SET revision = revision + 1 WHERE id = ? AND revision = ?").run(automationId, expectedRevision);
      if (bumped.changes !== 1) {
        const error = new ConflictError("This automation changed on the server while you were editing it");
        error.details = { reason: "revision-changed" };
        throw error;
      }
      options.roleBindings.write(automationId, bindings, req.user?.userId ?? "unknown", Date.now());
      return expectedRevision + 1;
    })();
    logger.info({ automationId, roles: Object.keys(bindings), actor: req.user?.userId }, "Device role bindings changed");
    eventBus.emit(CONFIGURATION_INVALIDATED, { resource: "automation", id: automationId, revision, mutationId: mutationIdFromRequest(req) });
    res.setHeader("ETag", `"${revision}"`);
    const problems = options.roleBindings.activationProblems(automationId);
    res.json({ automationId, revision, bindings: options.roleBindings.list(automationId), activation: { ready: problems.length === 0, problems } });
  });

  return router;
}

// ─── /api/project-packages ───────────────────────────────────────────────────

export interface ProjectPackageRouteOptions {
  db: DatabaseType;
  /** Local devices, for the role candidates an inspection reports. Read only. */
  devices: () => Device[];
  /** Whether a connector type is built in here. */
  connectorKnown: (connectorType: string) => boolean;
  roleBindings: RoleBindings;
  /** The activation authority (F2-D2): an installation is the automation's first, active deployment. */
  activation?: Pick<ActivationService, "commit" | "reconcile">;
  publicDemo?: boolean;
}

export function createProjectPackageRoutes(options: ProjectPackageRouteOptions): Router {
  const router = Router();
  const store = createPackageStore(options.db);
  const compiler = createPackageCompiler();
  const checkPackage = compiler.check;

  router.use(noStore);
  if (options.publicDemo) {
    router.use((_req, _res, next) => next(new ForbiddenError("Packages are not available in the public demo")));
    return router;
  }
  router.use((req, _res, next) => {
    next(req.user?.role !== "admin" || req.user.sessionType === "public-demo" ? new ForbiddenError() : undefined);
  });

  /** What this installation has for each requirement. Reads the registry and the connectors table; writes nothing. */
  function dependencies(document: PackageDocument) {
    const devices = options.devices();
    const instances = options.db.prepare("SELECT connector_type, COUNT(*) AS n FROM connectors WHERE enabled = 1 GROUP BY connector_type").all() as Array<{ connector_type: string; n: number }>;
    return {
      connectors: document.requirements.connectors.map((id) => ({
        id,
        known: options.connectorKnown(id),
        enabledInstances: instances.find((row) => row.connector_type === id)?.n ?? 0,
      })),
      roles: document.requirements.roles.map((role) => {
        const matching = devices.filter((device) =>
          (!role.deviceType || device.type === role.deviceType)
          && role.capabilities.every((capability) => device.capabilities.includes(capability)));
        return {
          ...role,
          candidateCount: matching.length,
          candidates: matching.slice(0, MAX_CANDIDATES_PER_ROLE).map((device) => ({ id: device.id, name: device.name, type: device.type, capabilities: device.capabilities })),
        };
      }),
    };
  }

  /**
   * POST /api/project-packages/inspect — verify a package and report what it needs here.
   * Writes nothing: no library entry, automation, API or audit row.
   */
  router.post("/inspect", ...packageBody, asyncHandler(async (req, res) => {
    const { document, summary } = await checkPackage(req.body);
    const existing = store.findLibraryEntry(document.package.id, document.package.version);
    res.json({
      summary,
      compile: { ok: true },
      ...dependencies(document),
      library: existing ? { libraryId: existing.id, sameContent: existing.digest === document.integrity.document } : null,
      notices: notices(document),
    });
  }));

  /** POST /api/project-packages/library — verify a package and store it in the inert Library. */
  router.post("/library", ...packageBody, asyncHandler(async (req, res) => {
    const { document, summary } = await checkPackage(req.body);
    let result: ReturnType<typeof store.importToLibrary>;
    try {
      result = store.importToLibrary(req.body as string, document, actorOf(req));
    } catch (error) {
      storeError(error);
    }
    if (result.created) {
      logger.info({ libraryId: result.entry.id, packageId: result.entry.packageId, version: result.entry.version, digest: result.entry.digest, actor: req.user?.userId }, "Package imported into the Library");
    }
    res.status(result.created ? 201 : 200).json({ entry: result.entry, created: result.created, summary, notices: notices(document) });
  }));

  /** GET /api/project-packages/library — every entry, without documents. */
  router.get("/library", (_req, res) => {
    res.json(store.listLibrary());
  });

  /** GET /api/project-packages/library/:libraryId — one entry, verified again, with its source to read and candidates for each role. */
  router.get("/library/:libraryId", (req, res) => {
    let found: ReturnType<typeof store.getLibraryEntry>;
    try {
      found = store.getLibraryEntry(String(req.params.libraryId));
    } catch (error) {
      storeError(error);
    }
    if (!found) throw new NotFoundError("Library entry not found");
    const { entry, document, summary } = found;
    res.json({
      entry,
      summary: { ...summary, events: savedEvents(document.project.files) },
      project: {
        logicEntry: document.project.logicEntry,
        uiEntry: document.project.uiEntry,
        files: document.project.files.map(({ path, content }) => ({ path, bytes: Buffer.byteLength(content, "utf8"), content })),
      },
      trigger: document.trigger,
      requirements: document.requirements,
      // What this installation has for each requirement now, for the install form's picker.
      ...dependencies(document),
      notices: notices(document),
    });
  });

  router.get("/library/:libraryId/installations/:submissionId", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(checkInstallation(options.db, actorOf(req).userId, String(req.params.libraryId), submissionId.parse(req.params.submissionId)));
  });

  /**
   * POST /api/project-packages/library/:libraryId/install — create a new, DISABLED
   * automation from a Library entry: a new local id, the package source, a reviewed
   * trigger, the package metadata and the supplied device bindings, committed together.
   * No rule is registered, so no trigger, timer, command or MQTT publication can follow.
   * No Project API record, client, key or grant is created, even when the package declares
   * an API. Required roles may be left unbound: the automation then cannot be enabled
   * until they are bound. The new automation is admin-authored, as any automation an admin
   * creates.
   */
  router.post("/library/:libraryId/install", asyncHandler(async (req, res) => {
    const body = installBodySchema.parse(req.body);
    const actor = actorOf(req);
    const libraryId = String(req.params.libraryId);
    const receipt = body.submission && installationReceipt(options.db, actor.userId, libraryId, { ...body, submission: body.submission });
    const previous = receipt?.previous();
    if (previous) {
      res.json(previous);
      return;
    }
    let found: ReturnType<typeof store.getLibraryEntry>;
    try {
      found = store.getLibraryEntry(String(req.params.libraryId));
    } catch (error) {
      storeError(error);
    }
    if (!found) throw new NotFoundError("Library entry not found");
    const { entry, document } = found;
    if (body.submission && entry.digest !== body.submission.digest) throw new ConflictError("The reviewed package has changed");
    const trigger = resolveTriggerConfig({ rawTriggerType: body.trigger.type, triggerTopic: body.trigger.topic, cronExpression: body.trigger.cronExpression });
    const bindings = body.bindings ?? {};
    const roles = document.requirements.roles;
    const early = options.roleBindings.proposalProblems(roles, bindings);
    if (early.length) throw bindingsRefused(early);
    const compiled = await compiler.compile(projectOf(document));
    const id = randomUUID();
    const now = Date.now();
    const result = options.db.transaction(() => {
      // Serialize the final check with the write, including other connections.
      const concurrent = receipt?.previous();
      if (concurrent) return { replay: true, body: concurrent };
      if (receipt && !options.db.prepare("SELECT 1 FROM library_projects WHERE id = ? AND digest = ?").get(libraryId, entry.digest)) {
        throw new ConflictError("The reviewed package was removed or changed");
      }
      // Again after the compile, which yielded: a device removed meanwhile is caught here.
      const problems = options.roleBindings.proposalProblems(roles, bindings);
      if (problems.length) throw bindingsRefused(problems);
      insertScriptAutomation(options.db, {
        id, name: body.name ?? document.package.name,
        triggerTopic: trigger.effectiveTriggerTopic, triggerType: trigger.triggerType, cronExpression: trigger.effectiveCronExpression,
        conditionType: null, conditionValue: null, compiled, authoredUnrestricted: 1, ownerTabId: null, enabled: false, now,
      });
      store.insertInstalledMetadata(id, document, actor);
      options.roleBindings.write(id, bindings, actor.userId, now);
      options.activation?.commit(id, { origin: "installed", actor: actor.userId, provenanceDigest: document.integrity.document });
      const blockers = options.roleBindings.activationProblems(id);
      const response = {
        automationId: id, revision: 1, enabled: false,
        installedFrom: { libraryId: entry.id, packageId: entry.packageId, version: entry.version, digest: entry.digest },
        bindings: options.roleBindings.list(id),
        activation: { ready: blockers.length === 0, problems: blockers },
        notices: [TRUST_NOTICE, ...notices(document).filter((notice) => notice === API_NOTICE)],
      };
      receipt?.record(response);
      return { replay: false, body: response };
    }).immediate();
    if (result.replay) {
      res.json(result.body);
      return;
    }
    // Disabled, so nothing registers; this records that it is stopped.
    options.activation?.reconcile(id);
    logger.info({ automationId: id, libraryId: entry.id, packageId: entry.packageId, version: entry.version, digest: entry.digest, actor: actor.userId }, "Library package installed as a disabled automation");
    eventBus.emit(CONFIGURATION_INVALIDATED, { resource: "automation", id, revision: 1, mutationId: mutationIdFromRequest(req) });
    res.status(201).json(result.body);
  }));

  /** DELETE /api/project-packages/library/:libraryId — remove the stored document only. */
  router.delete("/library/:libraryId", (req, res) => {
    const removed = store.deleteLibraryEntry(String(req.params.libraryId));
    if (!removed) throw new NotFoundError("Library entry not found");
    logger.info({ libraryId: removed.id, packageId: removed.packageId, version: removed.version, actor: req.user?.userId }, "Package removed from the Library");
    res.status(204).end();
  });

  return router;
}

// src/api/routes/project-package.routes.ts — Portable Automation Projects (F1, checkpoint 2).
//
// Two routers:
//   - on /api/automations: an automation's package metadata, and its export;
//   - on /api/project-packages: inspecting a package and the inert Library, admin only.
//
// Nothing here creates, enables, registers, compiles into, publishes or runs anything.
// Inspect writes nothing. Importing stores the verified document in library_projects and
// nothing else; no other route reads that table. Package bodies use their own media type
// and a 2 MiB text parser, so the general 1 MiB JSON limit is unchanged.
import express, { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import type { Database as DatabaseType } from "better-sqlite3";
import { asyncHandler } from "../middleware/async-handler.js";
import { AppError, ForbiddenError, NotFoundError } from "../middleware/error-handler.js";
import { mutationIdFromRequest, requireIfMatchRevision } from "../middleware/revision-precondition.js";
import { eventBus, CONFIGURATION_INVALIDATED } from "../../core/event-bus.js";
import type { PermissionLevel } from "../../auth/permission-service.js";
import type { Device } from "../../core/types.js";
import { AutomationProjectCompileError, compileAutomationProject } from "../../automations/automation-project.js";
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

/** Decode, then compile-check without running anything. Throws a 422 with the problems. */
function createPackageChecker() {
  let running = 0;
  return async function checkPackage(text: unknown): Promise<{ document: PackageDocument; summary: PackageSummary }> {
    const decoded = decodeProjectPackage(text);
    if (!decoded.ok) throw refused("validation", decoded.problems);
    if (running >= MAX_CONCURRENT_COMPILE_CHECKS) {
      const busy = new AppError(503, "Too many packages are being checked; try again shortly");
      busy.details = { reason: "busy" };
      throw busy;
    }
    running += 1;
    try {
      const { files, logicEntry, uiEntry } = decoded.document.project;
      // Bundling resolves and transforms source; it never evaluates it.
      await compileAutomationProject({ files: files.map(({ path, content }) => ({ path, content })), logicEntry, uiEntry });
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
    return { document: decoded.document, summary: decoded.summary };
  };
}

function notices(document: PackageDocument): string[] {
  return document.project.files.some((file) => file.path === "api/routes.json") ? [...NOTICES, API_NOTICE] : NOTICES;
}

// ─── /api/automations/:id/package… ───────────────────────────────────────────

export interface AutomationPackageRouteOptions {
  db: DatabaseType;
  requireAutomation: (level: PermissionLevel) => RequestHandler;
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
    res.json(metadata);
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
      revision = store.setMetadata(automationId, parsed.value, expectedRevision, actorOf(req));
    } catch (error) {
      storeError(error);
    }
    eventBus.emit(CONFIGURATION_INVALIDATED, { resource: "automation", id: automationId, revision, mutationId: mutationIdFromRequest(req) });
    res.setHeader("ETag", `"${revision}"`);
    res.json({ ...store.getMetadata(automationId)!, revision });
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

  return router;
}

// ─── /api/project-packages ───────────────────────────────────────────────────

export interface ProjectPackageRouteOptions {
  db: DatabaseType;
  /** Local devices, for the role candidates an inspection reports. Read only. */
  devices: () => Device[];
  /** Whether a connector type is built in here. */
  connectorKnown: (connectorType: string) => boolean;
  publicDemo?: boolean;
}

export function createProjectPackageRoutes(options: ProjectPackageRouteOptions): Router {
  const router = Router();
  const store = createPackageStore(options.db);
  const checkPackage = createPackageChecker();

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

  /** GET /api/project-packages/library/:libraryId — one entry, verified again, with its source to read. */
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
      summary,
      project: {
        logicEntry: document.project.logicEntry,
        uiEntry: document.project.uiEntry,
        files: document.project.files.map(({ path, content }) => ({ path, bytes: Buffer.byteLength(content, "utf8"), content })),
      },
      trigger: document.trigger,
      requirements: document.requirements,
      notices: notices(document),
    });
  });

  /** DELETE /api/project-packages/library/:libraryId — remove the stored document only. */
  router.delete("/library/:libraryId", (req, res) => {
    const removed = store.deleteLibraryEntry(String(req.params.libraryId));
    if (!removed) throw new NotFoundError("Library entry not found");
    logger.info({ libraryId: removed.id, packageId: removed.packageId, version: removed.version, actor: req.user?.userId }, "Package removed from the Library");
    res.status(204).end();
  });

  return router;
}

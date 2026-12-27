// src/api/routes/automation.routes.ts — Automation rules CRUD

import { Router, type Request, type RequestHandler } from "express";
import { createAutomationInteractions } from "../automations/interactions.js";
import { createAutomationLifecycle } from "../automations/lifecycle.js";
import { createAutomationQueries, queryRuleById } from "../automations/queries.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { demoWriteRateLimiter, demoFireRateLimiter } from "../middleware/rate-limiter.js";
import type { Database as DatabaseType } from "better-sqlite3";
import type { AutomationEngine } from "../../automations/automation-engine.js";
import type { DeviceRegistry } from "../../core/device-registry.js";
import type { CommandService } from "../../automations/command-service.js";
import type { ExecutionLog } from "../../automations/execution-log.js";
import type { CommandHistoryStore } from "../../automations/command-history-store.js";
import type { ConditionRegistry } from "../../automations/condition-registry.js";
import { createStoredRuleActivation, type StoredRule } from "../../automations/stored-rule-registration.js";
import { readAutomationProject } from "../../automations/automation-project.js";
import type { DeploymentStore } from "../../project-deployments/deployment-store.js";
import { RestoreInProgressError, type ActivationService } from "../../project-deployments/activation-service.js";
import type { RoleBindings } from "../../project-package/role-bindings.js";
import { buildSnippetCatalog } from "../../automations/snippet-catalog.js";
import type { ConnectorRegistry } from "../../connectors/connector-registry.js";
import { BadRequestError, NotFoundError, ForbiddenError, ConflictError } from "../middleware/error-handler.js";
import { validate } from "../middleware/validate.js";
import { asyncHandler } from "../middleware/async-handler.js";
import { mutationIdFromRequest, requireIfMatchRevision } from "../middleware/revision-precondition.js";
import { createAutomationBodySchema, updateAutomationBodySchema, automationProjectSchema, automationIdParamsSchema, toggleAutomationBodySchema, automationStateBodySchema, demoAccessBodySchema } from "../schemas/automation.schemas.js";
import { requireTabPermission, requireAdmin } from "../../auth/auth-middleware.js";
import type { PermissionLevel } from "../../auth/permission-service.js";
import type { PermissionResolver } from "../../auth/permission-resolver.js";
import { eventBus, CONFIGURATION_INVALIDATED } from "../../core/event-bus.js";
import type { AutomationStateStore } from "../../automations/automation-state-store.js";
import type { ProjectApiStore } from "../../project-api/publication-store.js";
import logger from "../../logger.js";
import { compileProjectForSave, resolveUiSource } from "./automation-compilation.js";
import { resolveTriggerConfig } from "./automation-trigger.js";
import { insertScriptAutomation } from "./script-create.js";
import { commitScriptEdit } from "./script-edit.js";

// Keep the historical route imports working for existing callers.
export { resolveTriggerConfig, type ResolvedTrigger } from "./automation-trigger.js";
export { insertScriptAutomation, type NewScriptAutomation } from "./script-create.js";
export { registerUiRule, loadUiRules } from "../../automations/stored-rule-registration.js";

/**
 * PATCH-style field merge: undefined (omitted) preserves the existing value;
 * null (explicit clear) stores null; any other value replaces.
 * Used for condition_type and condition_value so that an unrelated update never
 * silently erases a previously-authored setting.
 *
 * Requirements: 8.1–8.5 (pre-promotion-release-gates spec)
 */
function preserveOrReplace<T>(incoming: T | null | undefined, current: T | null): T | null {
  return incoming === undefined ? current : incoming;
}

export function createAutomationRoutes(
  engine: AutomationEngine,
  db: DatabaseType,
  _registry: DeviceRegistry,
  commandService: CommandService,
  executionLog: ExecutionLog,
  sandboxTypesPath: string,
  requireAutomation: (level: PermissionLevel) => RequestHandler,
  resolver: PermissionResolver,
  connectorRegistry?: ConnectorRegistry,
  stateStore?: AutomationStateStore,
  conditionRegistry?: ConditionRegistry,
  commandHistoryStore?: Pick<CommandHistoryStore, "listForRule">,
  projectApis?: Pick<ProjectApiStore, "deleteWithAutomation" | "disableAutomation">,
  /** Package role bindings (F1): enabling an automation needs every required role usable. */
  roleBindings?: Pick<RoleBindings, "activationProblems" | "isInstalledPackage" | "packageKinds">,
  /**
   * Deployment history (F2-D1): each save that changes deployable content records it in
   * the save's own transaction. A full history refuses the save (409 history-full).
   */
  deployments?: Pick<DeploymentStore, "capture">,
  /**
   * The one authority on what runs (F2-D2). Shared with startup in production; built
   * here from the same engine when a composition does not pass one.
   */
  activationService?: ActivationService,
): Router {
  const router = Router();
  const activation = activationService ?? createStoredRuleActivation({
    db, engine, deployments, commandService, conditionRegistry,
  });

  const queries = createAutomationQueries({ db, resolver, executionLog, roleBindings, activation });
  const interactions = createAutomationInteractions({ engine, stateStore, bus: eventBus });
  const lifecycle = createAutomationLifecycle({ db, activation, stateStore, roleBindings, projectApis, bus: eventBus });

  /**
   * Guard mutation of an automation by its *authoring authority*, not just its
   * resource exposure. A non-admin holding `write` on a tab that exposes an
   * unrestricted (admin-authored / pre-scoping) automation must NOT be able to
   * modify, delete, or toggle it — otherwise they could replace its Logic and
   * inherit its system-wide authority (raw MQTT, every device, every collection,
   * outbound HTTP). Scoped automations carry `authored_unrestricted = 0` and
   * remain editable by a user with resource `write` on their owning/exposing tab.
   */
  function editableRule(req: Request, id: string): StoredRule {
    const existing = queryRuleById(db, id);
    if (!existing) throw new NotFoundError(`Automation rule ${id} not found`);
    if (existing.authored_unrestricted === 1 && req.user?.role !== "admin") {
      throw new ForbiddenError();
    }
    return existing;
  }

  function assertEditableProject(req: Request, id: string): void {
    const existing = editableRule(req, id);
    if (existing.rule_type !== "script") throw new BadRequestError("Only script automations can use Automation Projects");
  }

  /** GET /api/automations/snippets — return the snippet catalog */
  router.get("/snippets", (req, res) => {
    const mode = req.query.mode === "ui" ? "ui" : "logic";
    const catalog = connectorRegistry
      ? buildSnippetCatalog(connectorRegistry, mode)
      : [];
    res.json(catalog);
  });

  /** GET /api/automations/types — serve sandbox type definitions as text/plain */
  router.get("/types", asyncHandler((_req, res) => {
    if (!fs.existsSync(sandboxTypesPath)) {
      res.status(500).json({ error: "Type definitions not available", statusCode: 500 });
      return;
    }
    const content = fs.readFileSync(sandboxTypesPath, "utf-8");
    res.type("text/plain").send(content);
  }));

  /** GET /api/automations/ui-types — serve custom UI component type definitions as text/plain */
  router.get("/ui-types", asyncHandler((_req, res) => {
    // Resolve ui-types.d.ts relative to sandbox-types.d.ts (same directory)
    const uiTypesPath = sandboxTypesPath.replace("sandbox-types.d.ts", "ui-types.d.ts");
    if (!fs.existsSync(uiTypesPath)) {
      res.status(500).json({ error: "UI type definitions not available", statusCode: 500 });
      return;
    }
    const content = fs.readFileSync(uiTypesPath, "utf-8");
    res.type("text/plain").send(content);
  }));

  /** GET /api/automations/:id/project — authored multi-file source tree. */
  router.get("/:id/project", (req, res) => {
    const id = req.params.id as string;
    const project = readAutomationProject(db, id);
    if (!project) {
      res.status(404).json({ error: "Automation rule not found" });
      return;
    }
    if (!queries.canRead(req.user, id)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    res.json(project);
  });

  // Check the same authority as a project save without transferring the local
  // draft. A later save still goes through its own permission and revision checks.
  router.get("/:id/draft-access", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  }, requireAutomation("write"), (req, res) => {
    const id = req.params.id as string;
    assertEditableProject(req, id);
    res.json({ automationId: id, userId: req.user!.userId });
  });

  /**
   * PUT /api/automations/:id/project — compile and atomically replace a project.
   * The authored file tree is persisted separately while the existing
   * automation_rules compiled columns remain the runtime projection.
   */
  router.put("/:id/project", requireAutomation("write"), validate({ body: automationProjectSchema, params: automationIdParamsSchema }), asyncHandler(async (req, res) => {
    const id = req.params.id as string;
    assertEditableProject(req, id);
    const expectedRevision = requireIfMatchRevision(req);

    const compiled = await compileProjectForSave(req.body);

    const runtime = commitScriptEdit(db, activation, {
      id, expectedRevision, actor: req.user?.userId ?? "unknown", project: compiled,
    });
    const updated = queryRuleById(db, id)!;
    eventBus.emit(CONFIGURATION_INVALIDATED, {
      resource: "automation",
      id,
      revision: updated.revision,
      mutationId: mutationIdFromRequest(req),
    });
    res.json({ success: true, id, project: readAutomationProject(db, id), runtime });
  }));

  /**
   * GET /api/automations/history — return execution log entries, filtered by
   * automation read permission. Admins see everything. A `ruleId` query targets
   * one automation and requires read on it (403 otherwise); the global list is
   * filtered to the automations the user can read, applying the read filter
   * BEFORE any `limit` so a non-admin still receives up to `limit` readable
   * entries.
   */
  router.get("/history", (req, res) => {
    const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
    const ruleId = req.query.ruleId as string | undefined;
    const entries = queries.history(req.user, ruleId, limit);
    if (entries === null) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    res.json(entries);
  });

  /**
   * GET /api/automations/:id/command-evidence — bounded durable command history
   * for one readable automation, including complete transition timelines.
   *
   * This is the platform-owned Evidence inspector surface. It intentionally lives
   * beside automation state/history rather than under the admin-only global
   * /api/commands route: a user who may read an automation may inspect what that
   * automation physically commanded, but gains no visibility into unrelated
   * automations, REST-origin commands, or system commands.
   */
  router.get("/:id/command-evidence", (req, res, next) => {
    const id = req.params.id as string;
    if (!queryRuleById(db, id)) {
      return next(new NotFoundError(`Automation rule ${id} not found`));
    }
    if (!queries.canRead(req.user, id)) {
      return next(new ForbiddenError());
    }

    const rawLimit = req.query.limit === undefined ? 100 : Number(req.query.limit);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(200, Math.floor(rawLimit)))
      : 100;

    const commands = commandHistoryStore?.listForRule(id, limit) ?? [];
    return res.json({ commands, limit });
  });

  /**
   * POST /api/automations/trigger/:name — fire a named trigger event.
   *
   * A named trigger emits a global `service/trigger/{name}` event that any
   * automation can subscribe to, so the supplied tab was never tied to the
   * automations that actually run. `requireTabPermission("interact")` therefore
   * let any interact-permitted tab fire a trigger consumed by an automation
   * outside that tab. Until trigger→automation ownership is persisted and
   * authorized server-side, generic named triggers are admin-only (R3).
   */
  router.post("/trigger/:name", requireAdmin, (req, res) => {
    const { name } = req.params;
    interactions.trigger(name as string, req.body ?? {});
    res.json({ success: true, trigger: name });
  });

  /** GET /api/automations/:id/ui-module — serve compiled UI module as JavaScript */
  router.get("/:id/ui-module", (req, res) => {
    const id = req.params.id as string;
    const rule = queryRuleById(db, id);
    if (!rule) {
      res.status(404).json({ error: "Automation rule not found" });
      return;
    }
    // Existence checked above (404); resource read permission checked here (403).
    if (!queries.canRead(req.user, id)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    if (!rule.compiled_ui) {
      res.status(404).json({ error: "No compiled UI module" });
      return;
    }
    // F2-D2: the UI belongs to one deployment generation. A client that asks for the
    // generation it is presenting gets 409 once another is active, so a mounted UI is
    // never served, or kept, as the active one after an activation. The module and the
    // generation are read synchronously together, so no activation falls between them.
    const generation = activation.activeGeneration(id);
    if (req.query.generation !== undefined) {
      const asked = Number(req.query.generation);
      if (!Number.isInteger(asked) || asked < 1) {
        res.status(400).json({ error: "generation must be a positive integer" });
        return;
      }
      if (generation !== null && asked !== generation) {
        res.status(409).json({ error: "This automation's UI has changed; reload it", details: { reason: "generation-changed", generation } });
        return;
      }
    }
    res.set("Content-Type", "application/javascript");
    res.set("Cache-Control", "no-cache");
    if (generation !== null) res.set("X-Aeolus-Deployment-Generation", String(generation));
    res.send(rule.compiled_ui);
  });

  /** GET /api/automations — list all UI rules (form + script) */
  router.get("/", (req, res) => {
    res.json(queries.list(req.user));
  });

  /** POST /api/automations — create a new UI rule (form or script) */
  router.post("/", requireTabPermission("write"), validate({ body: createAutomationBodySchema }), asyncHandler(async (req, res) => {
    const { name, triggerTopic, ruleType, conditionType, conditionValue, actionType, actionTarget, actionParams, project, uiSource, triggerType: rawTriggerType, cronExpression } = req.body;

    if (!name) {
      throw new BadRequestError("name is required");
    }

    const { triggerType, effectiveTriggerTopic, effectiveCronExpression } =
      resolveTriggerConfig({ rawTriggerType, triggerTopic, cronExpression });

    const id = randomUUID();
    const now = Date.now();

    // Bind the automation's authorization scope from the caller's server-side
    // role. Admins author unrestricted (system-wide) automations; a non-admin
    // authors a scoped automation confined to the tab they named — the
    // `requireTabPermission("write")` guard already verified they hold write on
    // it, and that named tab is both the ownership binding and the authority
    // ceiling (it can never grant authority over another tab).
    const authoredUnrestricted = req.user?.role === "admin" ? 1 : 0;
    const ownerTabId =
      authoredUnrestricted === 1
        ? null
        : ((req.body?.tabId ?? req.query.tabId) as string);

    if (ruleType === "script") {
      if (uiSource !== undefined) {
        throw new BadRequestError("script UI source must be supplied through the Automation Project");
      }
      // Automation Projects are the only new script-authoring contract. Legacy
      // runtime columns remain as a projection for execution and upgrades, but
      // callers cannot create a second single-file authoring path.
      if (!project) {
        throw new BadRequestError("project is required for script rules");
      }
      const compiledProject = await compileProjectForSave(project);
      const stored = db.transaction(() => {
        const inserted = insertScriptAutomation(db, {
          id, name, triggerTopic: effectiveTriggerTopic, triggerType, cronExpression: effectiveCronExpression,
          conditionType: conditionType || null, conditionValue: conditionValue || null,
          compiled: compiledProject, authoredUnrestricted, ownerTabId, enabled: true, now,
        });
        activation.commit(id, { origin: "created", actor: req.user?.userId ?? "unknown" });
        return inserted;
      })();

      const runtime = activation.reconcile(stored.id);

      eventBus.emit(CONFIGURATION_INVALIDATED, { resource: "automation", id, revision: 1, mutationId: mutationIdFromRequest(req) });
      logger.info({ ruleId: id, name, triggerTopic: effectiveTriggerTopic, ruleType: "script", ownerTabId }, "Script automation rule created");
      res.json({ success: true, id, revision: 1, ownerTabId, authoredUnrestricted: authoredUnrestricted === 1, runtime });
    } else {
      // Form rule (default). Legacy form rules may still pair a single UI
      // source blob; script rules use Automation Project UI exclusively.
      const { uiSourceValue, compiledUiValue } = resolveUiSource(uiSource);
      if (!actionType || !actionTarget) {
        throw new BadRequestError("actionType and actionTarget are required for form rules");
      }

      db.prepare(
        `INSERT INTO automation_rules (id, name, trigger_topic, condition_type, condition_value, action_type, action_target, action_params, rule_type, ui_source, compiled_ui, trigger_type, cron_expression, authored_unrestricted, owner_tab_id, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'form', ?, ?, ?, ?, ?, ?, 1, ?)`
      ).run(id, name, effectiveTriggerTopic, conditionType || null, conditionValue || null, actionType, actionTarget, JSON.stringify(actionParams || {}), uiSourceValue, compiledUiValue, triggerType, effectiveCronExpression, authoredUnrestricted, ownerTabId, now);

      // Form rules have no deployment history; they are registered from the stored row.
      const runtime = activation.reconcile(id);

      eventBus.emit(CONFIGURATION_INVALIDATED, { resource: "automation", id, revision: 1, mutationId: mutationIdFromRequest(req) });
      logger.info({ ruleId: id, name, triggerTopic: effectiveTriggerTopic, ownerTabId }, "Form automation rule created");
      res.json({ success: true, id, revision: 1, ownerTabId, authoredUnrestricted: authoredUnrestricted === 1, runtime });
    }
  }));

  /** PUT /api/automations/:id — update an existing UI rule */
  router.put("/:id", requireAutomation("write"), validate({ body: updateAutomationBodySchema, params: automationIdParamsSchema }), asyncHandler(async (req, res) => {
    const id = req.params.id as string;
    const existing = editableRule(req, id);

    const { name, triggerTopic, conditionType, conditionValue, actionType, actionTarget, actionParams, project, uiSource, triggerType: rawTriggerType, cronExpression } = req.body;
    const expectedRevision = requireIfMatchRevision(req);

    const { triggerType, effectiveTriggerTopic, effectiveCronExpression } =
      resolveTriggerConfig({ rawTriggerType, triggerTopic, cronExpression }, existing);

    if (existing.rule_type === "script") {
      if (uiSource !== undefined) {
        throw new BadRequestError("script UI source must be supplied through the Automation Project");
      }
      const compiledProject = project ? await compileProjectForSave(project) : null;
      const runtime = commitScriptEdit(db, activation, {
        id, expectedRevision, actor: req.user?.userId ?? "unknown", project: compiledProject,
        rule: {
          ...existing,
          name: name || existing.name,
          trigger_topic: effectiveTriggerTopic,
          trigger_type: triggerType,
          cron_expression: effectiveCronExpression,
          condition_type: preserveOrReplace(conditionType, existing.condition_type),
          condition_value: preserveOrReplace(conditionValue, existing.condition_value),
        },
      });
      const updated = queryRuleById(db, id)!;

      eventBus.emit(CONFIGURATION_INVALIDATED, { resource: "automation", id, revision: updated.revision, mutationId: mutationIdFromRequest(req) });
      logger.info({ ruleId: id, name: updated.name }, "Script automation rule updated");
      res.json({ success: true, id, revision: updated.revision, runtime });
    } else {
      // Form rule update. Script UI source comes only from its Project.
      const { uiSourceValue, compiledUiValue } = resolveUiSource(uiSource, existing);
      // Resolve the effective action target (use submitted or existing).
      const effectiveActionTarget = actionTarget || existing.action_target;

      const result = db.prepare(
        `UPDATE automation_rules SET name = ?, trigger_topic = ?, condition_type = ?, condition_value = ?, action_type = ?, action_target = ?, action_params = ?, ui_source = ?, compiled_ui = ?, trigger_type = ?, cron_expression = ?, revision = revision + 1 WHERE id = ? AND revision = ?`
      ).run(
        name || existing.name,
        effectiveTriggerTopic,
        preserveOrReplace(conditionType, existing.condition_type),   // Req 8.5
        preserveOrReplace(conditionValue, existing.condition_value), // Req 8.5
        actionType || existing.action_type,
        effectiveActionTarget,
        JSON.stringify(actionParams || JSON.parse(existing.action_params)),
        uiSourceValue,
        compiledUiValue,
        triggerType,
        effectiveCronExpression,
        id,
        expectedRevision,
      );
      if (result.changes !== 1) {
        throw new ConflictError("This automation changed on the server while you were editing it");
      }

      const runtime = activation.reconcile(id);
      const updated = queryRuleById(db, id)!;

      eventBus.emit(CONFIGURATION_INVALIDATED, { resource: "automation", id, revision: updated.revision, mutationId: mutationIdFromRequest(req) });
      logger.info({ ruleId: id, name: updated.name }, "Form automation rule updated");
      res.json({ success: true, id, revision: updated.revision, runtime });
    }
  }));

  /** DELETE /api/automations/:id — delete a UI rule */
  router.delete("/:id", requireAutomation("write"), asyncHandler((req, res) => {
    const id = req.params.id as string;
    const existing = editableRule(req, id);
    lifecycle.remove(existing, requireIfMatchRevision(req), {
      user: req.user, mutationId: mutationIdFromRequest(req),
    });
    res.json({ success: true });
  }));

  /** PATCH /api/automations/:id/toggle — enable/disable a UI rule */
  router.patch("/:id/toggle", requireAutomation("write"), validate({ body: toggleAutomationBodySchema, params: automationIdParamsSchema }), asyncHandler((req, res) => {
    const id = req.params.id as string;
    const { enabled } = req.body;
    const existing = editableRule(req, id);
    // F2-D3: a restore holds it until it has drained, committed and reconciled.
    if (activation.restoring(id)) throw new RestoreInProgressError();

    // Only enabling accepts a reviewed revision. Disabling never needs it.
    const expectedRevision = enabled && req.header("if-match") !== undefined ? requireIfMatchRevision(req) : undefined;
    const runtime = lifecycle.setEnabled(existing, enabled, expectedRevision, {
      user: req.user, mutationId: mutationIdFromRequest(req),
    });
    res.json({ success: true, enabled: !!enabled, runtime });
  }));

  /** POST /api/automations/:id/fire — manually fire a specific automation rule */
  router.post("/:id/fire", demoFireRateLimiter, requireAutomation("interact"), asyncHandler(async (req, res) => {
    const id = req.params.id as string;
    const result = await interactions.fire(id, req.body ?? {}, req.user?.role === "admin");
    res.json({
      success: result.success,
      ruleId: id,
      executionId: result.executionId,
      ...(result.historyRecorded === false ? { historyRecorded: false } : {}),
      ...(result.dataWriteFailed ? { dataWriteFailed: true } : {}),
      ...(result.failureReason ? { failureReason: result.failureReason } : {}),
    });
  }));

  /** GET /api/automations/:id/state — return all state key-value pairs for a rule */
  router.get("/:id/state", (req, res, next) => {
    const id = req.params.id as string;
    // Existence before permission (404 before 403).
    if (!queryRuleById(db, id)) {
      return next(new NotFoundError(`Automation rule ${id} not found`));
    }
    if (!queries.canRead(req.user, id)) {
      return next(new ForbiddenError());
    }
    return res.json(interactions.getState(id));
  });

  /** PUT /api/automations/:id/state — upsert a key-value pair, persist + broadcast */
  router.put("/:id/state", demoWriteRateLimiter, requireAutomation("interact"), validate({ body: automationStateBodySchema, params: automationIdParamsSchema }), asyncHandler((req, res) => {
    const id = req.params.id as string;
    const { key, value } = req.body;
    if (!key || typeof key !== "string") {
      throw new BadRequestError("key is required and must be a string");
    }
    const changed = interactions.setState(id, key, value);
    res.json({ success: true, changed });
  }));

  /** DELETE /api/automations/:id/state/:key — remove a single key-value pair */
  router.delete("/:id/state/:key", requireAutomation("interact"), asyncHandler((req, res) => {
    const id = req.params.id as string;
    const key = req.params.key as string;
    interactions.deleteState(id, key);
    res.json({ success: true });
  }));

  /**
   * PATCH /api/automations/:id/demo-access — set the per-rule public-demo
   * allowlist (public-demo-mode spec). Admin-only: this is demo configuration
   * authored by the Aeolus project (used by the demo seed), not runtime user
   * data. Stores the JSON on automation_rules.demo_access; passing an empty body
   * clears it.
   */
  router.patch("/:id/demo-access", requireAdmin, validate({ body: demoAccessBodySchema, params: automationIdParamsSchema }), asyncHandler((req, res) => {
    const id = req.params.id as string;
    if (!automationExists(db, id)) {
      throw new NotFoundError(`Automation rule ${id} not found`);
    }
    const { writableStateKeys, fireEvents } = req.body;
    const hasAny = writableStateKeys !== undefined || fireEvents !== undefined;
    const value = hasAny ? JSON.stringify({ writableStateKeys, fireEvents }) : null;
    db.prepare("UPDATE automation_rules SET demo_access = ? WHERE id = ?").run(value, id);
    res.json({ success: true });
  }));

  return router;
}

/**
 * Existence predicate for the automation authorization middleware. Kept in this
 * module so the middleware's 404 check and the handlers agree on whether a rule
 * exists.
 */
export function automationExists(db: DatabaseType, id: string): boolean {
  return queryRuleById(db, id) !== null;
}

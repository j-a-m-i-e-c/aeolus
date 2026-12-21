// src/api/routes/event-subscription.routes.ts — the event subscription API (F3-E2-C2,
// application-events §6.4). Admin only, refused in the public demo.
//
//   GET  /api/automations/:id/event-subscriptions               the consumer's declared aliases and their rows
//   GET  /api/event-producers?event=&version=                   automations publishing that event, with digests
//   PUT  /api/automations/:id/event-subscriptions/:alias/binding  bind or rebind (→ pending)
//   POST /api/automations/:id/event-subscriptions/:alias/approve  approve the reviewed digest (→ approved)
//   POST /api/automations/:id/event-subscriptions/:alias/withdraw withdraw (→ withdrawn)
//
// Every mutation needs a revision precondition on the subscription: `If-Match` with its
// revision, or `If-None-Match: *` to bind an alias that has no row yet. What an approval
// requires of the two active deployments is checked here, against the contracts each
// automation runs now; the store and migration 029/030 enforce the state machine itself.
import { Router, type RequestHandler } from "express";
import type { Database as DatabaseType } from "better-sqlite3";
import { z } from "zod";
import { AppError, ForbiddenError, NotFoundError } from "../middleware/error-handler.js";
import { requireAdmin } from "../../auth/auth-middleware.js";
import { mutationIdFromRequest, requireIfMatchRevision } from "../middleware/revision-precondition.js";
import { eventBus, CONFIGURATION_INVALIDATED } from "../../core/event-bus.js";
import { MAX_APPROVED_PER_PRODUCER_EVENT } from "../../db/migrations/029-event-subscriptions.js";
import { activeEventContracts } from "../../event-subscriptions/re-evaluation.js";
import { createEventSubscriptionStore, EventSubscriptionError, type ExpectedRevision, type SubscriptionRow } from "../../event-subscriptions/subscription-store.js";
import type { DeclaredSubscription } from "../../automations/event-contracts.js";
import logger from "../../logger.js";
import type { SubscriptionDiagnostics } from "../../automations/trusted-event-dispatcher.js";

export interface EventSubscriptionRouteOptions {
  db: DatabaseType;
  publicDemo?: boolean;
  /** Per-subscription delivery and drop counts since the process started (F3-E2-C3). */
  diagnostics?: (subscriptionId: string) => SubscriptionDiagnostics | null;
}

const bindBody = z.object({ producerAutomationId: z.string().min(1).max(64) }).strict();
const approveBody = z.object({ expectedDigest: z.string().regex(/^[0-9a-f]{64}$/, "must be the 64-character hex contract digest") }).strict();
const eventQuery = z.object({ event: z.string().min(1).max(64), version: z.coerce.number().int().min(1).max(1_000_000) });

function refusal(status: number, message: string, reason: string, details: Record<string, unknown> = {}): AppError {
  const error = new AppError(status, message);
  error.details = { reason, ...details };
  return error;
}

function translate(error: unknown): never {
  if (error instanceof EventSubscriptionError) {
    if (error.code === "not-found") throw new NotFoundError(error.message);
    if (error.code === "suspended") throw refusal(503, error.message, "machine-access-suspended");
    throw refusal(409, error.message, error.reason ?? "conflict");
  }
  throw error;
}

export function createEventSubscriptionRoutes(options: EventSubscriptionRouteOptions): Router {
  const { db } = options;
  const router = Router();
  const store = createEventSubscriptionStore(db);
  const guard: RequestHandler = (_req, _res, next) => next(options.publicDemo ? new ForbiddenError("Event subscriptions are not available in the public demo") : undefined);
  const noStore: RequestHandler = (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); };
  const pre = [guard, noStore, requireAdmin];

  const automation = (id: string) => db.prepare("SELECT id, name, rule_type FROM automation_rules WHERE id = ?").get(id) as { id: string; name: string; rule_type: string } | undefined;
  function requireAutomationRow(id: string) {
    const row = automation(id);
    if (!row) throw new NotFoundError("Automation not found");
    return row;
  }
  /** The alias as the consumer's active deployment declares it, or a 409. */
  function declaredAlias(consumerId: string, alias: string): DeclaredSubscription {
    const active = activeEventContracts(db, consumerId);
    if (!active.ok) throw refusal(409, "This automation's event contracts cannot be read", "contracts-invalid");
    const declared = active.contracts?.subscribes.find((s) => s.alias === alias);
    if (!declared) throw refusal(409, `The active version of this automation does not declare the alias "${alias}"`, "alias-not-declared");
    return declared;
  }
  /** The expected revision: If-Match, or If-None-Match: * for an alias with no row. */
  function expectedRevision(req: import("express").Request): ExpectedRevision {
    if (req.header("if-none-match")?.trim() === "*" && !req.header("if-match")) return null;
    return requireIfMatchRevision(req);
  }
  function invalidated(req: import("express").Request, row: SubscriptionRow): void {
    eventBus.emit(CONFIGURATION_INVALIDATED, {
      resource: "event-subscription", id: row.id, automationId: row.subscriber_automation_id, revision: row.revision, mutationId: mutationIdFromRequest(req),
    });
  }
  const view = (row: SubscriptionRow | null) => row && {
    id: row.id, alias: row.alias, event: row.event_name, version: row.event_version,
    producerAutomationId: row.producer_automation_id, producerRef: row.producer_ref, producerName: row.producer_automation_id ? automation(row.producer_automation_id)?.name ?? null : null,
    status: row.status, reason: row.status_reason, approvedDigest: row.approved_digest, approvedAt: row.approved_at, approvedBy: row.approved_by, revision: row.revision,
    delivery: options.diagnostics?.(row.id) ?? { delivered: 0, dropped: {}, lastDeliveryAt: null, lastDrop: null },
  };

  router.get("/automations/:id/event-subscriptions", ...pre, (req, res) => {
    const id = String(req.params.id);
    requireAutomationRow(id);
    const active = activeEventContracts(db, id);
    const rows = store.forSubscriber(id);
    const declared = active.ok ? active.contracts?.subscribes ?? [] : [];
    res.json({
      automationId: id,
      contractsReadable: active.ok,
      aliases: declared.map((d) => ({ alias: d.alias, event: d.event, version: d.version, subscription: view(rows.find((r) => r.alias === d.alias) ?? null) })),
      // Rows whose alias the active version no longer declares (kept with their history).
      undeclared: rows.filter((r) => !declared.some((d) => d.alias === r.alias)).map(view),
    });
  });

  router.get("/event-producers", ...pre, (req, res) => {
    const query = eventQuery.parse(req.query);
    const ids = db.prepare("SELECT id, name FROM automation_rules WHERE rule_type = 'script' ORDER BY name, id").all() as Array<{ id: string; name: string }>;
    const producers = [];
    for (const { id, name } of ids) {
      const active = activeEventContracts(db, id);
      const published = active.ok ? active.contracts?.publishes.get(query.event) : undefined;
      if (!published || published.version !== query.version) continue;
      producers.push({ automationId: id, name, event: published.name, version: published.version, digest: published.digest, schema: published.schema, description: published.description ?? null });
    }
    res.json({ event: query.event, version: query.version, producers });
  });

  router.put("/automations/:id/event-subscriptions/:alias/binding", ...pre, (req, res) => {
    const id = String(req.params.id);
    const alias = String(req.params.alias);
    requireAutomationRow(id);
    const expected = expectedRevision(req);
    const body = bindBody.parse(req.body ?? {});
    const declared = declaredAlias(id, alias);
    const producer = automation(body.producerAutomationId);
    if (!producer) throw refusal(409, "The producer automation does not exist", "producer-missing");
    if (producer.id === id) throw refusal(409, "An automation cannot subscribe to its own events", "self-subscription");
    let row: SubscriptionRow;
    try {
      row = store.bind({ subscriberAutomationId: id, alias, eventName: declared.event, eventVersion: declared.version, producerAutomationId: producer.id }, req.user?.userId ?? "unknown", expected);
    } catch (error) {
      translate(error);
    }
    invalidated(req, row);
    logger.info({ subscriptionId: row.id, consumer: id, alias, producer: producer.id }, "Event subscription bound");
    res.json({ subscription: view(row) });
  });

  router.post("/automations/:id/event-subscriptions/:alias/approve", ...pre, (req, res) => {
    const id = String(req.params.id);
    const alias = String(req.params.alias);
    requireAutomationRow(id);
    const expected = requireIfMatchRevision(req);
    const body = approveBody.parse(req.body ?? {});
    const existing = store.forSubscriber(id).find((r) => r.alias === alias);
    if (!existing) throw new NotFoundError("This alias is not bound; bind it to a producer first");
    if (existing.revision !== expected) throw refusal(409, "This subscription changed on the server", "revision-changed");
    if (existing.status === "approved") throw refusal(409, "This subscription is already approved", "already-approved");
    // `withdrawn` → approve is refused by the store (needs-rebind) and by migration 030.
    // The consumer still declares the alias exactly as bound.
    const declared = declaredAlias(id, alias);
    if (declared.event !== existing.event_name || declared.version !== existing.event_version) {
      throw refusal(409, "The alias now declares a different event or version; bind it again", "declaration-changed");
    }
    // The producer still publishes it, and the digest is the one the admin reviewed.
    if (!existing.producer_automation_id) throw refusal(409, "The bound producer no longer exists; bind the subscription to a producer again", "producer-missing");
    const produced = activeEventContracts(db, existing.producer_automation_id);
    const published = produced.ok ? produced.contracts?.publishes.get(existing.event_name) : undefined;
    if (!published || published.version !== existing.event_version) {
      throw refusal(409, "The producer's active version does not publish this event at this version", "producer-not-declaring");
    }
    if (published.digest !== body.expectedDigest) {
      throw refusal(409, "The producer's contract changed after it was reviewed; review it again before approving", "contract-changed", { digest: published.digest });
    }
    const approved = (db.prepare(`SELECT COUNT(*) FROM project_event_subscriptions
      WHERE producer_automation_id = ? AND event_name = ? AND event_version = ? AND status = 'approved'`).pluck()
      .get(existing.producer_automation_id, existing.event_name, existing.event_version)) as number;
    if (approved >= MAX_APPROVED_PER_PRODUCER_EVENT) {
      throw refusal(409, `This producer event already has ${MAX_APPROVED_PER_PRODUCER_EVENT} approved subscriptions`, "fan-out-limit");
    }
    let row: SubscriptionRow;
    try {
      row = store.approve(existing.id, published.digest, req.user?.userId ?? "unknown", expected);
    } catch (error) {
      translate(error);
    }
    invalidated(req, row);
    logger.info({ subscriptionId: row.id, consumer: id, alias, producer: row.producer_automation_id, digest: row.approved_digest }, "Event subscription approved");
    res.json({ subscription: view(row) });
  });

  router.post("/automations/:id/event-subscriptions/:alias/withdraw", ...pre, (req, res) => {
    const id = String(req.params.id);
    const alias = String(req.params.alias);
    requireAutomationRow(id);
    const expected = requireIfMatchRevision(req);
    const existing = store.forSubscriber(id).find((r) => r.alias === alias);
    if (!existing) throw new NotFoundError("This alias is not bound");
    let row: SubscriptionRow;
    try {
      row = store.withdraw(existing.id, req.user?.userId ?? "unknown", expected);
    } catch (error) {
      translate(error);
    }
    invalidated(req, row);
    logger.info({ subscriptionId: row.id, consumer: id, alias }, "Event subscription withdrawn");
    res.json({ subscription: view(row) });
  });

  return router;
}

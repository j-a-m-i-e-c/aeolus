// frontend/src/lib/event-subscriptions-api.ts — the admin event subscription API (F3-E2-C2),
// for the Events view's bindings (F3-E3 S2).
//
// Admin only and refused in the public demo; the server enforces both. Every mutation sends
// the subscription's revision (`If-Match`), or `If-None-Match: *` to bind an alias that has
// no subscription yet, so a change made elsewhere since the last read is refused (409
// revision-changed) instead of overwritten. Each mutation's id is remembered, so this
// browser ignores the echo of its own change on the WebSocket.
import { authFetch } from "./auth-fetch";
import { API_URL } from "./env";
import { createMutationId, rememberLocalMutation } from "./mutation-id";
import type { ContractSchema } from "./event-contracts-api";

export type SubscriptionStatus = "pending" | "approved" | "stale" | "unavailable" | "withdrawn";

export interface SubscriptionDelivery {
  delivered: number;
  dropped: Record<string, number>;
  lastDeliveryAt: number | null;
  lastDrop: { reason: string; at: number } | null;
}

export interface SubscriptionView {
  id: string;
  alias: string;
  event: string;
  version: number;
  producerAutomationId: string | null;
  producerRef: string;
  producerName: string | null;
  status: SubscriptionStatus;
  reason: string | null;
  approvedDigest: string | null;
  approvedAt: number | null;
  approvedBy: string | null;
  revision: number;
  /** Since the backend started. */
  delivery: SubscriptionDelivery;
}

export interface DeclaredAlias {
  alias: string;
  event: string;
  version: number;
  subscription: SubscriptionView | null;
}

export interface SubscriptionsResponse {
  automationId: string;
  /** False when the active deployment's contracts cannot be read. */
  contractsReadable: boolean;
  /** The aliases the active deployment declares. */
  aliases: DeclaredAlias[];
  /** Subscriptions whose alias the active deployment no longer declares. */
  undeclared: SubscriptionView[];
}

export interface EventProducer {
  automationId: string;
  name: string;
  event: string;
  version: number;
  digest: string;
  schema: ContractSchema;
  description: string | null;
}

export class EventSubscriptionsRequestError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly reason?: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "EventSubscriptionsRequestError";
  }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const mutating = init.method !== undefined && init.method !== "GET";
  const headers: Record<string, string> = { "Content-Type": "application/json", ...(init.headers as Record<string, string> | undefined) };
  if (mutating) {
    const mutationId = createMutationId();
    rememberLocalMutation(mutationId);
    headers["X-Aeolus-Mutation-Id"] = mutationId;
  }
  const res = await authFetch(`${API_URL}${path}`, { ...init, cache: "no-store", headers });
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: unknown; details?: unknown };
    const details = body.details && typeof body.details === "object" && !Array.isArray(body.details) ? body.details as Record<string, unknown> : {};
    throw new EventSubscriptionsRequestError(
      res.status,
      typeof body.error === "string" ? body.error : `Request failed (${res.status})`,
      typeof details.reason === "string" ? details.reason : undefined,
      details,
    );
  }
  return res.json() as Promise<T>;
}

const seg = encodeURIComponent;
const subscriptionPath = (automationId: string, alias: string) => `/api/automations/${seg(automationId)}/event-subscriptions/${seg(alias)}`;

export function fetchEventSubscriptions(automationId: string): Promise<SubscriptionsResponse> {
  return call(`/api/automations/${seg(automationId)}/event-subscriptions`);
}

export function fetchEventProducers(event: string, version: number): Promise<{ event: string; version: number; producers: EventProducer[] }> {
  return call(`/api/event-producers?event=${seg(event)}&version=${version}`);
}

/** Bind or rebind. `revision` null binds an alias that has no subscription yet. */
export function bindSubscription(automationId: string, alias: string, producerAutomationId: string, revision: number | null): Promise<{ subscription: SubscriptionView }> {
  return call(`${subscriptionPath(automationId, alias)}/binding`, {
    method: "PUT",
    headers: revision === null ? { "If-None-Match": "*" } : { "If-Match": `"${revision}"` },
    body: JSON.stringify({ producerAutomationId }),
  });
}

/** Approve the producer contract the admin reviewed, by its digest. */
export function approveSubscription(automationId: string, alias: string, revision: number, expectedDigest: string): Promise<{ subscription: SubscriptionView }> {
  return call(`${subscriptionPath(automationId, alias)}/approve`, {
    method: "POST",
    headers: { "If-Match": `"${revision}"` },
    body: JSON.stringify({ expectedDigest }),
  });
}

export function withdrawSubscription(automationId: string, alias: string, revision: number): Promise<{ subscription: SubscriptionView }> {
  return call(`${subscriptionPath(automationId, alias)}/withdraw`, {
    method: "POST",
    headers: { "If-Match": `"${revision}"` },
    body: "{}",
  });
}

// ---------- wording ----------

const STATUS_REASONS: Record<string, string> = {
  rebound: "bound to a new producer, waiting for approval",
  "producer-contract-changed": "the producer's contract changed since it was approved",
  "consumer-declaration-changed": "this automation now declares a different event or version for the alias",
  "producer-deleted": "the producer was deleted",
  "producer-not-declaring": "the producer's active version no longer publishes this event at this version",
  "alias-removed": "this automation's active version no longer declares the alias",
  admin: "withdrawn by an admin",
  "access-recovery": "withdrawn by machine-access recovery",
  "subscriber-deleted": "the subscriber was deleted",
};

export function describeSubscription(s: Pick<SubscriptionView, "status" | "reason"> | null): { tone: "ok" | "warn" | "off" | "error"; label: string; detail: string } {
  if (!s) return { tone: "off", label: "Not bound", detail: "No producer is bound, so nothing is delivered." };
  const why = s.reason ? STATUS_REASONS[s.reason] ?? s.reason : null;
  switch (s.status) {
    case "approved":
      return { tone: "ok", label: "Approved", detail: "Delivered from the bound producer while its contract matches the approved digest." };
    case "pending":
      return { tone: "warn", label: "Pending", detail: `Waiting for an admin to review and approve the producer's contract${why ? `: ${why}` : ""}. Nothing is delivered.` };
    case "stale":
      return { tone: "warn", label: "Stale", detail: `${capital(why ?? "the contract changed")}. Nothing is delivered until the current contract is approved.` };
    case "unavailable":
      return { tone: "error", label: "Unavailable", detail: `${capital(why ?? "the producer or the alias is gone")}. Nothing is delivered.` };
    case "withdrawn":
      return { tone: "off", label: "Withdrawn", detail: `${capital(why ?? "withdrawn")}. Bind it again to approve it.` };
  }
}

const DROPS: Record<string, string> = {
  suspended: "machine access suspended",
  not_ready: "consumer not ready",
  stale: "approval no longer matched",
  not_running: "consumer not running",
  not_events_trigger: "consumer does not use the events trigger",
  not_declared: "consumer no longer declares the alias",
  queue_full: "consumer queue full",
  superseded: "changed while waiting",
};
export const describeDrop = (reason: string) => DROPS[reason] ?? reason.replace(/_/g, " ");

/** What a refused change means, for the reasons the routes return. */
export function describeSubscriptionRefusal(error: unknown): string {
  if (!(error instanceof EventSubscriptionsRequestError)) return error instanceof Error ? error.message : "The request failed";
  if (error.status === 403) return "Event subscriptions are not available in this session (admins only, never in the public demo).";
  if (error.status === 503) {
    if (error.reason === "machine-access-suspended") return "Approvals are refused while machine access is suspended. Recover machine access first; nothing changed.";
    return `The access journal could not record this change, so nothing changed and any approval still stands. ${error.message}`;
  }
  switch (error.reason) {
    case "revision-changed": return "This subscription changed on the server since it was shown. It has been reloaded: review it again.";
    case "contract-changed": return "The producer's contract changed after it was reviewed. Nothing was approved: review the new contract.";
    case "already-approved": return "This subscription is already approved.";
    case "needs-rebind": return "A withdrawn subscription must be bound again before it can be approved.";
    case "declaration-changed": return "This automation's active version now declares a different event or version for the alias. Bind it again.";
    case "producer-not-declaring": return "The producer's active version no longer publishes this event at this version.";
    case "producer-missing": return "The producer automation no longer exists. Bind the alias to another producer.";
    case "self-subscription": return "An automation cannot subscribe to its own events.";
    case "alias-not-declared": return "The active version of this automation does not declare this alias. Save the project first.";
    case "fan-out-limit": return "This producer event already has the most approved subscriptions allowed (32).";
    case "contracts-invalid": return "This automation's event contracts cannot be read.";
    default: return error.message;
  }
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

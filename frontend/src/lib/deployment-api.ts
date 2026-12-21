// frontend/src/lib/deployment-api.ts — an automation's deployment history (F2): list, read,
// pin, preview a restore, and restore a version as a new deployment.
//
// The server decides everything: what a restore would change, whether it compiles today,
// whether current bindings can fill its roles, and whether it may proceed. A restore sends
// the revision its preview was based on, so a change in between is refused, not merged.
import { authFetch } from "./auth-fetch";
import { API_URL } from "./env";
import { createMutationId } from "./mutation-id";

export type DeploymentOrigin = "baseline" | "created" | "installed" | "source" | "metadata" | "restored";

export interface DeploymentSummary {
  id: string;
  generation: number;
  origin: DeploymentOrigin;
  authoringRevision: number;
  fingerprint: string;
  bytes: number;
  pinned: boolean;
  /** The deployment the automation runs now. */
  current: boolean;
  restoredFromGeneration: number | null;
  note: string | null;
  provenanceDigest: string | null;
  createdBy: string;
  createdAt: number;
}

export interface DeploymentTrigger {
  type: string | null;
  topic: string | null;
  cronExpression: string | null;
}
export interface DeploymentCondition {
  type: string;
  value: string | null;
}

export interface DeploymentContent {
  project: { logicEntry: string; uiEntry: string | null; files: Array<{ path: string; content: string }> };
  trigger: DeploymentTrigger;
  condition: DeploymentCondition | null;
  declarations: { package: { id: string; name: string; version: string }; requirements: unknown } | null;
}

export type RuntimeStatus =
  | { state: "running"; generation: number | null; since: number }
  | { state: "stopped"; generation: number | null; since: number }
  | { state: "not-running"; generation: number | null; reason: string; message: string; since: number }
  | { state: "paused"; generation: number | null; reason: string; running: number; since: number };

export interface DeploymentUsage {
  count: number;
  bytes: number;
  pinnedCount: number;
  limits: { perAutomationCount: number; perAutomationBytes: number };
}

export interface DeploymentHistory {
  supported: boolean;
  revision: number;
  activeGeneration: number | null;
  runtime: RuntimeStatus | null;
  deployments: DeploymentSummary[];
  usage: DeploymentUsage;
}

export type FileChange = "unchanged" | "changed" | "added" | "removed";

export interface RestorePreview {
  basedOnRevision: number;
  enabled: boolean;
  running: number;
  restoring: boolean;
  runtime: RuntimeStatus | null;
  fromGeneration: number;
  currentGeneration: number | null;
  candidateFingerprint: string;
  identicalToCurrent: boolean;
  compile: { ok: true } | { ok: false; problems: Array<{ path?: string; line: number; column: number; message: string }> };
  files: Array<{ path: string; change: FileChange; currentBytes: number | null; restoredBytes: number | null }>;
  trigger: {
    selected: "current" | "historical";
    current: { trigger: DeploymentTrigger; condition: DeploymentCondition | null };
    historical: { trigger: DeploymentTrigger; condition: DeploymentCondition | null };
    differs: boolean;
  };
  declarations: { current: { name: string; version: string } | null; restored: { name: string; version: string } | null; rolesAdded: string[]; rolesRemoved: string[] };
  bindings: Array<{ role: string; optional: boolean; status: string; deviceId: string | null; problem?: string }>;
  activation: { ready: boolean; problems: Array<{ role: string; message: string }> };
  api: { declares: boolean; published: boolean; matchesPublished: boolean; republishRequired: boolean; routes: string[] };
}

export interface RestoreResult {
  revision: number;
  deployment: DeploymentSummary;
  runtime: RuntimeStatus | null;
}

export class DeploymentRequestError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly reason?: string,
    /** Everything else the server sent in `details`: problems, running, the runtime it left. */
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "DeploymentRequestError";
  }

  /** The runtime the automation was left in, when the server reported it. */
  get runtime(): RuntimeStatus | null {
    return (this.details.runtime as RuntimeStatus | undefined) ?? null;
  }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const mutating = init.method !== undefined && init.method !== "GET";
  const res = await authFetch(`${API_URL}${path}`, {
    ...init,
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      ...(mutating ? { "X-Aeolus-Mutation-Id": createMutationId() } : {}),
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: unknown; details?: Record<string, unknown> };
    const details = body.details ?? {};
    throw new DeploymentRequestError(
      res.status,
      typeof body.error === "string" ? body.error : `Request failed (${res.status})`,
      typeof details.reason === "string" ? details.reason : undefined,
      details,
    );
  }
  return res.json() as Promise<T>;
}

const id = encodeURIComponent;

export function fetchDeploymentHistory(automationId: string): Promise<DeploymentHistory> {
  return call<DeploymentHistory>(`/api/automations/${id(automationId)}/deployments?limit=100`);
}

export function fetchDeployment(automationId: string, generation: number): Promise<DeploymentSummary & { content: DeploymentContent }> {
  return call(`/api/automations/${id(automationId)}/deployments/${generation}`);
}

export function setDeploymentPinned(automationId: string, generation: number, pinned: boolean): Promise<{ deployment: DeploymentSummary }> {
  return call(`/api/automations/${id(automationId)}/deployments/${generation}/pin`, { method: "POST", body: JSON.stringify({ pinned }) });
}

export function previewRestore(automationId: string, generation: number, trigger: "current" | "historical"): Promise<RestorePreview> {
  return call(`/api/automations/${id(automationId)}/deployments/preview`, { method: "POST", body: JSON.stringify({ fromGeneration: generation, trigger }) });
}

export function restoreDeployment(
  automationId: string,
  generation: number,
  basedOnRevision: number,
  options: { trigger: "current" | "historical"; note?: string; disable?: boolean },
): Promise<RestoreResult> {
  const note = options.note?.trim();
  return call(`/api/automations/${id(automationId)}/deployments/${generation}/restore`, {
    method: "POST",
    headers: { "If-Match": `"${basedOnRevision}"` },
    body: JSON.stringify({ trigger: options.trigger, ...(note ? { note } : {}), ...(options.disable ? { disable: true } : {}) }),
  });
}

/** Plain words for how a deployment came about. */
export function describeOrigin(deployment: Pick<DeploymentSummary, "origin" | "restoredFromGeneration">): string {
  switch (deployment.origin) {
    case "baseline": return "Recorded when history began";
    case "created": return "Created";
    case "installed": return "Installed from a package";
    case "source": return "Source or trigger saved";
    case "metadata": return "Package details saved";
    case "restored": return deployment.restoredFromGeneration ? `Restored from version ${deployment.restoredFromGeneration}` : "Restored";
  }
}

/** What is running, in plain words, with a tone for its label. */
export function describeRuntime(runtime: RuntimeStatus | null): { tone: "ok" | "warn" | "error" | "off"; text: string } {
  if (!runtime) return { tone: "off", text: "Not started yet" };
  const version = runtime.generation !== null ? `version ${runtime.generation}` : "its current source";
  switch (runtime.state) {
    case "running": return { tone: "ok", text: `Running ${version}` };
    case "stopped": return { tone: "off", text: `Disabled (${version})` };
    case "paused": return {
      tone: "warn",
      text: runtime.reason === "restoring"
        ? `Restoring: waiting for ${runtime.running} running execution${runtime.running === 1 ? "" : "s"}`
        : `Paused (${version})`,
    };
    case "not-running": return { tone: "error", text: runtime.message };
  }
}

/** Plain words for a trigger and condition pair. */
export function describeTriggerPair(pair: { trigger: DeploymentTrigger; condition: DeploymentCondition | null }): string {
  const { trigger, condition } = pair;
  const base = trigger.type === "cron" ? `Schedule ${trigger.cronExpression ?? ""}`.trim()
    : trigger.type === "none" ? "No trigger"
      : trigger.type === "events" ? "Approved events"
      : trigger.type === "shared-state" ? `Shared State ${trigger.topic ?? ""}`.trim()
        : `MQTT ${trigger.topic ?? ""}`.trim();
  return condition ? `${base}, when ${condition.type}${condition.value != null ? ` ${condition.value}` : ""}` : base;
}

/** What a refused restore means, in the operator's terms. */
export function describeRestoreRefusal(error: DeploymentRequestError): string {
  switch (error.reason) {
    case "revision-changed": return "This automation changed after the preview, so nothing was restored. The preview has been refreshed; check it and restore again.";
    case "restore-in-progress": return "Another restore of this automation is in progress. Wait for it to finish, then preview again.";
    case "drain-timeout": return `Executions were still running when the wait ran out, so nothing was restored. The current version is running again.`;
    case "bindings-incomplete": return "A required role of this version is not bound to a usable device. Bind it first, or restore it disabled.";
    case "compile-failed": return "This version does not compile with today's compiler, so it cannot be restored.";
    case "already-current": return "The automation already runs exactly this version.";
    case "history-full": return "The deployment history is full of pinned and active versions, so nothing was restored. Unpin an older version to make room.";
    case "busy": return "The server is compiling other versions. Try again in a moment.";
    default: return error.message;
  }
}

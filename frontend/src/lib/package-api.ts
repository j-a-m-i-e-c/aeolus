// frontend/src/lib/package-api.ts — Portable Automation Projects (F1): export, the
// inert Library, installing a Library entry as a disabled automation, device role
// bindings and enabling against a reviewed revision.
//
// The server decides everything here: who may import or install (admins), whether a
// package verifies and compiles, which devices can fill a role, and whether an
// automation may be enabled. The UI only shows those answers and sends decisions back.

import type { AutomationTriggerType } from "./automation-contract";
import { authFetch } from "./auth-fetch";
import { API_URL } from "./env";
import { createMutationId } from "./mutation-id";

export const PACKAGE_MEDIA_TYPE = "application/vnd.aeolus.project-package+json";
export const PACKAGE_FILE_EXTENSION = ".aeolus-project.json";
/** The server refuses larger package documents. */
export const MAX_PACKAGE_BYTES = 2 * 1024 * 1024;

export type PackageTriggerType = AutomationTriggerType;

export interface PackageTrigger {
  type: PackageTriggerType;
  topic?: string;
  cronExpression?: string;
}

export interface PackageRole {
  name: string;
  description?: string;
  deviceType?: string;
  capabilities: string[];
  optional?: boolean;
}

export interface PackageIdentity {
  id: string;
  name: string;
  version: string;
  description?: string;
  license?: string;
}

export interface PackageDeclarations {
  package: PackageIdentity;
  requirements: { roles: PackageRole[]; connectors: string[] };
}

export interface PackageEvents {
  publishes: { name: string; version: number }[];
  subscribes: { alias: string; event: string; version: number }[];
}

export interface PackageMetadataRecord extends PackageDeclarations {
  events?: PackageEvents | null;
  automationId: string;
  updatedBy: string;
  updatedAt: number;
  /** The document digest this automation was installed from, or null when authored here. */
  installedFromDigest: string | null;
}

export interface PackageProblem {
  at?: string;
  message: string;
}

export interface PackageSummary {
  events?: PackageEvents | null;
  id: string;
  name: string;
  version: string;
  fileCount: number;
  sourceBytes: number;
  hasUi: boolean;
  declaresApi: boolean;
  apiRoutes: string[];
  trigger: PackageTrigger;
  roles: PackageRole[];
  connectors: string[];
}

export interface DeviceCandidate {
  id: string;
  name: string;
  type: string;
}

export interface RoleRequirement extends PackageRole {
  candidateCount: number;
  candidates: DeviceCandidate[];
}

export interface ConnectorRequirement {
  id: string;
  known: boolean;
  enabledInstances: number;
}

export interface InspectResult {
  summary: PackageSummary;
  compile: { ok: true };
  connectors: ConnectorRequirement[];
  roles: RoleRequirement[];
  /** Whether the Library already holds this id and version, and whether it is the same document. */
  library: { libraryId: string; sameContent: boolean } | null;
  notices: string[];
}

export interface LibraryEntry {
  id: string;
  packageId: string;
  version: string;
  name: string;
  digest: string;
  documentBytes: number;
  importedBy: string;
  importedAt: number;
}

export interface LibraryEntryDetail {
  entry: LibraryEntry;
  summary: PackageSummary;
  project: { logicEntry: string; uiEntry: string | null; files: Array<{ path: string; bytes: number; content: string }> };
  trigger: PackageTrigger;
  requirements: PackageDeclarations["requirements"];
  connectors: ConnectorRequirement[];
  roles: RoleRequirement[];
  notices: string[];
}

export type BindingStatus = "bound" | "unbound" | "missing-device" | "incompatible";

export interface RoleBindingView {
  role: string;
  optional: boolean;
  deviceType?: string;
  capabilities: string[];
  deviceId: string | null;
  status: BindingStatus;
  problem?: string;
}

export interface BindingProblem {
  role: string;
  message: string;
}

export interface Activation {
  ready: boolean;
  problems: BindingProblem[];
}

export interface InstallResult {
  automationId: string;
  revision: number;
  enabled: false;
  installedFrom: { libraryId: string; packageId: string; version: string; digest: string };
  bindings: RoleBindingView[];
  activation: Activation;
  notices: string[];
}

/** Everything enabling an automation decides on, read together by the server. */
export interface ActivationReview {
  automationId: string;
  name: string;
  enabled: boolean;
  /** Send this back as If-Match to enable exactly what was reviewed. */
  revision: number;
  package: PackageIdentity;
  /** The digest of the package document it was installed from: original provenance only. */
  installedFrom: { digest: string } | null;
  bindings: Array<RoleBindingView & { candidateCount: number; candidates: DeviceCandidate[] }>;
  activation: Activation;
  /** The server's trust notice for imported code, shown exactly as sent. Null when authored here. */
  trustNotice: string | null;
}

export class PackageRequestError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly reason?: string,
    public readonly problems: Array<PackageProblem | BindingProblem> = [],
    /** The current revision, when the server refused a stale one. */
    public readonly revision?: number,
  ) {
    super(message);
    this.name = "PackageRequestError";
  }
}

async function failure(res: Response): Promise<PackageRequestError> {
  const body = await res.json().catch(() => ({})) as { error?: unknown; details?: { reason?: unknown; problems?: unknown; revision?: unknown } };
  const details = body.details ?? {};
  return new PackageRequestError(
    res.status,
    typeof body.error === "string" ? body.error : `Request failed (${res.status})`,
    typeof details.reason === "string" ? details.reason : undefined,
    Array.isArray(details.problems) ? details.problems as PackageProblem[] : [],
    typeof details.revision === "number" ? details.revision : undefined,
  );
}

async function call<T>(path: string, init: RequestInit & { retryUnauthorized?: boolean } = {}): Promise<T> {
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
  if (!res.ok) throw await failure(res);
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

const id = encodeURIComponent;
const ifMatch = (revision: number) => ({ "If-Match": `"${revision}"` });
/** A package document goes as itself, in its own media type. */
const packageBody = (text: string): RequestInit => ({ method: "POST", body: text, headers: { "Content-Type": PACKAGE_MEDIA_TYPE } });

// ─── One automation ──────────────────────────────────────────────────────────

/** The automation's package metadata, or null when none is set. */
export async function fetchPackageMetadata(automationId: string): Promise<PackageMetadataRecord | null> {
  try {
    return await call<PackageMetadataRecord>(`/api/automations/${id(automationId)}/package-metadata`);
  } catch (error) {
    if (error instanceof PackageRequestError && error.status === 404) return null;
    throw error;
  }
}

export const savePackageMetadata = (automationId: string, revision: number, declarations: PackageDeclarations) =>
  call<PackageMetadataRecord & { revision: number }>(`/api/automations/${id(automationId)}/package-metadata`, {
    method: "PUT", body: JSON.stringify(declarations), headers: ifMatch(revision),
  });

/** The package document for exactly `revision`; a newer project is refused, not exported. */
export async function exportPackage(automationId: string, revision: number): Promise<{ text: string; filename: string; revision: number }> {
  const res = await authFetch(`${API_URL}/api/automations/${id(automationId)}/package`, { cache: "no-store", headers: ifMatch(revision) });
  if (!res.ok) throw await failure(res);
  const text = await res.text();
  // A cross-origin dashboard cannot read Content-Disposition or ETag unless the server
  // exposes them, so the name also comes from the document, as the server builds it.
  const disposition = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1];
  let fromDocument: string | undefined;
  try {
    const identity = (JSON.parse(text) as { package?: { id?: unknown; version?: unknown } }).package;
    if (typeof identity?.id === "string" && typeof identity.version === "string") fromDocument = `${identity.id}-${identity.version}${PACKAGE_FILE_EXTENSION}`;
  } catch { /* named below */ }
  const filename = disposition ?? fromDocument ?? `package${PACKAGE_FILE_EXTENSION}`;
  // If-Match made the server export exactly this revision, or refuse.
  const etag = Number((res.headers.get("ETag") ?? "").replace(/"/g, ""));
  return { text, filename, revision: Number.isInteger(etag) && etag > 0 ? etag : revision };
}

export const fetchActivation = (automationId: string, signal?: AbortSignal) =>
  call<ActivationReview>(`/api/automations/${id(automationId)}/activation`, { signal });

export const saveRoleBindings = (automationId: string, revision: number, bindings: Record<string, string | null>) =>
  call<{ automationId: string; revision: number; bindings: RoleBindingView[]; activation: Activation }>(`/api/automations/${id(automationId)}/role-bindings`, {
    method: "PUT", body: JSON.stringify({ bindings }), headers: ifMatch(revision),
  });

/** Enable exactly the reviewed revision. The server refuses a stale revision or unusable bindings. */
export const enableReviewed = (automationId: string, revision: number) =>
  call<{ success: true; enabled: boolean }>(`/api/automations/${id(automationId)}/toggle`, {
    method: "PATCH", body: JSON.stringify({ enabled: true }), headers: ifMatch(revision),
  });

// ─── Inspect and the Library (admin only) ────────────────────────────────────

const BASE = "/api/project-packages";

export const inspectPackage = (text: string) => call<InspectResult>(`${BASE}/inspect`, packageBody(text));
export const importPackage = (text: string) =>
  call<{ entry: LibraryEntry; created: boolean; summary: PackageSummary; notices: string[] }>(`${BASE}/library`, packageBody(text));
export const fetchLibrary = () => call<LibraryEntry[]>(`${BASE}/library`);
export const fetchLibraryEntry = (libraryId: string) => call<LibraryEntryDetail>(`${BASE}/library/${id(libraryId)}`);
export const deleteLibraryEntry = (libraryId: string) => call<void>(`${BASE}/library/${id(libraryId)}`, { method: "DELETE" });
export const installLibraryEntry = (libraryId: string, body: {
  trigger: PackageTrigger; name?: string; bindings?: Record<string, string>; submission?: { id: string; digest: string };
}) => call<InstallResult>(`${BASE}/library/${id(libraryId)}/install`, {
  method: "POST", body: JSON.stringify(body), retryUnauthorized: false,
});

export const checkLibraryInstallation = (libraryId: string, submission: string) =>
  call<{ automationId: string; name: string; enabled: boolean }>(`${BASE}/library/${id(libraryId)}/installations/${id(submission)}`);

/** A package trigger in words. */
export function describePackageTrigger(trigger: PackageTrigger): string {
  if (trigger.type === "cron") return `Schedule ${trigger.cronExpression ?? ""}`.trim();
  if (trigger.type === "none") return "Manual or event-driven (no trigger)";
  if (trigger.type === "shared-state") return `Shared State ${trigger.topic ?? ""}`.trim();
  if (trigger.type === "events") return "Approved events";
  return trigger.topic ? `MQTT ${trigger.topic}` : "MQTT, no topic suggested";
}
/** A short, readable form of a SHA-256 digest; the full value stays available to copy. */
export const shortDigest = (digest: string) => `${digest.slice(0, 12)}…${digest.slice(-6)}`;

/** A chosen file's text. FileReader works in every supported browser and in jsdom. */
export function readFileText(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(reader.error ?? new Error("The file could not be read"));
    reader.readAsText(file);
  });
}
/** Save text as a file in the browser. */
export function downloadText(text: string, filename: string, type = PACKAGE_MEDIA_TYPE): void {
  if (typeof URL.createObjectURL !== "function") return;
  const href = URL.createObjectURL(new Blob([text], { type }));
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Released after the browser has started the download.
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

// src/project-package/package-codec.ts — the portable Automation Project package (F1).
//
// A package is one JSON document: the project's source files, its suggested trigger,
// the device roles and connectors it needs, and checksums. It is a description of
// source, never of an installation: it has no automation id, owner, tab, enabled
// flag, revision, API slug, publication, grant, key, credential, device id, device
// state, automation state, telemetry or command evidence, and the schema is strict, so
// a document that carries any of them is refused rather than partly accepted.
//
// This module only encodes and validates. It has no database, network or runtime
// access and never compiles or runs the source; decoding is the check that runs
// before anything else looks at an untrusted package. Checksums detect corruption
// and hand edits. They are not signatures and say nothing about who wrote the code.
import { createHash } from "node:crypto";
import { z } from "zod";
import { AUTOMATION_TRIGGER_TYPES } from "../core/types.js";
import {
  AutomationProjectCompileError,
  DEFAULT_LOGIC_ENTRY,
  DEFAULT_UI_ENTRY,
  MAX_PROJECT_BYTES,
  MAX_PROJECT_FILE_BYTES,
  MAX_PROJECT_FILES,
  normalizeProjectPath,
  type AutomationProjectFile,
} from "../automations/automation-project.js";
import { hashSources, API_HANDLERS_ENTRY } from "../project-api/api-compiler.js";
import { API_MANIFEST_PATH, parseApiManifest } from "../project-api/manifest.js";
import { isValidCron } from "../automations/cron-utils.js";
import { validateSharedStatePattern } from "../shared-state/shared-state-limits.js";

export const PACKAGE_FORMAT = "aeolus.project-package";
export const PACKAGE_FORMAT_VERSION = 1;
/** Conventional file extension for a package document. */
export const PACKAGE_FILE_EXTENSION = ".aeolus-project.json";
/**
 * Upper bound on the document text. 512 KiB of source can grow when JSON escapes it
 * (quotes, backslashes, control characters), so this leaves room without letting an
 * oversized document reach JSON.parse.
 */
export const MAX_PACKAGE_BYTES = 2 * 1024 * 1024;
export const MAX_ROLES = 32;
export const MAX_ROLE_CAPABILITIES = 16;
export const MAX_CONNECTORS = 8;

/** Lowercase dotted or hyphenated name, e.g. "com.example.tank-monitor" or a generated id. */
const PACKAGE_ID = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const ROLE_NAME = /^[a-z][a-z0-9-]{0,31}$/;
/** Device capability strings as connectors report them: "on/off", "brightness", "energy-monitoring". */
const CAPABILITY = /^[a-z0-9][a-z0-9/_.-]{0,47}$/;
const DEVICE_TYPE = /^[a-z][a-z0-9_-]{0,31}$/;
const CONNECTOR_ID = /^[a-z][a-z0-9-]{0,63}$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** Credential shapes a package must never carry: an Aeolus API key, or a PEM private key. */
const CREDENTIAL_SHAPES: Array<{ label: string; pattern: RegExp }> = [
  { label: "an Aeolus API key", pattern: /aeo_[0-9a-f]{16}_[A-Za-z0-9_-]{43}/ },
  { label: "a private key", pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/ },
];

const text = (max: number) => z.string().max(max);

const fileSchema = z.object({
  path: z.string().min(1).max(240),
  sha256: z.string().regex(SHA256),
  content: z.string(),
}).strict();

const triggerSchema = z.object({
  type: z.enum(AUTOMATION_TRIGGER_TYPES),
  topic: text(500).optional(),
  cronExpression: text(200).optional(),
}).strict();

const roleSchema = z.object({
  name: z.string().regex(ROLE_NAME, "must be lowercase letters, digits and hyphens, starting with a letter (at most 32)"),
  description: text(500).optional(),
  deviceType: z.string().regex(DEVICE_TYPE).optional(),
  capabilities: z.array(z.string().regex(CAPABILITY, "is not a capability name")).max(MAX_ROLE_CAPABILITIES),
  optional: z.boolean().optional(),
}).strict();

const metadataSchema = z.object({
  id: z.string().min(3).max(64).regex(PACKAGE_ID, "must be lowercase letters and digits, separated by single dots or hyphens"),
  name: z.string().min(1).max(100).refine((value) => value.trim() === value && value.trim().length > 0, "must not be blank or start or end with spaces"),
  version: z.string().regex(VERSION, "must be MAJOR.MINOR.PATCH"),
  description: text(2000).optional(),
  license: text(64).optional(),
}).strict();

const requirementsSchema = z.object({
  roles: z.array(roleSchema).max(MAX_ROLES),
  connectors: z.array(z.string().regex(CONNECTOR_ID)).max(MAX_CONNECTORS),
}).strict();

const documentSchema = z.object({
  format: z.literal(PACKAGE_FORMAT),
  formatVersion: z.literal(PACKAGE_FORMAT_VERSION),
  package: metadataSchema,
  project: z.object({
    logicEntry: z.string().min(1).max(240),
    uiEntry: z.string().min(1).max(240).nullable(),
    files: z.array(fileSchema).min(1).max(MAX_PROJECT_FILES),
  }).strict(),
  trigger: triggerSchema,
  requirements: requirementsSchema,
  integrity: z.object({
    algorithm: z.literal("sha256"),
    files: z.string().regex(SHA256),
    document: z.string().regex(SHA256),
  }).strict(),
}).strict();

export type PackageDocument = z.infer<typeof documentSchema>;
export type PackageMetadata = z.infer<typeof metadataSchema>;
export type PackageTrigger = z.infer<typeof triggerSchema>;
export type PackageRole = z.infer<typeof roleSchema>;
export type PackageRequirements = z.infer<typeof requirementsSchema>;

export interface PackageProblem {
  /** Where in the document: a file path, or a field such as "requirements.roles.0.name". */
  at?: string;
  message: string;
}

export class ProjectPackageError extends Error {
  constructor(public readonly problems: PackageProblem[]) {
    const describe = (p: PackageProblem) => (p.at ? `${p.at}: ${p.message}` : p.message);
    super(problems.length === 1 ? describe(problems[0]!) : `${problems.length} problems in the package: ${problems.slice(0, 5).map(describe).join("; ")}`);
    this.name = "ProjectPackageError";
  }
}

/** What an importer can show before anything is stored: no source is compiled or run. */
export interface PackageSummary {
  id: string;
  name: string;
  version: string;
  fileCount: number;
  sourceBytes: number;
  hasUi: boolean;
  /** True when the project declares Project API routes. Imported APIs are never published. */
  declaresApi: boolean;
  /** The API route ids, when it declares an API. */
  apiRoutes: string[];
  trigger: PackageTrigger;
  roles: PackageRole[];
  connectors: string[];
}

export type DecodeResult =
  | { ok: true; document: PackageDocument; summary: PackageSummary }
  | { ok: false; problems: PackageProblem[] };

export interface PackageInput {
  package: PackageMetadata;
  project: { files: AutomationProjectFile[]; logicEntry?: string; uiEntry?: string | null };
  trigger: PackageTrigger;
  requirements?: Partial<PackageRequirements>;
}

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

/** JSON with object keys sorted at every level, so equal documents hash equally. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(",")}}`;
}

/** The document digest: SHA-256 of the canonical JSON of everything except `integrity`. */
export function documentDigest(document: Omit<PackageDocument, "integrity"> & { integrity?: unknown }): string {
  const { integrity: _ignored, ...rest } = document;
  return sha256(canonicalJson(rest));
}

const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** Problems in the project's files and entries, using the same rules as saving a project. */
function projectProblems(files: AutomationProjectFile[], logicEntry: string, uiEntry: string | null): PackageProblem[] {
  const problems: PackageProblem[] = [];
  const seen = new Set<string>();
  // Paths that differ only by letter case are distinct here but collide when a package
  // is unpacked on a case-insensitive filesystem (Windows, macOS), so they are refused.
  const folded = new Map<string, string>();
  let total = 0;
  if (files.length === 0) problems.push({ at: "project.files", message: "A package must contain at least one source file" });
  if (files.length > MAX_PROJECT_FILES) problems.push({ at: "project.files", message: `A package may contain at most ${MAX_PROJECT_FILES} files` });
  for (const file of files) {
    let canonical: string;
    try {
      canonical = normalizeProjectPath(file.path);
    } catch (error) {
      const detail = error instanceof AutomationProjectCompileError ? error.details[0]?.message : undefined;
      problems.push({ at: file.path, message: detail ?? "Invalid project path" });
      continue;
    }
    if (canonical !== file.path) problems.push({ at: file.path, message: `Path is not in canonical form (expected ${canonical})` });
    if (seen.has(canonical)) problems.push({ at: file.path, message: "Duplicate file path" });
    else if (folded.has(canonical.toLowerCase())) problems.push({ at: file.path, message: `Differs from ${folded.get(canonical.toLowerCase())} only by letter case` });
    seen.add(canonical);
    folded.set(canonical.toLowerCase(), canonical);
    const bytes = Buffer.byteLength(file.content, "utf8");
    if (bytes > MAX_PROJECT_FILE_BYTES) problems.push({ at: file.path, message: `File exceeds ${MAX_PROJECT_FILE_BYTES} bytes` });
    total += bytes;
  }
  if (total > MAX_PROJECT_BYTES) problems.push({ at: "project.files", message: `Source exceeds ${MAX_PROJECT_BYTES} bytes in all` });
  if (!seen.has(logicEntry)) problems.push({ at: "project.logicEntry", message: `Logic entry file not found: ${logicEntry}` });
  if (uiEntry !== null && !seen.has(uiEntry)) problems.push({ at: "project.uiEntry", message: `UI entry file not found: ${uiEntry}` });
  return problems;
}

/** Problems in a declared API, checked as data only: the manifest parses and its handlers file exists. */
function apiProblems(files: AutomationProjectFile[]): { problems: PackageProblem[]; routes: string[] } {
  const manifest = files.find((file) => file.path === API_MANIFEST_PATH);
  if (!manifest) return { problems: [], routes: [] };
  try {
    const { routes } = parseApiManifest(manifest.content);
    const problems = files.some((file) => file.path === API_HANDLERS_ENTRY)
      ? []
      : [{ at: API_MANIFEST_PATH, message: `Handlers file not found: ${API_HANDLERS_ENTRY}` }];
    return { problems, routes: routes.map((route) => route.id) };
  } catch (error) {
    const details = error instanceof AutomationProjectCompileError ? error.details : [{ message: "is invalid" }];
    return { problems: details.map((detail) => ({ at: API_MANIFEST_PATH, message: detail.message })), routes: [] };
  }
}

function triggerProblems(trigger: PackageTrigger): PackageProblem[] {
  const problems: PackageProblem[] = [];
  const has = (field: "topic" | "cronExpression") => trigger[field] !== undefined;
  if (trigger.type === "cron") {
    if (has("topic")) problems.push({ at: "trigger.topic", message: "A cron trigger has no topic" });
    if (!trigger.cronExpression || !isValidCron(trigger.cronExpression.trim())) problems.push({ at: "trigger.cronExpression", message: "A cron trigger needs a valid five-field cron expression" });
  } else if (has("cronExpression")) {
    problems.push({ at: "trigger.cronExpression", message: `A ${trigger.type} trigger has no cron expression` });
  }
  if (trigger.type === "none" && has("topic")) problems.push({ at: "trigger.topic", message: "A manual-only trigger has no topic" });
  if (trigger.type === "events" && has("topic")) problems.push({ at: "trigger.topic", message: "An events trigger has no topic: it is woken only by approved event subscriptions" });
  if (trigger.type === "shared-state") {
    const rejection = validateSharedStatePattern(trigger.topic?.trim() ?? "");
    if (rejection) problems.push({ at: "trigger.topic", message: rejection });
  }
  return problems;
}

function requirementProblems(requirements: PackageRequirements): PackageProblem[] {
  const problems: PackageProblem[] = [];
  const names = new Set<string>();
  requirements.roles.forEach((role, index) => {
    if (names.has(role.name)) problems.push({ at: `requirements.roles.${index}.name`, message: `Duplicate role ${role.name}` });
    names.add(role.name);
    if (new Set(role.capabilities).size !== role.capabilities.length) problems.push({ at: `requirements.roles.${index}.capabilities`, message: `Role ${role.name} repeats a capability` });
  });
  if (new Set(requirements.connectors).size !== requirements.connectors.length) problems.push({ at: "requirements.connectors", message: "A connector is listed twice" });
  return problems;
}

/** Fields of a document where a credential could be pasted. Content is never echoed in a problem. */
function credentialProblems(document: Pick<PackageDocument, "package" | "project" | "requirements">): PackageProblem[] {
  const places: Array<{ at: string; value: string }> = [
    ...document.project.files.map((file) => ({ at: file.path, value: file.content })),
    { at: "package.description", value: document.package.description ?? "" },
    ...document.requirements.roles.map((role, i) => ({ at: `requirements.roles.${i}.description`, value: role.description ?? "" })),
  ];
  const problems: PackageProblem[] = [];
  for (const place of places) {
    for (const shape of CREDENTIAL_SHAPES) {
      if (shape.pattern.test(place.value)) problems.push({ at: place.at, message: `Contains what looks like ${shape.label}; a package must not carry credentials` });
    }
  }
  return problems;
}

function summarise(document: PackageDocument, apiRoutes: string[]): PackageSummary {
  const files = document.project.files;
  return {
    id: document.package.id,
    name: document.package.name,
    version: document.package.version,
    fileCount: files.length,
    sourceBytes: files.reduce((sum, file) => sum + Buffer.byteLength(file.content, "utf8"), 0),
    hasUi: document.project.uiEntry !== null,
    declaresApi: files.some((file) => file.path === API_MANIFEST_PATH),
    apiRoutes,
    trigger: document.trigger,
    roles: document.requirements.roles,
    connectors: document.requirements.connectors,
  };
}

const zodProblems = (error: z.ZodError): PackageProblem[] =>
  error.issues.slice(0, 20).map((issue) => ({ at: issue.path.length ? issue.path.join(".") : undefined, message: issue.message }));

const declarationsSchema = z.object({ package: metadataSchema, requirements: requirementsSchema }).strict();
export interface PackageDeclarations { package: PackageMetadata; requirements: PackageRequirements }

/**
 * Validate an author's package metadata and requirements on their own, as stored per
 * automation before export: the same rules the decoder applies to those sections.
 */
export function parseDeclarations(value: unknown): { ok: true; value: PackageDeclarations } | { ok: false; problems: PackageProblem[] } {
  const parsed = declarationsSchema.safeParse(value);
  if (!parsed.success) return { ok: false, problems: zodProblems(parsed.error) };
  const problems = [
    ...requirementProblems(parsed.data.requirements),
    ...credentialProblems({ ...parsed.data, project: { logicEntry: DEFAULT_LOGIC_ENTRY, uiEntry: null, files: [] } }),
  ];
  return problems.length ? { ok: false, problems } : { ok: true, value: parsed.data };
}

/**
 * Build a package document from a project and its declarations. Deterministic: the
 * same input always gives the same text, so packages diff cleanly in source control.
 * Throws ProjectPackageError when the input would not decode.
 */
export function encodeProjectPackage(input: PackageInput): string {
  const files = input.project.files.map((file) => ({ path: file.path, content: String(file.content ?? "") })).sort(byPath);
  const logicEntry = input.project.logicEntry ?? DEFAULT_LOGIC_ENTRY;
  const uiEntry = input.project.uiEntry === undefined
    ? (files.some((file) => file.path === DEFAULT_UI_ENTRY) ? DEFAULT_UI_ENTRY : null)
    : input.project.uiEntry;
  const body = {
    format: PACKAGE_FORMAT,
    formatVersion: PACKAGE_FORMAT_VERSION,
    package: input.package,
    project: { logicEntry, uiEntry, files: files.map((file) => ({ path: file.path, sha256: sha256(file.content), content: file.content })) },
    trigger: input.trigger,
    requirements: { roles: input.requirements?.roles ?? [], connectors: input.requirements?.connectors ?? [] },
  };
  const document = { ...body, integrity: { algorithm: "sha256" as const, files: hashSources(files), document: documentDigest(body as PackageDocument) } };
  const textForm = `${JSON.stringify(document, null, 2)}\n`;
  const checked = decodeProjectPackage(textForm);
  if (!checked.ok) throw new ProjectPackageError(checked.problems);
  return textForm;
}

/**
 * Validate an untrusted package document. Checks, in order: size, JSON, the strict
 * schema, paths and limits, entries, the API manifest (as data), the trigger, the
 * declarations, credential shapes, then every checksum. Returns every problem found
 * at the first stage that has any.
 */
export function decodeProjectPackage(textForm: unknown): DecodeResult {
  if (typeof textForm !== "string") return { ok: false, problems: [{ message: "A package is a JSON text document" }] };
  if (Buffer.byteLength(textForm, "utf8") > MAX_PACKAGE_BYTES) {
    return { ok: false, problems: [{ message: `A package may be at most ${MAX_PACKAGE_BYTES / 1024 / 1024} MiB` }] };
  }
  let json: unknown;
  let prototypeKey = false;
  try {
    // JSON.parse makes "__proto__" an own key, which the schema would silently drop.
    // Refuse it, so a document is never partly accepted.
    json = JSON.parse(textForm, (key, value: unknown) => {
      if (key === "__proto__") prototypeKey = true;
      return value;
    });
  } catch {
    return { ok: false, problems: [{ message: "The package is not valid JSON" }] };
  }
  if (prototypeKey) return { ok: false, problems: [{ message: "The package contains a \"__proto__\" key" }] };
  if (json && typeof json === "object" && !Array.isArray(json)) {
    const probe = json as Record<string, unknown>;
    if (probe.format !== PACKAGE_FORMAT) return { ok: false, problems: [{ at: "format", message: `Not an Aeolus project package (format must be "${PACKAGE_FORMAT}")` }] };
    if (probe.formatVersion !== PACKAGE_FORMAT_VERSION) {
      return { ok: false, problems: [{ at: "formatVersion", message: `Unsupported package format version ${String(probe.formatVersion)}; this installation reads version ${PACKAGE_FORMAT_VERSION}` }] };
    }
  }
  const parsed = documentSchema.safeParse(json);
  if (!parsed.success) return { ok: false, problems: zodProblems(parsed.error) };
  const document = parsed.data;
  const files = document.project.files.map(({ path, content }) => ({ path, content }));

  const structural = [
    ...projectProblems(files, document.project.logicEntry, document.project.uiEntry),
    ...(files.every((file, i) => i === 0 || byPath(files[i - 1]!, file) < 0) ? [] : [{ at: "project.files", message: "Files must be listed once each, sorted by path" }]),
  ];
  if (structural.length) return { ok: false, problems: structural };

  const api = apiProblems(files);
  const declarations = [...api.problems, ...triggerProblems(document.trigger), ...requirementProblems(document.requirements), ...credentialProblems(document)];
  if (declarations.length) return { ok: false, problems: declarations };

  const integrity = [
    ...document.project.files.filter((file) => sha256(file.content) !== file.sha256).map((file) => ({ at: file.path, message: "Checksum does not match the file's content" })),
    ...(hashSources(files) === document.integrity.files ? [] : [{ at: "integrity.files", message: "The files checksum does not match" }]),
    ...(documentDigest(document) === document.integrity.document ? [] : [{ at: "integrity.document", message: "The document checksum does not match: the package was changed after export" }]),
  ];
  if (integrity.length) return { ok: false, problems: integrity };

  return { ok: true, document, summary: summarise(document, api.routes) };
}

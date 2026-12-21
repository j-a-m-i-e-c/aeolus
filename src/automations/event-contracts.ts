// src/automations/event-contracts.ts — declared application events (F3-E1, ADR-0029).
//
// `contracts/events.json` is an optional file in an Automation Project. It is data, never
// code: parsed with JSON.parse and validated here on every save and again when the active
// deployment is registered. It declares which events the project publishes, each with a
// version and a schema from the shared host-safe subset, and which events it means to
// consume (aliases). It cannot name a producer, a package, a slug or a device: choosing a
// producer is local configuration (E2), never part of source.
//
// Each published event has a contract digest: SHA-256 over its name, version and schema
// with documentation removed, so rewording a description never changes it.
import { createHash } from "node:crypto";
import { z } from "zod";
import { AutomationProjectCompileError, type ProjectCompileError } from "./project-compile-error.js";
import { declaredSchemaSchema, schemaLimitProblem, schemaValidator, withoutDocumentation, type DeclaredSchema } from "./json-schema-subset.js";
import { excessNestingOffset, indexJsonValues, locateJsonPath, positionOfOffset, syntaxErrorPosition, type JsonPath, type JsonPosition, type JsonValueIndex } from "./json-position.js";

export const EVENT_CONTRACTS_PATH = "contracts/events.json";
export const MAX_EVENT_CONTRACTS_BYTES = 32 * 1024;
/**
 * The deepest nesting of objects and arrays the file may have. A valid file needs at most
 * 19: the root, `publishes`, one entry and a schema 8 levels deep (two per `properties`
 * level), with an array of `type`, `enum` or `required` inside the deepest.
 */
export const MAX_EVENT_CONTRACTS_DEPTH = 32;
export const MAX_PUBLISHED_EVENTS = 32;
export const MAX_EVENT_SUBSCRIPTIONS = 32;
/** The largest declared payload, in UTF-8 bytes of its JSON. */
export const MAX_DECLARED_PAYLOAD_BYTES = 16 * 1024;
export const MAX_EVENT_NAME_LENGTH = 64;
export const MAX_EVENT_VERSION = 1_000_000;

/** Lowercase dot-separated segments: a strict subset of legacy event names, with no `/`. */
const EVENT_NAME = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*){0,7}$/;
const ALIAS = /^[a-z][a-zA-Z0-9]{0,31}$/;

const eventName = z.string().max(MAX_EVENT_NAME_LENGTH)
  .regex(EVENT_NAME, "must be lowercase dot-separated segments of letters, digits and hyphens, each starting with a letter (at most 8)");
const version = z.number().int().min(1).max(MAX_EVENT_VERSION);

const publishSchema = z.object({
  name: eventName,
  version,
  description: z.string().max(500).optional(),
  schema: declaredSchemaSchema,
}).strict();

// Strict: a producer automation id, package id, slug or device is an unknown key.
const subscribeSchema = z.object({
  alias: z.string().regex(ALIAS, "must start with a lowercase letter, then letters and digits (at most 32)"),
  event: eventName,
  version,
  description: z.string().max(500).optional(),
}).strict();

const fileSchema = z.object({
  formatVersion: z.literal(1),
  strict: z.boolean().optional(),
  publishes: z.array(publishSchema).max(MAX_PUBLISHED_EVENTS).optional(),
  subscribes: z.array(subscribeSchema).max(MAX_EVENT_SUBSCRIPTIONS).optional(),
}).strict();

export interface DeclaredEvent {
  name: string;
  version: number;
  description?: string;
  schema: DeclaredSchema;
  /** SHA-256 over the name, version and documentation-free schema. */
  digest: string;
  /** Host-side check of a payload, after its JSON round trip. */
  validate(payload: unknown): boolean;
}

export interface DeclaredSubscription {
  alias: string;
  event: string;
  version: number;
  description?: string;
}

export interface EventContracts {
  /** Only declared names may be emitted. Defaults to true when anything is published. */
  strict: boolean;
  publishes: ReadonlyMap<string, DeclaredEvent>;
  subscribes: readonly DeclaredSubscription[];
}

/** JSON with object keys sorted, so equal values always hash equally. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The contract digest of one published event: its security-relevant shape only. */
export function eventContractDigest(event: { name: string; version: number; schema: DeclaredSchema }): string {
  const material = canonical({ name: event.name, version: event.version, schema: withoutDocumentation(event.schema) });
  return createHash("sha256").update(material, "utf8").digest("hex");
}

/** Longest message an error carries, and longest key or index it quotes from a path. */
export const MAX_CONTRACT_ERROR_CHARS = 300;
const MAX_QUOTED_SEGMENT_CHARS = 64;
const shorten = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function fail(message: string, at: JsonPosition = { line: 1, column: 0 }): never {
  throw new AutomationProjectCompileError([{ path: EVENT_CONTRACTS_PATH, line: at.line, column: at.column, message }]);
}

/** Parse and validate `contracts/events.json`. Throws the project compile error shape. */
export function parseEventContracts(source: string): EventContracts {
  if (Buffer.byteLength(source, "utf8") > MAX_EVENT_CONTRACTS_BYTES) fail(`exceeds ${MAX_EVENT_CONTRACTS_BYTES} bytes`);
  let json: unknown;
  try {
    json = JSON.parse(source);
  } catch (error) {
    const message = (error as Error).message;
    fail(`is not valid JSON: ${message}`, syntaxErrorPosition(source, message) ?? undefined);
  }
  // Bound the nesting before anything recursive (the position scanner, Zod and the schema
  // checks) walks the value. JSON.parse itself does not recurse.
  const tooDeep = excessNestingOffset(source, MAX_EVENT_CONTRACTS_DEPTH);
  if (tooDeep !== null) fail(`is nested deeper than ${MAX_EVENT_CONTRACTS_DEPTH} levels of objects and arrays`, positionOfOffset(source, tooDeep));
  // Where each value is, so every error names its line and column (F3-E3). Built only for
  // an error, once; its size is linear in the source (one node per value, each key once).
  let index: JsonValueIndex | null | undefined;
  const at = (path: JsonPath) => locateJsonPath(source, path, index === undefined ? (index = indexJsonValues(source)) : index);
  const parsed = fileSchema.safeParse(json);
  if (!parsed.success) {
    const details: ProjectCompileError[] = parsed.error.issues.slice(0, 20).map((issue) => {
      const path = issue.path.filter((p): p is string | number => typeof p === "string" || typeof p === "number");
      return {
        path: EVENT_CONTRACTS_PATH,
        ...at(path),
        // Shortened: a key may be thousands of characters long, and up to 20 errors quote it.
        message: shorten(`${path.length ? path.map((p) => shorten(String(p), MAX_QUOTED_SEGMENT_CHARS)).join(".") + ": " : ""}${issue.message}`, MAX_CONTRACT_ERROR_CHARS),
      };
    });
    throw new AutomationProjectCompileError(details);
  }

  const publishes = new Map<string, DeclaredEvent>();
  for (const [index, entry] of (parsed.data.publishes ?? []).entries()) {
    const where = `publishes.${index} (${entry.name})`;
    // One version per name: `events.emit(name, …)` names no version.
    if (publishes.has(entry.name)) fail(`${where}: the event is declared more than once`, at(["publishes", index, "name"]));
    const problem = schemaLimitProblem(entry.schema);
    if (problem) fail(`${where}: schema ${problem}`, at(["publishes", index, "schema"]));
    publishes.set(entry.name, {
      name: entry.name,
      version: entry.version,
      ...(entry.description !== undefined ? { description: entry.description } : {}),
      schema: entry.schema,
      digest: eventContractDigest(entry),
      validate: schemaValidator(entry.schema),
    });
  }

  const aliases = new Set<string>();
  const subscribes: DeclaredSubscription[] = [];
  for (const [index, entry] of (parsed.data.subscribes ?? []).entries()) {
    if (aliases.has(entry.alias)) fail(`subscribes.${index} (${entry.alias}): the alias is declared more than once`, at(["subscribes", index, "alias"]));
    aliases.add(entry.alias);
    subscribes.push({ alias: entry.alias, event: entry.event, version: entry.version, ...(entry.description !== undefined ? { description: entry.description } : {}) });
  }

  return { strict: parsed.data.strict ?? publishes.size > 0, publishes, subscribes };
}

/** The project's event contracts, or null when it has no `contracts/events.json`. */
export function eventContractsFromFiles(files: ReadonlyArray<{ path: string; content: string }>): EventContracts | null {
  const file = files.find((candidate) => candidate.path === EVENT_CONTRACTS_PATH);
  return file ? parseEventContracts(file.content) : null;
}

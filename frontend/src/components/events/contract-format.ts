// frontend/src/components/events/contract-format.ts — how the Events view describes a
// declared payload schema: its top-level fields, in words an author can scan.
import type { ContractSchema } from "../../lib/event-contracts-api";

export interface SchemaField {
  name: string;
  type: string;
  required: boolean;
  description: string | null;
}

/** "number", "string (one of a, b)", "array of number", "object", "string or null". */
export function typeLabel(schema: ContractSchema | undefined): string {
  if (!schema) return "any";
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  let label = types.length ? types.join(" or ") : "any";
  if (types.length === 1 && types[0] === "array") label = `array of ${typeLabel(schema.items)}`;
  if (Array.isArray(schema.enum) && schema.enum.length) {
    const shown = schema.enum.slice(0, 4).map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(", ");
    label += ` (one of ${shown}${schema.enum.length > 4 ? ", …" : ""})`;
  }
  return label;
}

/** The fields of an object payload, required first; [] for any other payload. */
export function schemaFields(schema: ContractSchema): SchemaField[] {
  const required = new Set(schema.required ?? []);
  return Object.entries(schema.properties ?? {})
    .map(([name, child]) => ({ name, type: typeLabel(child), required: required.has(name), description: child.description ?? null }))
    .sort((a, b) => Number(b.required) - Number(a.required) || a.name.localeCompare(b.name));
}

/** The first 12 hex digits, enough to tell digests apart at a glance. */
export const shortDigest = (digest: string) => digest.slice(0, 12);

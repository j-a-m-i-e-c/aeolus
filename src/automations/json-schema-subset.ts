// src/automations/json-schema-subset.ts — the JSON Schema subset an Automation Project may
// declare, shared by Project API response schemas (ADR-0027) and event contracts (ADR-0029).
//
// Validation runs on the host for every response or event, so keywords that would run
// author input on the host are excluded: `pattern` (a regular expression is a ReDoS
// surface), `$ref`/`$defs` (reference resolution), `format`, and the composition keywords.
// The size and depth caps bound validation cost whatever the shape. Declaring a schema
// grants nothing; it only constrains data.
import { z } from "zod";

export const MAX_SCHEMA_BYTES = 8 * 1024;
export const MAX_SCHEMA_DEPTH = 8;

export type JsonSchemaType = "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
const jsonType = z.enum(["object", "array", "string", "number", "integer", "boolean", "null"]);
const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export type DeclaredSchema = {
  type: JsonSchemaType | JsonSchemaType[];
  description?: string;
  properties?: Record<string, DeclaredSchema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: DeclaredSchema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  enum?: Array<string | number | boolean | null>;
};

/** The strict shape of a declared schema: any keyword outside the subset is refused. */
export const declaredSchemaSchema: z.ZodType<DeclaredSchema> = z.lazy(() =>
  z.object({
    type: z.union([jsonType, z.array(jsonType).min(1).max(7)]),
    description: z.string().max(500).optional(),
    properties: z.record(z.string().min(1).max(64), declaredSchemaSchema).optional(),
    required: z.array(z.string().min(1).max(64)).max(64).optional(),
    additionalProperties: z.boolean().optional(),
    items: declaredSchemaSchema.optional(),
    minItems: z.number().int().nonnegative().optional(),
    maxItems: z.number().int().nonnegative().optional(),
    minLength: z.number().int().nonnegative().optional(),
    maxLength: z.number().int().nonnegative().optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    enum: z.array(scalar).min(1).max(64).optional(),
  }).strict(),
);

export function schemaDepth(schema: DeclaredSchema): number {
  const children = [...Object.values(schema.properties ?? {}), ...(schema.items ? [schema.items] : [])];
  return 1 + Math.max(0, ...children.map(schemaDepth));
}

/** Why a parsed schema is too large or too deep to accept, or null. */
export function schemaLimitProblem(schema: DeclaredSchema): string | null {
  if (Buffer.byteLength(JSON.stringify(schema), "utf8") > MAX_SCHEMA_BYTES) return `exceeds ${MAX_SCHEMA_BYTES} bytes`;
  if (schemaDepth(schema) > MAX_SCHEMA_DEPTH) return `is nested deeper than ${MAX_SCHEMA_DEPTH}`;
  return null;
}

/** A host-side validator for data against a declared schema. */
export function schemaValidator(schema: DeclaredSchema): (value: unknown) => boolean {
  const compiled = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
  return (value) => compiled.safeParse(value).success;
}

/** The schema without documentation, so only what constrains data remains. */
export function withoutDocumentation(schema: DeclaredSchema): DeclaredSchema {
  const { description: _description, properties, items, ...rest } = schema;
  return {
    ...rest,
    ...(properties ? { properties: Object.fromEntries(Object.entries(properties).map(([key, child]) => [key, withoutDocumentation(child)])) } : {}),
    ...(items ? { items: withoutDocumentation(items) } : {}),
  };
}

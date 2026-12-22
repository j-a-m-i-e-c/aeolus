import type { ContractSchema, InspectedContracts } from "./event-contracts-api";

// Only the server-checked subset reaches here. Numeric ranges, lengths and
// object exactness remain runtime checks. Never splice raw author text into TS.
function schemaType(schema: ContractSchema): string {
  const types = new Set(Array.isArray(schema.type) ? schema.type : [schema.type]);
  const alternatives = Array.from(types, (type) => {
    switch (type) {
      case "object": {
        const properties = schema.properties ?? {};
        const required = new Set(schema.required);
        const fields = Array.from(new Set([...Object.keys(properties), ...required]), (name) =>
          JSON.stringify(name) + (required.has(name) ? ": " : "?: ") +
          (Object.hasOwn(properties, name) ? schemaType(properties[name]) : "unknown"));
        if (schema.additionalProperties !== false) fields.push("[key: string]: unknown");
        return fields.length ? "{ " + fields.join("; ") + " }" : "Record<string, never>";
      }
      case "array": return "Array<" + (schema.items ? schemaType(schema.items) : "unknown") + ">";
      case "integer": return "number";
      case "boolean": case "string": case "number": case "null": return type;
      default: return "unknown";
    }
  });
  const base = [...new Set(alternatives)].join(" | ");
  return schema.enum ? "(" + base + ") & (" + schema.enum.map(v => JSON.stringify(v)).join(" | ") + ")" : base;
}

export const runtimeAliases = `
type AeolusBaseContext = EventContext;
type AeolusEmitResult = ReturnType<typeof events.emit>;
`;

export function eventTypes(contracts: InspectedContracts, eventTrigger: boolean): string {
  const lines: string[] = [];
  const names = contracts.publishes.map(p => JSON.stringify(p.name));
  if (names.length || contracts.strict) {
    const emit = contracts.publishes.map((p, i) =>
      "emit(name: " + names[i] + ", payload: " + schemaType(p.schema) + "): AeolusEmitResult;");
    if (!contracts.strict) {
      emit.push("emit<N extends string>(name: N extends " + names.join(" | ") + " ? never : N, payload?: unknown): AeolusEmitResult;");
    }
    lines.push("declare const events: { " + (emit.join("\n") || "emit(name: never): never;") + " };");
  }
  if (eventTrigger && contracts.subscribes.length) {
    const variants = contracts.subscribes.map(s =>
      "{ alias: " + JSON.stringify(s.alias) + "; name: " + JSON.stringify(s.event) + "; version: " + s.version + " }");
    // An alias does not establish the producer's schema. Keep payload unknown.
    lines.push('type EventContext = Omit<AeolusBaseContext, "event"> & { event?: NonNullable<AeolusBaseContext["event"]> & (' + variants.join(" | ") + ') };',
      "declare const context: EventContext;");
  }
  return lines.length ? "\nexport {};\n" + lines.join("\n") + "\n" : "";
}

// Keep the virtual library outside the source tree, including when a project
// itself contains an events.d.ts. Custom UI entries are excluded by the worker.
export function eventLibFor(file: string): string | undefined {
  const root = /^file:\/\/\/aeolus-project\/([^/]+)\/(?!ui\/).+\.tsx?$/.exec(file);
  return root && !file.endsWith(".d.ts") ? "file:///aeolus-event-types/" + root[1] + "/events.d.ts" : undefined;
}

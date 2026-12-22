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
    const emit = contracts.publishes.map(({ schema }, i) => {
      // The host normalises an omitted payload to null before validation.
      const nullable = (Array.isArray(schema.type) ? schema.type.includes("null") : schema.type === "null")
        && (!schema.enum || schema.enum.includes(null));
      return "emit(name: " + names[i] + ", payload" + (nullable ? "?" : "") + ": " + schemaType(schema) + "): AeolusEmitResult;";
    });
    if (!contracts.strict) {
      emit.push("emit<N extends string>(name: N extends " + names.join(" | ") + " ? never : N, payload?: unknown): AeolusEmitResult;");
    }
    lines.push("declare const events: { " + (emit.join(" ") || "emit(name: never): never;") + " };");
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
  const root = /^file:\/\/\/aeolus-project\/([^/]+)\/(?!(?:ui|api)\/).+\.tsx?$/.exec(file);
  return root && !file.endsWith(".d.ts") ? "file:///aeolus-event-types/" + root[1] + "/events.d.ts" : undefined;
}

// Each generated binding occupies one line. Preserve author-defined module
// bindings without losing unrelated hints or mistaking nested variables for them.
export function projectSnapshot(ts: typeof import("typescript"), file: string, source: string, extra: string) {
  if (!/\b(?:events|context|EventContext)\b/.test(source)) return source + extra;
  const locals = new Set<string>();
  function collect(name: import("typescript").BindingName, value = true, type = false) {
    if (ts.isIdentifier(name)) {
      if (name.text === "EventContext" ? type : value) locals.add(name.text);
    } else for (const element of name.elements) if (ts.isBindingElement(element)) collect(element.name);
  }
  // var escapes blocks and loop headers, but never the enclosing function or module.
  function findHoisted(node: import("typescript").Node) {
    if (ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isModuleDeclaration(node)) return;
    if (ts.isVariableDeclarationList(node) && !(node.flags & ts.NodeFlags.BlockScoped)) {
      for (const decl of node.declarations) collect(decl.name);
    }
    ts.forEachChild(node, findHoisted);
  }
  const hasVar = /\bvar\b/.test(source);
  for (const statement of ts.createSourceFile(file, source, ts.ScriptTarget.Latest).statements) {
    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) collect(decl.name);
    } else if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (clause?.name) collect(clause.name, !clause.isTypeOnly, true);
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) collect(bindings.name, !clause?.isTypeOnly, true);
      else if (bindings) for (const element of bindings.elements) collect(element.name, !clause?.isTypeOnly && !element.isTypeOnly, true);
    } else if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
      collect(statement.name, false, true);
    } else if (ts.isFunctionDeclaration(statement)) {
      if (statement.name) collect(statement.name);
    } else if (ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement) ||
      ts.isModuleDeclaration(statement) || ts.isImportEqualsDeclaration(statement)) {
      if (statement.name && ts.isIdentifier(statement.name)) collect(statement.name, true, true);
    } else if (hasVar) findHoisted(statement);
  }
  return source + extra.split("\n").filter(line => {
    if (line.startsWith("declare const events:")) return !locals.has("events");
    if (line.startsWith("type EventContext =")) return !locals.has("EventContext");
    if (line.startsWith("declare const context:")) return !locals.has("context") && !locals.has("EventContext");
    return true;
  }).join("\n");
}

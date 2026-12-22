import { describe, expect, it } from "vitest";
import ts from "typescript";
import { eventLibFor, eventTypes, projectSnapshot, runtimeAliases } from "./event-types";
import type { InspectedContracts } from "./event-contracts-api";

const declarations: InspectedContracts = {
  strict: true,
  publishes: [{ name: "tank.low", version: 1, description: null, digest: "d",
    schema: { type: "object", additionalProperties: false, required: ["level"], properties: {
      level: { type: "integer" }, flags: { type: "array", items: { type: ["string", "null"], enum: ["ok", null] } },
      '"; declare const injected: string; //': { type: "boolean" },
    } } }],
  subscribes: [{ alias: "tank", event: "tank.low", version: 1, description: null },
    { alias: "door", event: "door.open", version: 2, description: null }],
};

describe("event declarations", () => {
  it("scopes virtual declarations to the project's Logic sources", () => {
    const root = "file:///aeolus-project/a/";
    expect(eventLibFor(root + "logic/nested/send.ts")).toBe("file:///aeolus-event-types/a/events.d.ts");
    expect(eventLibFor(root + "custom.ts")).toBe(eventLibFor(root + "logic/index.ts"));
    for (const path of ["api/handlers.ts", "api/nested/helper.ts", "ui/a.tsx", "logic/x.d.ts", "logic/x.js"]) expect(eventLibFor(root + path)).toBeUndefined();
    expect(eventLibFor("file:///aeolus-project/b/logic/a.ts")).not.toBe("file:///aeolus-event-types/a/events.d.ts");
  });

  it("type checks payloads and narrows context by alias without trusting payloads", () => {
    const program = `
      events.emit("tank.low", { level: 1, flags: ["ok", null] });
      // @ts-expect-error missing required level
      events.emit("tank.low", {});
      // @ts-expect-error enum
      events.emit("tank.low", {level: 2, flags: ["bad"]});
      // @ts-expect-error unknown property
      events.emit("tank.low", {level: 2, extra: 1});
      // @ts-expect-error quoted schema keys cannot inject code
      injected;
      if (context.event?.alias === "door") {
        const v: 2 = context.event.version;
        const n: "door.open" = context.event.name;
        // @ts-expect-error no producer schema in this declaration
        context.event.payload.x;
      }
    `;
    const files: Record<string, string> = {
      "runtime.d.ts": "declare const events: { emit(name: string, payload?: unknown): void }; interface EventContext { event?: { alias:string; payload: unknown } }" + runtimeAliases,
      "strict.ts": program + '\n// @ts-expect-error undeclared\nevents.emit("legacy");' + eventTypes(declarations, true),
      "loose.ts": program + '\nevents.emit("legacy");' + eventTypes({ ...declarations, strict: false }, true),
    };
    const nullable = { ...declarations, publishes: [
      { ...declarations.publishes[0], name: "empty", schema: { type: "null" } },
      { ...declarations.publishes[0], name: "maybe", schema: { type: ["number", "null"] } },
      { ...declarations.publishes[0], name: "one", schema: { type: ["number", "null"], enum: [1] } },
    ] };
    const extra = eventTypes(nullable, true);
    files["nullable.ts"] = projectSnapshot(ts, "nullable.ts", `
      events.emit("empty");
      events.emit("maybe");
      events.emit("maybe", 1);
      // @ts-expect-error enum excludes null
      events.emit("one");
      function shadow() { const events = 0; return events; }
    `, extra);
    files["local.ts"] = projectSnapshot(ts, "local.ts", `
      const events = ["a"];
      events.push("b");
      // @ts-expect-error preserve unrelated alias narrowing
      const impossible: "unknown" = context.event!.alias;
    `, extra);
    files["loop.ts"] = projectSnapshot(ts, "loop.ts", `
      for (var events of [1]) { events.toFixed(); }
    `, extra);
    files["type.ts"] = projectSnapshot(ts, "type.ts", `
      type events = string;
      function nested() { var events = 2; return events; }
      // @ts-expect-error a type alias does not shadow the events value
      events.emit("bad");
    `, extra);
    files["bindings.ts"] = projectSnapshot(ts, "bindings.ts", `
      const { events } = { events: 42 };
      type EventContext = string;
      const context: EventContext = events.toString();
    `, extra);
    const options = { noEmit: true, strict: true, types: [], skipLibCheck: true };
    const host = ts.createCompilerHost(options);
    const read = host.readFile;
    host.readFile = path => files[path] ?? read(path);
    const result = ts.createProgram(Object.keys(files), options, host);
    expect(ts.getPreEmitDiagnostics(result).map(d => [d.file?.fileName, d.messageText])).toEqual([]);
  });

  it("handles absent declarations, strict empty sets and open objects", () => {
    expect(eventTypes({ ...declarations, strict: false, publishes: [] }, false)).toBe("");
    expect(eventTypes({ ...declarations, publishes: [] }, false)).toContain("name: never");
    const schema = { type: "object", required: ["extra"], properties: { items: { type: "array" } } };
    const output = eventTypes({ ...declarations, publishes: [{ ...declarations.publishes[0], schema }] }, false);
    expect(output).toContain('"extra": unknown');
    expect(output).toContain("Array<unknown>");
    expect(output).toContain("[key: string]: unknown");
    expect(output).not.toContain("EventContext");
  });
});

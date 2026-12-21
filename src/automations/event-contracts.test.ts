// src/automations/event-contracts.test.ts — contracts/events.json (F3-E1): what the strict
// parser accepts and refuses, the bounded schema subset, and the contract digest.
import { describe, it, expect } from "vitest";
import { AutomationProjectCompileError } from "./project-compile-error.js";
import {
  EVENT_CONTRACTS_PATH,
  MAX_EVENT_CONTRACTS_BYTES,
  MAX_EVENT_CONTRACTS_DEPTH,
  MAX_CONTRACT_ERROR_CHARS,
  eventContractDigest,
  eventContractsFromFiles,
  parseEventContracts,
} from "./event-contracts.js";

const TANK_LOW = {
  name: "tank.low",
  version: 1,
  description: "Header tank crossed the low threshold",
  schema: {
    type: "object",
    description: "What was observed",
    required: ["levelPercent"],
    additionalProperties: false,
    properties: { levelPercent: { type: "number", minimum: 0, maximum: 100, description: "Percent full" } },
  },
};
const file = (body: Record<string, unknown>) => JSON.stringify({ formatVersion: 1, ...body });
/** The messages a refused file produces, each tagged with the file path. */
function problems(source: string): string[] {
  try {
    parseEventContracts(source);
  } catch (error) {
    expect(error).toBeInstanceOf(AutomationProjectCompileError);
    const details = (error as AutomationProjectCompileError).details;
    expect(details.every((d) => d.path === EVENT_CONTRACTS_PATH)).toBe(true);
    return details.map((d) => d.message);
  }
  throw new Error("expected the file to be refused");
}

describe("parseEventContracts", () => {
  it("accepts published events and subscription aliases, strict by default when anything is published", () => {
    const contracts = parseEventContracts(file({ publishes: [TANK_LOW], subscribes: [{ alias: "sourceTank", event: "pump.started", version: 2 }] }));
    expect(contracts.strict).toBe(true);
    expect([...contracts.publishes.keys()]).toEqual(["tank.low"]);
    expect(contracts.publishes.get("tank.low")).toMatchObject({ name: "tank.low", version: 1, digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(contracts.subscribes).toEqual([{ alias: "sourceTank", event: "pump.started", version: 2 }]);
    // Only subscriptions: nothing published, so not strict unless asked.
    expect(parseEventContracts(file({ subscribes: [{ alias: "a", event: "x", version: 1 }] })).strict).toBe(false);
    expect(parseEventContracts(file({ strict: true })).strict).toBe(true);
    expect(parseEventContracts(file({ strict: false, publishes: [TANK_LOW] })).strict).toBe(false);
  });

  it("validates payloads on the host with the declared schema", () => {
    const declared = parseEventContracts(file({ publishes: [TANK_LOW] })).publishes.get("tank.low")!;
    expect(declared.validate({ levelPercent: 18 })).toBe(true);
    expect(declared.validate({ levelPercent: 180 })).toBe(false);
    expect(declared.validate({ levelPercent: "18" })).toBe(false);
    expect(declared.validate({ levelPercent: 18, extra: true })).toBe(false);
    expect(declared.validate({})).toBe(false);
    expect(declared.validate(null)).toBe(false);
  });

  it("refuses malformed JSON, oversized files and any key outside the format", () => {
    expect(problems("{ nope")[0]).toMatch(/is not valid JSON/);
    expect(problems(JSON.stringify({ formatVersion: 1, padding: "x".repeat(MAX_EVENT_CONTRACTS_BYTES) }))[0]).toMatch(/exceeds 32768 bytes/);
    expect(problems(JSON.stringify({ formatVersion: 2 }))[0]).toMatch(/formatVersion/);
    expect(problems(file({ owner: "me" }))[0]).toMatch(/owner|Unrecognized/i);
  });

  it("never lets a declaration name or pre-select a producer", () => {
    for (const key of ["producer", "producerAutomationId", "automationId", "packageId", "slug", "deviceId"]) {
      const refused = problems(file({ subscribes: [{ alias: "sourceTank", event: "tank.low", version: 1, [key]: "rule-a" }] }));
      expect(refused.join(" "), key).toMatch(/subscribes\.0/);
    }
    expect(problems(file({ publishes: [{ ...TANK_LOW, producer: "rule-a" }] })).join(" ")).toMatch(/publishes\.0/);
  });

  it("allows only lowercase dot-separated names, positive integer versions and well-formed aliases", () => {
    for (const name of ["tank.low", "pump.fault-cleared", "a", "a.b.c.d.e.f.g.h"]) {
      expect(() => parseEventContracts(file({ publishes: [{ ...TANK_LOW, name }] })), name).not.toThrow();
    }
    for (const name of ["Tank.low", "tank/low", "tank..low", ".tank", "tank.", "1tank", "tank low", "a.b.c.d.e.f.g.h.i", "t".repeat(65), "tank.-low"]) {
      expect(problems(file({ publishes: [{ ...TANK_LOW, name }] })).join(" "), name).toMatch(/name/);
    }
    for (const version of [0, -1, 1.5, "1", 1_000_001]) {
      expect(problems(file({ publishes: [{ ...TANK_LOW, version }] })).join(" "), String(version)).toMatch(/version/);
    }
    for (const alias of ["SourceTank", "source-tank", "1tank", "", "a".repeat(33)]) {
      expect(problems(file({ subscribes: [{ alias, event: "tank.low", version: 1 }] })).join(" "), alias).toMatch(/alias/);
    }
  });

  it("refuses duplicate events and aliases, and more than 32 of either", () => {
    expect(problems(file({ publishes: [TANK_LOW, { ...TANK_LOW, version: 2 }] }))[0]).toMatch(/declared more than once/);
    expect(problems(file({ subscribes: [{ alias: "a", event: "x", version: 1 }, { alias: "a", event: "y", version: 1 }] }))[0]).toMatch(/alias is declared more than once/);
    const many = Array.from({ length: 33 }, (_, i) => ({ ...TANK_LOW, name: `event.n${i}` }));
    expect(problems(file({ publishes: many })).join(" ")).toMatch(/publishes/);
    const aliases = Array.from({ length: 33 }, (_, i) => ({ alias: `a${i}`, event: "x", version: 1 }));
    expect(problems(file({ subscribes: aliases })).join(" ")).toMatch(/subscribes/);
  });

  it("uses only the host-safe schema subset, within its size and depth limits", () => {
    for (const unsafe of [
      { type: "string", pattern: "^(a+)+$" },
      { $ref: "#/definitions/x", type: "object" },
      { type: "string", format: "email" },
      { anyOf: [{ type: "string" }], type: "string" },
    ]) {
      expect(problems(file({ publishes: [{ ...TANK_LOW, schema: unsafe }] })).join(" "), JSON.stringify(unsafe)).toMatch(/schema/);
    }
    let deep: Record<string, unknown> = { type: "number" };
    for (let i = 0; i < 9; i++) deep = { type: "object", properties: { x: deep } };
    expect(problems(file({ publishes: [{ ...TANK_LOW, schema: deep }] }))[0]).toMatch(/nested deeper than 8/);
    const wide = { type: "object", properties: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`field${i}`, { type: "number", description: "x".repeat(30) }])) };
    expect(problems(file({ publishes: [{ ...TANK_LOW, schema: wide }] }))[0]).toMatch(/exceeds 8192 bytes/);
  });
});

describe("parseEventContracts error positions (F3-E3)", () => {
  /** The first error's line and column, and its message. */
  function first(source: string): { line: number; column: number; message: string } {
    try {
      parseEventContracts(source);
    } catch (error) {
      const d = (error as AutomationProjectCompileError).details[0]!;
      return { line: d.line, column: d.column, message: d.message };
    }
    throw new Error("expected the file to be refused");
  }
  const pretty = (body: Record<string, unknown>) => JSON.stringify({ formatVersion: 1, ...body }, null, 2);
  it("points a schema error at the offending value", () => {
    const source = pretty({ publishes: [TANK_LOW, { ...TANK_LOW, name: "tank.high", version: 0 }] });
    const at = first(source);
    expect(at.message).toMatch(/^publishes\.1\.version: /);
    const line = source.split("\n")[at.line - 1]!;
    expect(line.slice(at.column)).toMatch(/^0/);
    expect(line).toContain('"version": 0');
  });
  it("points an unknown key at its object and a missing one at the enclosing object", () => {
    const unknown = pretty({ subscribes: [{ alias: "tank", event: "tank.low", version: 1, producer: "x" }] });
    const u = first(unknown);
    expect(unknown.split("\n")[u.line - 1]!.slice(u.column)).toMatch(/^\{/);
    expect(u.line).toBeGreaterThan(1);
    const missing = JSON.stringify({ publishes: [] }, null, 2);
    expect(first(missing)).toMatchObject({ line: 1, column: 0, message: expect.stringMatching(/^formatVersion: /) });
  });
  it("points a duplicate event or alias at the second declaration, and a schema limit at its schema", () => {
    const events = pretty({ publishes: [TANK_LOW, TANK_LOW] });
    const e = first(events);
    expect(e.message).toMatch(/declared more than once/);
    expect(e.line).toBeGreaterThan(events.split("\n").findIndex((l) => l.includes('"name": "tank.low"')) + 1);
    expect(events.split("\n")[e.line - 1]).toContain('"name": "tank.low"');
    const aliases = pretty({ subscribes: [{ alias: "a", event: "x", version: 1 }, { alias: "a", event: "y", version: 1 }] });
    const a = first(aliases);
    expect(aliases.split("\n")[a.line - 1]).toContain('"alias": "a"');
    expect(a.line).toBeGreaterThan(aliases.split("\n").findIndex((l) => l.includes('"alias": "a"')) + 1);
    let deep: Record<string, unknown> = { type: "number" };
    for (let i = 0; i < 9; i++) deep = { type: "object", properties: { n: deep } };
    const nested = pretty({ publishes: [TANK_LOW, { name: "deep.one", version: 1, schema: deep }] });
    const n = first(nested);
    expect(n.message).toMatch(/schema is nested deeper/);
    expect(nested.split("\n")[n.line - 1]).toMatch(/"schema": \{/);
  });
  it("points a JSON syntax error at its character", () => {
    expect(first('{\n  "formatVersion": 1,\n}')).toMatchObject({ line: 3, column: 0, message: expect.stringMatching(/^is not valid JSON/) });
    expect(first('{"formatVersion": ')).toMatchObject({ line: 1, column: 18 });
  });
});

describe("parseEventContracts nesting bound (F3-E3)", () => {
  /** The deepest nesting of objects and arrays in a value. */
  const depthOf = (value: unknown): number =>
    value !== null && typeof value === "object" ? 1 + Math.max(0, ...Object.values(value as object).map(depthOf)) : 0;
  function refusal(source: string) {
    try {
      parseEventContracts(source);
    } catch (error) {
      expect(error).toBeInstanceOf(AutomationProjectCompileError);
      return (error as AutomationProjectCompileError).details;
    }
    throw new Error("expected the file to be refused");
  }
  // Within the 32 KiB file limit: 16,000 levels used to overflow the stack (RangeError).
  const deep = (levels: number) => "[".repeat(levels) + "]".repeat(levels);
  const pretty = (body: Record<string, unknown>) => JSON.stringify({ formatVersion: 1, ...body }, null, 2);
  /** The offset of the nth `{` or `[`, counting nesting from the root. */
  const openingBracket = (source: string, nth: number) => {
    let depth = 0;
    for (let i = 0; i < source.length; i++) {
      if (source[i] === "{" || source[i] === "[") depth++;
      else if (source[i] === "}" || source[i] === "]") depth--;
      if (depth === nth) return i;
    }
    return -1;
  };

  it("refuses deep nesting anywhere with one positioned compile error, before any recursive check", () => {
    const cases = [
      `{"formatVersion":1,"unknownField":${deep(16_000)}}`,
      `{"formatVersion":1,"publishes":[{"name":"a","version":1,"schema":{"type":"object","enum":${deep(16_000)}}}]}`,
      `{"formatVersion":1,"subscribes":[{"alias":"a","event":"b","version":1,"note":${deep(5_000)}}]}`,
    ];
    for (const source of cases) {
      expect(Buffer.byteLength(source)).toBeLessThanOrEqual(MAX_EVENT_CONTRACTS_BYTES);
      const details = refusal(source);
      expect(details).toHaveLength(1);
      expect(details[0]).toMatchObject({ path: "contracts/events.json", line: 1, message: `is nested deeper than ${MAX_EVENT_CONTRACTS_DEPTH} levels of objects and arrays` });
      // The column is the first bracket past the bound (no string here holds a bracket).
      expect(details[0]!.column).toBe(openingBracket(source, MAX_EVENT_CONTRACTS_DEPTH + 1));
    }
  });

  it("refuses a schema nested past the file bound through properties", () => {
    let schema: Record<string, unknown> = { type: "number" };
    for (let i = 0; i < 20; i++) schema = { type: "object", properties: { n: schema } };
    const source = pretty({ publishes: [{ name: "deep.one", version: 1, schema }] });
    const [detail] = refusal(source);
    expect(detail!.message).toMatch(/nested deeper than 32 levels/);
    expect(source.split("\n")[detail!.line - 1]!.slice(detail!.column)).toMatch(/^\{/);
  });

  it("still accepts the deepest valid schema, and keeps the schema depth message just past it", () => {
    // A schema 8 levels deep through properties, with every array keyword in the deepest.
    let schema: Record<string, unknown> = { type: ["string", "null"], enum: ["a", null], required: [], properties: {} };
    for (let i = 1; i < 8; i++) schema = { type: "object", required: ["n"], properties: { n: schema } };
    const file = { formatVersion: 1, publishes: [{ name: "deep.ok", version: 1, schema }] };
    expect(depthOf(file)).toBe(19);
    expect(parseEventContracts(JSON.stringify(file, null, 2)).publishes.get("deep.ok")?.digest).toMatch(/^[0-9a-f]{64}$/);
    const nine = { formatVersion: 1, publishes: [{ name: "deep.no", version: 1, schema: { type: "object", properties: { n: schema } } }] };
    expect(refusal(JSON.stringify(nine))[0]!.message).toMatch(/schema is nested deeper than 8$/);
  });

  it("positions errors normally in a shallow, wide file with a long key", () => {
    // A 16,000-character property name over a 7,000-item enum: within 32 KiB, and the shape
    // that made a path-keyed index store the long key once per item.
    const longKey = "k".repeat(16_000);
    const source = `{"formatVersion":1,"publishes":[{"name":"wide.one","version":1,"schema":{"type":"object","properties":{"${longKey}":{"type":"number","enum":[${Array(7_000).fill(0).join(",")}]}}}}]}`;
    expect(Buffer.byteLength(source)).toBeLessThanOrEqual(MAX_EVENT_CONTRACTS_BYTES);
    // Zod reports the over-long property name, at the value it names.
    expect(refusal(source)).toEqual([{
      path: "contracts/events.json",
      line: 1,
      column: source.indexOf(`"${longKey}":`) + longKey.length + 3,
      message: `publishes.0.schema.properties.${"k".repeat(63)}…: Invalid key in record`,
    }]);
    // The same long key as an unknown top-level field: one ordinary error at the root.
    const unknown = `{"formatVersion":1,"${longKey}":[${Array(7_000).fill(0).join(",")}]}`;
    const [rootError] = refusal(unknown);
    expect(rootError).toMatchObject({ line: 1, column: 0, message: expect.stringMatching(/^Unrecognized key: "k+…$/) });
    expect(rootError!.message).toHaveLength(MAX_CONTRACT_ERROR_CHARS);
  });

  it("ignores brackets inside strings", () => {
    const source = pretty({ publishes: [{ ...TANK_LOW, description: "[".repeat(200) + "{".repeat(200) }] });
    expect(parseEventContracts(source).publishes.has("tank.low")).toBe(true);
  });
});

describe("eventContractDigest", () => {
  it("covers the name, version and schema, and ignores documentation", () => {
    const base = eventContractDigest(TANK_LOW as never);
    const reworded = {
      ...TANK_LOW, description: "Reworded",
      schema: { ...TANK_LOW.schema, description: "Reworded", properties: { levelPercent: { ...TANK_LOW.schema.properties.levelPercent, description: "Reworded" } } },
    };
    expect(eventContractDigest(reworded as never)).toBe(base);
    // Key order does not matter.
    const reordered = { schema: { properties: TANK_LOW.schema.properties, additionalProperties: false, required: ["levelPercent"], type: "object" }, version: 1, name: "tank.low" };
    expect(eventContractDigest(reordered as never)).toBe(base);
    // Anything that constrains data does.
    expect(eventContractDigest({ ...TANK_LOW, version: 2 } as never)).not.toBe(base);
    expect(eventContractDigest({ ...TANK_LOW, name: "tank.empty" } as never)).not.toBe(base);
    expect(eventContractDigest({ ...TANK_LOW, schema: { ...TANK_LOW.schema, additionalProperties: true } } as never)).not.toBe(base);
    expect(eventContractDigest({ ...TANK_LOW, schema: { ...TANK_LOW.schema, properties: { levelPercent: { type: "number", minimum: 0, maximum: 99 } } } } as never)).not.toBe(base);
    // The parser computes the same digest.
    expect(parseEventContracts(file({ publishes: [TANK_LOW] })).publishes.get("tank.low")!.digest).toBe(base);
  });
});

describe("eventContractsFromFiles", () => {
  it("reads contracts/events.json from a project, or returns null without one", () => {
    expect(eventContractsFromFiles([{ path: "logic/index.ts", content: "" }])).toBeNull();
    expect(eventContractsFromFiles([{ path: EVENT_CONTRACTS_PATH, content: file({ publishes: [TANK_LOW] }) }])?.publishes.size).toBe(1);
    expect(() => eventContractsFromFiles([{ path: EVENT_CONTRACTS_PATH, content: "[]" }])).toThrow(AutomationProjectCompileError);
  });
});

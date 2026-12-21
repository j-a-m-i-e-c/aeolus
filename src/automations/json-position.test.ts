// src/automations/json-position.test.ts — where a value sits in a JSON document (F3-E3).
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { MAX_SCAN_DEPTH, excessNestingOffset, jsonValueOffsets, locateJsonPath, positionOfOffset, syntaxErrorPosition } from "./json-position.js";

/** Every path in a JSON value, with the value there. */
function paths(value: unknown, prefix: Array<string | number> = []): Array<[Array<string | number>, unknown]> {
  const out: Array<[Array<string | number>, unknown]> = [[prefix, value]];
  if (Array.isArray(value)) value.forEach((v, i) => out.push(...paths(v, [...prefix, i])));
  else if (value !== null && typeof value === "object") for (const [k, v] of Object.entries(value)) out.push(...paths(v, [...prefix, k]));
  return out;
}

describe("jsonValueOffsets", () => {
  it("records the start of every value by its path", () => {
    const source = `{\n  "a": [1, {"b": "x\\"y"}],\n  "c": null\n}`;
    const offsets = jsonValueOffsets(source)!;
    expect(source.slice(offsets.get(JSON.stringify(["a"]))!)).toMatch(/^\[1,/);
    expect(source.slice(offsets.get(JSON.stringify(["a", 1, "b"]))!)).toMatch(/^"x\\"y"/);
    expect(source.slice(offsets.get(JSON.stringify(["c"]))!)).toMatch(/^null/);
    expect(offsets.get(JSON.stringify([]))).toBe(0);
  });
  it("returns null for text that is not one JSON value", () => {
    for (const bad of ["", "{", "[1,]", "{\"a\" 1}", "{\"a\":1}x", "\"open"]) expect(jsonValueOffsets(bad)).toBeNull();
  });
  it("property: in compact JSON, every path's offset starts that value's own serialisation", () => {
    fc.assert(fc.property(fc.jsonValue({ maxDepth: 4 }), (value) => {
      const source = JSON.stringify(value);
      const offsets = jsonValueOffsets(source);
      expect(offsets).not.toBeNull();
      for (const [path, sub] of paths(JSON.parse(source))) {
        const text = JSON.stringify(sub);
        const offset = offsets!.get(JSON.stringify(path));
        expect(offset, JSON.stringify(path)).toBeDefined();
        expect(source.slice(offset!, offset! + text.length)).toBe(text);
      }
    }), { numRuns: 300 });
  });
  it("property: indentation moves values to their lines without losing any path", () => {
    fc.assert(fc.property(fc.jsonValue({ maxDepth: 4 }), (value) => {
      const pretty = JSON.stringify(value, null, 2);
      const compact = JSON.stringify(value);
      const a = jsonValueOffsets(pretty)!;
      const b = jsonValueOffsets(compact)!;
      expect([...a.keys()].sort()).toEqual([...b.keys()].sort());
      for (const [k, offset] of a) expect(pretty[offset]).toBe(compact[b.get(k)!]);
    }), { numRuns: 200 });
  });
});

describe("positions", () => {
  it("lines are 1-based and columns 0-based", () => {
    expect(positionOfOffset("ab\ncd", 0)).toEqual({ line: 1, column: 0 });
    expect(positionOfOffset("ab\ncd", 4)).toEqual({ line: 2, column: 1 });
    expect(positionOfOffset("ab\ncd", 99)).toEqual({ line: 2, column: 2 });
  });
  it("a missing key is reported where its nearest existing parent starts", () => {
    const source = `{\n  "publishes": [\n    { "name": "x" }\n  ]\n}`;
    expect(locateJsonPath(source, ["publishes", 0, "name"])).toEqual({ line: 3, column: 14 });
    expect(locateJsonPath(source, ["publishes", 0, "version"])).toEqual({ line: 3, column: 4 });
    expect(locateJsonPath(source, ["missing", 3])).toEqual({ line: 1, column: 0 });
    expect(locateJsonPath("not json", ["a"])).toEqual({ line: 1, column: 0 });
  });
  it("reads a syntax error's offset from V8's message, or the end for a truncated document", () => {
    for (const source of ["{\n  \"a\": 1,\n}", "[1, 2", "{\"a\" 1}"]) {
      let message = "";
      try { JSON.parse(source); } catch (error) { message = (error as Error).message; }
      const at = syntaxErrorPosition(source, message);
      expect(at, message).not.toBeNull();
    }
    expect(syntaxErrorPosition("{\n  \"a\": 1,\n}", "Expected double-quoted property name in JSON at position 12")).toEqual({ line: 3, column: 0 });
    expect(syntaxErrorPosition("{\"a\":", "Unexpected end of JSON input")).toEqual({ line: 1, column: 5 });
    expect(syntaxErrorPosition("x", "Unexpected token 'x', \"x\" is not valid JSON")).toBeNull();
  });
});

describe("nesting bounds", () => {
  it("finds the first bracket past a depth, without recursion and outside strings", () => {
    expect(excessNestingOffset("[[[]]]", 3)).toBeNull();
    expect(excessNestingOffset("[[[]]]", 2)).toBe(2);
    expect(excessNestingOffset('{"a":{"b":[1]}}', 2)).toBe(10);
    expect(excessNestingOffset('["[[[[", "\\"[[["]', 1)).toBeNull();
    // Linear: 100,000 levels are counted, not walked recursively.
    expect(excessNestingOffset("[".repeat(100_000), 64)).toBe(64);
  });

  it("property: agrees with the depth of any JSON value", () => {
    const depthOf = (value: unknown): number =>
      value !== null && typeof value === "object" ? 1 + Math.max(0, ...Object.values(value as object).map(depthOf)) : 0;
    fc.assert(fc.property(fc.jsonValue({ maxDepth: 6 }), fc.integer({ min: 0, max: 8 }), (value, limit) => {
      const source = JSON.stringify(value);
      expect(excessNestingOffset(source, limit) === null).toBe(depthOf(value) <= limit);
    }));
  });

  it("the position scanner gives up past its depth instead of overflowing", () => {
    const within = "[".repeat(MAX_SCAN_DEPTH) + "]".repeat(MAX_SCAN_DEPTH);
    expect(jsonValueOffsets(within)?.size).toBe(MAX_SCAN_DEPTH);
    const beyond = "[".repeat(20_000) + "]".repeat(20_000);
    expect(jsonValueOffsets(beyond)).toBeNull();
    expect(locateJsonPath(beyond, [0, 0])).toEqual({ line: 1, column: 0 });
  });
});

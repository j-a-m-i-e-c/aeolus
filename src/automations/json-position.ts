// src/automations/json-position.ts — where a value sits in a JSON document, so a
// validation error on `contracts/events.json` can name its line and column (F3-E3).
//
// A small scanner over the source text, run only after JSON.parse has accepted it. It
// records the offset of every value, keyed by its path (object keys and array indices),
// exactly as a validator reports paths. Lines are 1-based and columns 0-based, as in the
// project compile errors the editor shows.

export type JsonPath = ReadonlyArray<string | number>;
export interface JsonPosition {
  line: number;
  column: number;
}

const key = (path: JsonPath) => JSON.stringify(path);

/** The scanner recurses once per level, so it gives up beyond this depth. */
export const MAX_SCAN_DEPTH = 64;

/**
 * The offset of the first `{` or `[` that opens a container nested deeper than `maxDepth`,
 * or null when none does. One pass over the text without recursion, skipping strings. It
 * does not check that the text is JSON, so callers bound depth before any recursive work.
 */
export function excessNestingOffset(source: string, maxDepth: number): number | null {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < source.length; i += 1) {
    const c = source[i];
    if (inString) {
      if (c === "\\") i += 1;
      else if (c === "\"") inString = false;
    } else if (c === "\"") {
      inString = true;
    } else if (c === "{" || c === "[") {
      depth += 1;
      if (depth > maxDepth) return i;
    } else if (c === "}" || c === "]") {
      depth = Math.max(0, depth - 1);
    }
  }
  return null;
}

/**
 * Offsets of every value in a valid JSON document, keyed by its path; null when the scan
 * fails or the document is nested deeper than MAX_SCAN_DEPTH.
 */
export function jsonValueOffsets(source: string): Map<string, number> | null {
  const offsets = new Map<string, number>();
  let i = 0;
  const ws = () => {
    while (i < source.length && (source[i] === " " || source[i] === "\t" || source[i] === "\n" || source[i] === "\r")) i += 1;
  };
  const string = (): string | null => {
    if (source[i] !== "\"") return null;
    const start = i;
    i += 1;
    while (i < source.length && source[i] !== "\"") i += source[i] === "\\" ? 2 : 1;
    if (i >= source.length) return null;
    i += 1;
    try {
      return JSON.parse(source.slice(start, i)) as string;
    } catch {
      return null;
    }
  };
  const value = (path: Array<string | number>): boolean => {
    if (path.length > MAX_SCAN_DEPTH) return false;
    ws();
    offsets.set(key(path), i);
    const c = source[i];
    if (c === "{") {
      i += 1;
      ws();
      if (source[i] === "}") { i += 1; return true; }
      for (;;) {
        ws();
        const name = string();
        if (name === null) return false;
        ws();
        if (source[i] !== ":") return false;
        i += 1;
        if (!value([...path, name])) return false;
        ws();
        if (source[i] === ",") { i += 1; continue; }
        if (source[i] === "}") { i += 1; return true; }
        return false;
      }
    }
    if (c === "[") {
      i += 1;
      ws();
      if (source[i] === "]") { i += 1; return true; }
      for (let index = 0; ; index += 1) {
        if (!value([...path, index])) return false;
        ws();
        if (source[i] === ",") { i += 1; continue; }
        if (source[i] === "]") { i += 1; return true; }
        return false;
      }
    }
    if (c === "\"") return string() !== null;
    // A number, true, false or null: up to the next delimiter.
    const start = i;
    while (i < source.length && !",]} \t\n\r".includes(source[i]!)) i += 1;
    return i > start;
  };
  if (!value([])) return null;
  ws();
  return i === source.length ? offsets : null;
}

/** 1-based line and 0-based column of a character offset. */
export function positionOfOffset(source: string, offset: number): JsonPosition {
  const clamped = Math.max(0, Math.min(offset, source.length));
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < clamped; i += 1) {
    if (source[i] === "\n") {
      line += 1;
      lineStart = i + 1;
    }
  }
  return { line, column: clamped - lineStart };
}

/**
 * The position of the value at `path`, or of the nearest enclosing value that exists (a
 * missing key is reported where its object starts). Line 1, column 0 when nothing matches.
 */
export function locateJsonPath(source: string, path: JsonPath, offsets: Map<string, number> | null = jsonValueOffsets(source)): JsonPosition {
  if (offsets) {
    for (let length = path.length; length >= 0; length -= 1) {
      const offset = offsets.get(key(path.slice(0, length)));
      if (offset !== undefined) return positionOfOffset(source, offset);
    }
  }
  return { line: 1, column: 0 };
}

/**
 * The position of a JSON.parse syntax error, from the character offset V8 puts in its
 * message ("... in JSON at position 42 ..."); null when the message has none.
 */
export function syntaxErrorPosition(source: string, message: string): JsonPosition | null {
  const match = /at position (\d+)/.exec(message);
  if (match) return positionOfOffset(source, Number(match[1]));
  if (/Unexpected end of JSON input/.test(message)) return positionOfOffset(source, source.length);
  return null;
}

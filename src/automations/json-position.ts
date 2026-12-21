// src/automations/json-position.ts — where a value sits in a JSON document, so a
// validation error on `contracts/events.json` can name its line and column (F3-E3).
//
// A small scanner over the source text, run only after JSON.parse has accepted it. It
// records the offset of every value in a tree keyed by object keys and array indices,
// the segments a validator reports paths in. Lines are 1-based and columns 0-based, as in the
// project compile errors the editor shows.

export type JsonPath = ReadonlyArray<string | number>;
export interface JsonPosition {
  line: number;
  column: number;
}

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

/** One value in the index: where it starts, and its members by key or array index. */
export interface JsonIndexNode {
  offset: number;
  children: Map<string | number, JsonIndexNode> | null;
}

/**
 * Where every value of a JSON document starts, as a tree that follows the document: each
 * object key is stored once, at its own node, so the index grows with the document and
 * never with the length of the paths to its values.
 */
export interface JsonValueIndex {
  root: JsonIndexNode;
  /** Values indexed. Each starts at its own offset, so never more than the source length. */
  values: number;
  /** Characters of object keys stored. Each key is in the source once, so never more than its length. */
  keyChars: number;
}

/** The index of a valid JSON document; null when the scan fails or it is nested deeper than MAX_SCAN_DEPTH. */
export function indexJsonValues(source: string): JsonValueIndex | null {
  let i = 0;
  let values = 0;
  let keyChars = 0;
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
  const value = (depth: number): JsonIndexNode | null => {
    if (depth > MAX_SCAN_DEPTH) return null;
    ws();
    const node: JsonIndexNode = { offset: i, children: null };
    values += 1;
    const c = source[i];
    if (c === "{") {
      const members = new Map<string | number, JsonIndexNode>();
      node.children = members;
      i += 1;
      ws();
      if (source[i] === "}") { i += 1; return node; }
      for (;;) {
        ws();
        const name = string();
        if (name === null) return null;
        keyChars += name.length;
        ws();
        if (source[i] !== ":") return null;
        i += 1;
        const member = value(depth + 1);
        if (!member) return null;
        // A repeated key replaces the earlier one, as JSON.parse does.
        members.set(name, member);
        ws();
        if (source[i] === ",") { i += 1; continue; }
        if (source[i] === "}") { i += 1; return node; }
        return null;
      }
    }
    if (c === "[") {
      const items = new Map<string | number, JsonIndexNode>();
      node.children = items;
      i += 1;
      ws();
      if (source[i] === "]") { i += 1; return node; }
      for (let index = 0; ; index += 1) {
        const item = value(depth + 1);
        if (!item) return null;
        items.set(index, item);
        ws();
        if (source[i] === ",") { i += 1; continue; }
        if (source[i] === "]") { i += 1; return node; }
        return null;
      }
    }
    if (c === "\"") return string() !== null ? node : null;
    // A number, true, false or null: up to the next delimiter.
    const start = i;
    while (i < source.length && !",]} \t\n\r".includes(source[i]!)) i += 1;
    return i > start ? node : null;
  };
  const root = value(0);
  if (!root) return null;
  ws();
  return i === source.length ? { root, values, keyChars } : null;
}

/** The deepest node on `path` that exists, and how many segments of it were found. */
function deepestOnPath(index: JsonValueIndex, path: JsonPath): { node: JsonIndexNode; found: number } {
  let node = index.root;
  let found = 0;
  for (const segment of path) {
    const next = node.children?.get(segment);
    if (!next) break;
    node = next;
    found += 1;
  }
  return { node, found };
}

/** Where the value at `path` starts, or undefined when it does not exist. */
export function offsetOfPath(index: JsonValueIndex, path: JsonPath): number | undefined {
  const { node, found } = deepestOnPath(index, path);
  return found === path.length ? node.offset : undefined;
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
 * missing key is reported where its object starts). Line 1, column 0 without an index.
 */
export function locateJsonPath(source: string, path: JsonPath, index: JsonValueIndex | null = indexJsonValues(source)): JsonPosition {
  return index ? positionOfOffset(source, deepestOnPath(index, path).node.offset) : { line: 1, column: 0 };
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

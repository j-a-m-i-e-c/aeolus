// frontend/src/lib/line-diff.test.ts — the source diff shown before a restore.
import { describe, it, expect } from "vitest";
import { fc } from "@fast-check/vitest";
import { diffLines, MAX_DIFF_CELLS, type DiffLine } from "./line-diff";

const render = (lines: DiffLine[]) => lines.map((l) => `${l.kind === "same" ? " " : l.kind === "added" ? "+" : "-"}${l.text}`);

describe("diffLines", () => {
  it("marks changed, added and removed lines with their line numbers", () => {
    const result = diffLines("a\nb\nc\nd\n", "a\nB\nc\nd\ne\n");
    if (result.tooLarge) throw new Error("unexpected");
    expect(render(result.lines)).toEqual([" a", "-b", "+B", " c", " d", "+e"]);
    expect(result.lines[1]).toEqual({ kind: "removed", text: "b", before: 2 });
    expect(result.lines[2]).toEqual({ kind: "added", text: "B", after: 2 });
    expect(result.lines.at(-1)).toEqual({ kind: "added", text: "e", after: 5 });
    expect([result.added, result.removed]).toEqual([2, 1]);
  });

  it("handles empty sides, identical text and Windows line endings", () => {
    expect(diffLines("", "x")).toMatchObject({ lines: [{ kind: "added", text: "x", after: 1 }] });
    expect(diffLines("x\n", "")).toMatchObject({ lines: [{ kind: "removed", text: "x", before: 1 }] });
    expect(diffLines("a\r\nb", "a\nb\n")).toMatchObject({ added: 0, removed: 0 });
  });

  it("refuses a diff too large to compute in the browser, after trimming the common ends", () => {
    const side = Math.ceil(Math.sqrt(MAX_DIFF_CELLS)) + 1;
    const a = Array.from({ length: side }, (_, i) => `a${i}`).join("\n");
    const b = Array.from({ length: side }, (_, i) => `b${i}`).join("\n");
    expect(diffLines(a, b)).toEqual({ tooLarge: true });
    // A large file with a small change is fine: the shared head and tail are trimmed.
    const big = Array.from({ length: 5000 }, (_, i) => `line ${i}`);
    const edited = [...big];
    edited[2500] = "changed";
    expect(diffLines(big.join("\n"), edited.join("\n"))).toMatchObject({ tooLarge: false, added: 1, removed: 1 });
  });

  it("always rebuilds both versions from its output", () => {
    const text = fc.array(fc.constantFrom("a", "b", "c", "d", ""), { maxLength: 30 }).map((lines) => lines.join("\n"));
    fc.assert(fc.property(text, text, (before, after) => {
      const result = diffLines(before, after);
      if (result.tooLarge) return;
      const kept = (side: "before" | "after") => result.lines.filter((l) => l.kind === "same" || (side === "before" ? l.kind === "removed" : l.kind === "added")).map((l) => l.text);
      const lines = (s: string) => (s === "" ? [] : s.replace(/\n$/, "").split("\n"));
      expect(kept("before")).toEqual(lines(before));
      expect(kept("after")).toEqual(lines(after));
    }), { numRuns: 200 });
  });
});

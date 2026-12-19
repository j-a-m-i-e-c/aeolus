// frontend/src/lib/line-diff.ts — a line diff for comparing two versions of a source file.
//
// A longest-common-subsequence diff over lines. Its table grows with the product of the
// two line counts, so above MAX_DIFF_CELLS it reports `tooLarge` instead of freezing the
// tab; the caller then shows both versions in full.

export type DiffLine =
  | { kind: "same"; text: string; before: number; after: number }
  | { kind: "removed"; text: string; before: number }
  | { kind: "added"; text: string; after: number };

export type LineDiff = { tooLarge: false; lines: DiffLine[]; added: number; removed: number } | { tooLarge: true };

/** About 4 MB of table: ample for a source file, far short of hanging a browser. */
export const MAX_DIFF_CELLS = 2_000_000;

const split = (text: string): string[] => (text === "" ? [] : text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n"));

/** Lines of `before` and `after` (1-based numbers), in order, marked same, removed or added. */
export function diffLines(before: string, after: string): LineDiff {
  const a = split(before);
  const b = split(after);
  // Common head and tail cost nothing to match and shrink the table.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  if ((midA.length + 1) * (midB.length + 1) > MAX_DIFF_CELLS) return { tooLarge: true };

  // lcs[i][j]: the longest common subsequence of midA[i..] and midB[j..].
  const width = midB.length + 1;
  const lcs = new Uint32Array((midA.length + 1) * width);
  for (let i = midA.length - 1; i >= 0; i -= 1) {
    for (let j = midB.length - 1; j >= 0; j -= 1) {
      lcs[i * width + j] = midA[i] === midB[j] ? lcs[(i + 1) * width + j + 1]! + 1 : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
    }
  }

  const lines: DiffLine[] = [];
  for (let k = 0; k < head; k += 1) lines.push({ kind: "same", text: a[k]!, before: k + 1, after: k + 1 });
  let i = 0;
  let j = 0;
  while (i < midA.length || j < midB.length) {
    if (i < midA.length && j < midB.length && midA[i] === midB[j]) {
      lines.push({ kind: "same", text: midA[i]!, before: head + i + 1, after: head + j + 1 });
      i += 1;
      j += 1;
    } else if (i < midA.length && (j >= midB.length || lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!)) {
      // On a tie the removal comes first, as in a unified diff.
      lines.push({ kind: "removed", text: midA[i]!, before: head + i + 1 });
      i += 1;
    } else {
      lines.push({ kind: "added", text: midB[j]!, after: head + j + 1 });
      j += 1;
    }
  }
  for (let k = 0; k < tail; k += 1) {
    const before = a.length - tail + k;
    const after = b.length - tail + k;
    lines.push({ kind: "same", text: a[before]!, before: before + 1, after: after + 1 });
  }
  return {
    tooLarge: false,
    lines,
    added: lines.filter((line) => line.kind === "added").length,
    removed: lines.filter((line) => line.kind === "removed").length,
  };
}

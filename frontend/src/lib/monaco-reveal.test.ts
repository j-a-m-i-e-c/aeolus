import { describe, expect, it, vi } from "vitest";
import { revealReportedPosition } from "./monaco-reveal";

const URI = "file:///aeolus-project/p/contracts/events.json";

function fakeEditor(uri: string | null, lines: string[] = ["{", '  "formatVersion": 1', "}"]) {
  const model = uri === null ? null : {
    uri: { toString: () => uri },
    getLineCount: () => lines.length,
    getLineMaxColumn: (line: number) => lines[line - 1].length + 1,
  };
  return {
    getModel: vi.fn(() => model),
    layout: vi.fn(),
    setPosition: vi.fn(),
    revealPositionInCenter: vi.fn(),
    focus: vi.fn(),
  };
}

describe("revealReportedPosition", () => {
  it("places the cursor at a 0-based column, converted to Monaco's 1-based column", () => {
    const ed = fakeEditor(URI);
    // Cast: the fake implements only what the helper uses.
    expect(revealReportedPosition(ed as never, URI, 2, 2)).toBe(true);
    expect(ed.setPosition).toHaveBeenCalledWith({ lineNumber: 2, column: 3 });
    expect(ed.revealPositionInCenter).toHaveBeenCalledWith({ lineNumber: 2, column: 3 });
    expect(ed.layout).toHaveBeenCalled();
    expect(ed.focus).toHaveBeenCalled();
  });

  it("clamps a position outside the text", () => {
    const ed = fakeEditor(URI);
    revealReportedPosition(ed as never, URI, 99, 99);
    expect(ed.setPosition).toHaveBeenLastCalledWith({ lineNumber: 3, column: 2 });
    revealReportedPosition(ed as never, URI, 0, -5);
    expect(ed.setPosition).toHaveBeenLastCalledWith({ lineNumber: 1, column: 1 });
    revealReportedPosition(ed as never, URI, Number.NaN, Number.NaN);
    expect(ed.setPosition).toHaveBeenLastCalledWith({ lineNumber: 1, column: 1 });
  });

  it("leaves another file, or no file, alone", () => {
    for (const ed of [fakeEditor("file:///aeolus-project/p/logic/index.ts"), fakeEditor(null)]) {
      expect(revealReportedPosition(ed as never, URI, 1, 0)).toBe(false);
      expect(ed.setPosition).not.toHaveBeenCalled();
      expect(ed.focus).not.toHaveBeenCalled();
    }
  });
});

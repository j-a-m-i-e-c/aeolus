// frontend/src/lib/monaco-reveal.ts — put the cursor at a reported position in one file.
import type { editor } from "monaco-editor";

type RevealTarget = Pick<editor.IStandaloneCodeEditor, "getModel" | "layout" | "setPosition" | "revealPositionInCenter" | "focus">;

/**
 * Moves the cursor to `line` (1-based) and `column` (0-based, as the server reports it)
 * in the editor's current model, clamped to the text, and scrolls it into view.
 * Does nothing unless the editor is showing the model at `modelUri`, so a late call
 * can never move the cursor in a different file. Returns whether it moved.
 */
export function revealReportedPosition(ed: RevealTarget, modelUri: string, line: number, column: number): boolean {
  const model = ed.getModel();
  if (!model || model.uri.toString() !== modelUri) return false;
  const lineNumber = Math.min(Math.max(1, Math.trunc(line) || 1), model.getLineCount());
  const target = Math.min(Math.max(1, (Math.trunc(column) || 0) + 1), model.getLineMaxColumn(lineNumber));
  ed.layout();
  ed.setPosition({ lineNumber, column: target });
  ed.revealPositionInCenter({ lineNumber, column: target });
  ed.focus();
  return true;
}

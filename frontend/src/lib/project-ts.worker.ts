// Use Monaco's bundled TS worker. Its public addExtraLib registry is shared by
// all panes, so declarations must stay module-local. Extend only the worker's
// snapshot, after the source, preserving offsets and the actual saved files.
import { initialize, ts, TypeScriptWorker } from "monaco-editor/languages/features/typescript/ts.worker.js";
import { eventLibFor, projectSnapshot } from "./event-types";

class ProjectWorker extends TypeScriptWorker {
  constructor(ctx: unknown, options: unknown) { super(ctx, options); }
  private declarations(file: string) {
    const lib = eventLibFor(file);
    const extra = lib ? super.getExtraLibs()[lib] : undefined;
    return extra?.content.startsWith("// " + file + "\n") ? undefined : extra;
  }

  getScriptVersion(file: string) {
    const version = super.getScriptVersion(file);
    const extra = this.declarations(file);
    return extra ? version + ":" + extra.version : version;
  }

  getScriptSnapshot(file: string) {
    const original = super.getScriptSnapshot(file);
    const extra = this.declarations(file);
    if (!original || !extra) return original;
    const source = projectSnapshot(ts.typescript, file, original.getText(0, original.getLength()), extra.content);
    return {
      getText: (start: number, end: number) => source.substring(start, end),
      getLength: () => source.length,
      getChangeRange: () => undefined,
    };
  }
}

self.onmessage = () => initialize((ctx: unknown, options: unknown) => new ProjectWorker(ctx, options));

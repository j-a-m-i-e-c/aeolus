// The bundled JS worker exposes these host methods without a .d.ts entry.
declare module "monaco-editor/languages/features/typescript/ts.worker.js" {
  import type { IScriptSnapshot } from "typescript";
  export const ts: { typescript: typeof import("typescript") };
  export function initialize(factory: (ctx: unknown, options: unknown) => TypeScriptWorker): void;
  export class TypeScriptWorker {
    constructor(ctx: unknown, options: unknown);
    getExtraLibs(): Record<string, { content: string; version: number }>;
    getScriptVersion(file: string): string;
    getScriptSnapshot(file: string): IScriptSnapshot | undefined;
  }
}

// frontend/src/lib/monaco-setup.ts — Load Monaco from the bundled package, not a CDN.
//
// @monaco-editor/react defaults to injecting a <script> that fetches the editor
// engine from cdn.jsdelivr.net. That breaks offline / air-gapped deployments and
// is blocked by our Content-Security-Policy. Pointing the loader at the locally
// installed monaco-editor package (and wiring its web workers through Vite) keeps
// the whole editor self-hosted — no network access required at runtime.

import { loader } from "@monaco-editor/react";
// Keep the standalone editor commands, but register only language modes the
// project editor selects. The package entry point registers every language.
import "monaco-editor/features/register.all";
import * as monaco from "monaco-editor/editor";
import "monaco-editor/languages/definitions/typescript/register";
import "monaco-editor/languages/definitions/javascript/register";
import * as typescript from "monaco-editor/languages/features/typescript/register";
import "monaco-editor/languages/features/json/register";
import editorWorker from "monaco-editor/editor/editor.worker.js?worker";
import jsonWorker from "monaco-editor/languages/features/json/json.worker.js?worker";
import tsWorker from "./project-ts.worker?worker";
import { startProjectWorker } from "./project-worker";

declare global {
  interface Window {
    MonacoEnvironment?: monaco.Environment;
  }
}

// TypeScript and JavaScript use the project worker. JSON needs its own formatting and diagnostics worker.
self.MonacoEnvironment = {
  getWorker(_workerId, label) {
    if (label === "typescript" || label === "javascript") {
      return startProjectWorker(label, () => new tsWorker());
    }
    if (label === "json") return new jsonWorker();
    return new editorWorker();
  },
};

// Use the bundled monaco-editor instead of the default CDN download.
const projectMonaco = { ...monaco, typescript };
export type ProjectMonaco = typeof projectMonaco;
loader.config({ monaco: projectMonaco });

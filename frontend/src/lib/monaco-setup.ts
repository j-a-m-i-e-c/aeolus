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
import "monaco-editor/esm/vs/editor/edcore.main.js";
import * as monaco from "monaco-editor/esm/vs/editor/editor.api.js";
import "monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution.js";
import "monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution.js";
import "monaco-editor/esm/vs/language/typescript/monaco.contribution.js";
import "monaco-editor/esm/vs/language/json/monaco.contribution.js";
import editorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import jsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker";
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
loader.config({ monaco });

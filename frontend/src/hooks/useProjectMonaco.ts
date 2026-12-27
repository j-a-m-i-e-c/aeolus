import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { OnMount } from "@monaco-editor/react";
import type { editor } from "monaco-editor";
import { authFetch } from "../lib/auth-fetch";
import { API_URL } from "../lib/env";
import { eventLibFor, runtimeAliases } from "../lib/event-types";
import { automationProjectModelUri, type AutomationProjectSource } from "../lib/automation-project-model";
import { revealReportedPosition } from "../lib/monaco-reveal";
import type { ProjectMonaco as Monaco } from "../lib/monaco-setup";
import { useProjectWorkerFailed } from "../lib/project-worker";

function languageFor(filePath: string): string {
  if (filePath.endsWith(".tsx") || filePath.endsWith(".ts")) return "typescript";
  if (filePath.endsWith(".jsx") || filePath.endsWith(".js")) return "javascript";
  if (filePath.endsWith(".json")) return "json";
  return "plaintext";
}

function syncProjectModels(monaco: Monaco, projectKey: string, project: AutomationProjectSource) {
  const namespace = monaco.Uri.parse(automationProjectModelUri(projectKey, "")).toString();
  const wanted = new Set<string>();

  for (const file of project.files) {
    const uri = monaco.Uri.parse(automationProjectModelUri(projectKey, file.path));
    wanted.add(uri.toString());
    const existing = monaco.editor.getModel(uri);
    if (!existing) {
      monaco.editor.createModel(file.content, languageFor(file.path), uri);
    } else if (existing.getValue() !== file.content) {
      existing.setValue(file.content);
    }
  }

  // Dispose deleted files from this project only. Models from other automations
  // have a different namespace and are never touched.
  for (const model of monaco.editor.getModels()) {
    const uri = model.uri.toString();
    if (uri.startsWith(namespace) && !wanted.has(uri)) model.dispose();
  }
}

async function loadAeolusTypes(monaco: Monaco) {
  try {
    const [logicResponse, uiResponse] = await Promise.all([
      authFetch(`${API_URL}/api/automations/types`),
      authFetch(`${API_URL}/api/automations/ui-types`),
    ]);
    if (logicResponse.ok) {
      monaco.typescript.typescriptDefaults.addExtraLib(
        await logicResponse.text() + runtimeAliases,
        "file:///aeolus-project/aeolus-runtime.d.ts",
      );
    }
    if (uiResponse.ok) {
      monaco.typescript.typescriptDefaults.addExtraLib(
        await uiResponse.text(),
        "file:///aeolus-project/aeolus-ui.d.ts",
      );
    }
    monaco.typescript.typescriptDefaults.addExtraLib(
      `export function useState<T>(initial: T | (() => T)): [T, (value: T | ((previous: T) => T)) => void];\nexport function useEffect(effect: () => void | (() => void), deps?: any[]): void;\nexport function useMemo<T>(factory: () => T, deps: any[]): T;\nexport function useCallback<T extends (...args: any[]) => any>(fn: T, deps: any[]): T;\nexport function useRef<T>(initial: T): { current: T };\ndeclare const React: any;\nexport default React;`,
      "file:///node_modules/react/index.d.ts",
    );
    monaco.typescript.typescriptDefaults.addExtraLib(
      `export function jsx(type: any, props: any, key?: any): any;\nexport function jsxs(type: any, props: any, key?: any): any;\nexport const Fragment: any;`,
      "file:///node_modules/react/jsx-runtime/index.d.ts",
    );
  } catch {
    // The editor remains usable without server-provided IntelliSense.
  }
}

interface Options {
  projectKey: string;
  project: AutomationProjectSource;
  filePath: string;
  declarations: string;
  onSave?: () => void;
}

/** One Monaco instance can outlive a draft, a project switch and a change in access. */
export function useProjectMonaco({ projectKey, project, filePath, declarations, onSave }: Options) {
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const [engine, setEngine] = useState<Monaco | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const language = languageFor(filePath);
  const workerFailed = useProjectWorkerFailed(language);

  useEffect(() => {
    if (monacoRef.current) syncProjectModels(monacoRef.current, projectKey, project);
  }, [project, projectKey]);

  useEffect(() => {
    if (!engine || !declarations) return;
    const model = (path: string) => engine.Uri.parse(automationProjectModelUri(projectKey, path)).toString();
    const uri = eventLibFor(model("logic/index.ts"));
    if (!uri) return;
    const ui = project.uiEntry ? model(project.uiEntry) : "";
    const lib = engine.typescript.typescriptDefaults.addExtraLib("// " + ui + "\n" + declarations, uri);
    return () => lib.dispose();
  }, [engine, projectKey, project.uiEntry, declarations]);

  // Monaco registers this command once per mount. The editor can outlive
  // the current project, draft and even the permission to save it.
  const saveRef = useRef(onSave);
  useLayoutEffect(() => {
    saveRef.current = onSave;
    return () => { saveRef.current = undefined; };
  }, [onSave]);

  // Monaco retains its initial onMount callback. A draft can be restored or
  // a file added before that callback runs, so use the latest committed source.
  const mountSource = useRef({ projectKey, project });
  useLayoutEffect(() => { mountSource.current = { projectKey, project }; }, [projectKey, project]);

  const handleMount: OnMount = useCallback((ed, monaco: Monaco) => {
    editorRef.current = ed;
    monacoRef.current = monaco;
    setEngine(monaco);
    syncProjectModels(monaco, mountSource.current.projectKey, mountSource.current.project);
    monaco.editor.defineTheme("aeolus-project-dark", {
      base: "vs-dark",
      inherit: true,
      rules: [
        { token: "keyword", foreground: "3BA4FF" },
        { token: "string", foreground: "5CE1E6" },
        { token: "comment", foreground: "6B7785" },
        { token: "number", foreground: "F59E0B" },
      ],
      colors: {
        "editor.background": "#0B0F14",
        "editor.foreground": "#E6EDF3",
        "editorGutter.background": "#0B0F14",
        "editorLineNumber.foreground": "#566170",
        "editor.selectionBackground": "#3BA4FF33",
      },
    });
    monaco.editor.setTheme("aeolus-project-dark");
    monaco.typescript.typescriptDefaults.setCompilerOptions({
      target: monaco.typescript.ScriptTarget.ESNext,
      module: monaco.typescript.ModuleKind.ESNext,
      moduleResolution: monaco.typescript.ModuleResolutionKind.NodeJs,
      jsx: monaco.typescript.JsxEmit.ReactJSX,
      allowNonTsExtensions: true,
      allowJs: true,
      noEmit: true,
      strict: false,
    });
    monaco.typescript.typescriptDefaults.setDiagnosticsOptions({
      noSemanticValidation: false,
      noSyntaxValidation: false,
    });
    void loadAeolusTypes(monaco);
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveRef.current?.());
  }, []);

  const insertText = useCallback((text: string) => {
    const ed = editorRef.current;
    if (!ed) return;
    const selection = ed.getSelection();
    if (!selection) return;
    ed.executeEdits("aeolus-insert", [{ range: selection, text, forceMoveMarkers: true }]);
    ed.focus();
  }, []);

  const revealAfterLayout = useCallback((path: string, position: { line: number; column: number }, done: () => void) => {
    const ed = editorRef.current;
    if (!ed) return undefined;
    // The code area was hidden. Monaco switches its model in its own effect.
    const frame = requestAnimationFrame(() => {
      done();
      revealReportedPosition(ed, automationProjectModelUri(projectKey, path), position.line, position.column);
    });
    return () => cancelAnimationFrame(frame);
  }, [projectKey]);

  const format = () => editorRef.current?.getAction("editor.action.formatDocument")?.run();

  return { language, workerFailed, handleMount, insertText, format, revealAfterLayout };
}

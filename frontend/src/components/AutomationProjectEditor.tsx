// frontend/src/components/AutomationProjectEditor.tsx — Progressive multi-file Automation Project editor

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import Editor, { type OnMount } from "@monaco-editor/react";
import type { editor } from "monaco-editor";
import {
  Blocks,
  BookOpen,
  FileCode2,
  FolderTree,
  Network,
  Plus,
  Radio,
  Trash2,
  WandSparkles,
  X,
} from "lucide-react";
import { usePendingAction } from "../hooks/usePendingAction";
import { EndpointsPanel, type EndpointsPanelProps } from "./endpoints/EndpointsPanel";
import { EventsPanel } from "./events/EventsPanel";
import type { BindingsProps } from "./events/BindingsSection";
import { useEventContractsCheck } from "./events/use-contracts-check";
import { CONTRACTS_TEMPLATE, EVENT_CONTRACTS_PATH } from "../lib/event-contracts-api";
import { authFetch } from "../lib/auth-fetch";
import { API_URL } from "../lib/env";
import { eventLibFor, eventTypes, runtimeAliases } from "../lib/event-types";
import { automationProjectModelUri } from "../lib/automation-project-model";
import { revealReportedPosition } from "../lib/monaco-reveal";
// Configure the self-hosted loader and workers before the first editor mounts.
// Keep this import here so dashboard and status views never load Monaco.
import "../lib/monaco-setup";
import type { ProjectMonaco as Monaco } from "../lib/monaco-setup";
import { useProjectWorkerFailed } from "../lib/project-worker";
import type { TranspileError } from "./automation-authoring";
import { SnippetPicker } from "./SnippetPicker";

export interface AutomationProjectFile {
  path: string;
  content: string;
}

export interface AutomationProjectSource {
  files: AutomationProjectFile[];
  logicEntry: string;
  uiEntry: string | null;
  legacyProjection?: boolean;
}

interface Props {
  project: AutomationProjectSource;
  onChange: (project: AutomationProjectSource) => void;
  onSave?: () => void;
  errors?: (TranspileError & { path?: string })[];
  readOnly?: boolean;
  /** Stable automation identity used to isolate Monaco models between projects. */
  projectKey?: string;
  /** Live state written by Logic. Shown contextually while authoring UI. */
  liveState?: Record<string, unknown>;
  /**
   * Shows the Endpoints view (Project APIs). Hosts pass it only for a saved automation
   * and a real admin outside the public demo; the server enforces the same regardless.
   */
  endpoints?: EndpointsPanelProps;
  eventTrigger?: boolean;
  /**
   * The admin bindings inside the Events view. Hosts pass it only for a saved automation and
   * a real admin outside the public demo; the server enforces the same regardless.
   */
  bindings?: BindingsProps;
}

const CODE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".json"];
type ToolPanel = "insert" | "api" | "files" | null;
type AuthoringSurface = "logic" | "ui";

const DEFAULT_UI_SOURCE = `export default function AutomationView(aeolus: CustomComponentProps) {
  return (
    <div className="p-4">
      <div className="text-sm font-semibold">{aeolus.ruleName}</div>
      <div className="mt-1 text-xs opacity-70">
        Add the UI your automation needs here.
      </div>
    </div>
  );
}
`;

const LOGIC_API = [
  ["context", "Trigger topic, device, state and timestamp"],
  ["devices.get(id)", "Read a device snapshot"],
  ["devices.list()", "List registered devices"],
  ["devices.action(id, type, params?)", "Control one device through CommandService"],
  ["devices.actionAll(filter, type, params?)", "Control matching scoped devices"],
  ["mqtt.publish(topic, payload)", "Publish an MQTT message"],
  ["state.get(key)", "Read automation state"],
  ["state.set(key, value)", "Persist automation state"],
  ["state.getAll()", "Read all automation state"],
  ["http.get(url, opts?)", "Read a public or approved LAN endpoint"],
  ["http.post(url, opts?)", "POST to a public or approved LAN endpoint"],
  ["events.emit(name, payload?)", "Emit a scoped Automation event"],
  ["db.*", "Optional Data Store API when enabled"],
  ["log.info / warn / error", "Write to the Aeolus event log"],
] as const;

const UI_API = [
  ["aeolus.devices", "Live device registry"],
  ["aeolus.read(key)", "Read state written by Logic"],
  ["aeolus.save(key, value)", "Persist state for Logic"],
  ["aeolus.saveAndFire(key, value)", "Persist state and fire Logic"],
  ["aeolus.fire(eventName, payload?)", "Fire Logic from the UI"],
  ["aeolus.control(id, type, params?)", "Control a device"],
  ["aeolus.publish(topic, payload)", "Publish an MQTT message"],
  ["aeolus.history", "Recent automation executions"],
  ["aeolus.ruleName / enabled / lastFired", "Automation metadata"],
] as const;

// esbuild prefixes virtual files with the name of the project plugin's namespace.
function diagnosticPath(path: string) {
  return path.replace(/^aeolus-project:/, "").replace(/^\//, "");
}

function languageFor(filePath: string): string {
  if (filePath.endsWith(".tsx") || filePath.endsWith(".ts")) return "typescript";
  if (filePath.endsWith(".jsx") || filePath.endsWith(".js")) return "javascript";
  if (filePath.endsWith(".json")) return "json";
  return "plaintext";
}

function surfaceForPath(project: AutomationProjectSource, path: string): AuthoringSurface {
  if (path === project.uiEntry || path.startsWith("ui/")) return "ui";
  return "logic";
}

function formatStateValue(value: unknown): string {
  try {
    const rendered = typeof value === "string" ? `"${value}"` : JSON.stringify(value);
    if (rendered === undefined) return String(value);
    return rendered.length > 72 ? `${rendered.slice(0, 69)}…` : rendered;
  } catch {
    return String(value);
  }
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

function ApiReference({ mode, liveState }: { mode: AuthoringSurface; liveState: Record<string, unknown> }) {
  const entries = mode === "ui" ? UI_API : LOGIC_API;
  const stateEntries = Object.entries(liveState);

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <div className="h-11 shrink-0 flex items-center gap-2 px-3 border-b border-[#2A3441]">
        <BookOpen size={14} className="text-[#5CE1E6]" />
        <div>
          <div className="text-xs font-semibold text-[#E6EDF3]">{mode === "ui" ? "UI API" : "Logic API"}</div>
          <div className="text-[9px] text-[#6B7785]">Available without imports</div>
        </div>
      </div>
      <div className="flex-1 overflow-auto p-3 space-y-4">
        {mode === "logic" && (
          <p className="text-[11px] leading-relaxed text-secondary">
            Admins can grant local HTTP access to saved, admin-controlled projects in Security → Automation networking.
          </p>
        )}
        {mode === "ui" && stateEntries.length > 0 && (
          <div>
            <div className="text-[9px] uppercase tracking-[0.14em] text-[#6B7785] mb-2">Live state</div>
            <div className="space-y-1.5">
              {stateEntries.map(([key, value]) => (
                <div key={key} className="rounded-md bg-[#0B0F14] border border-[#202A36] px-2 py-1.5 font-mono text-[10px]">
                  <div className="text-[#5CE1E6]">aeolus.read(&quot;{key}&quot;)</div>
                  <div className="text-[#778493] truncate" title={formatStateValue(value)}>{formatStateValue(value)}</div>
                </div>
              ))}
            </div>
          </div>
        )}

        <div>
          <div className="text-[9px] uppercase tracking-[0.14em] text-[#6B7785] mb-2">Reference</div>
          <div className="space-y-3">
            {entries.map(([signature, description]) => (
              <div key={signature}>
                <div className="text-[10px] font-mono font-semibold text-[#E6EDF3]">{signature}</div>
                <div className="mt-0.5 text-[10px] leading-relaxed text-[#7E8A98]">{description}</div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

// A formatter may finish after the editor switches files. Key this control to
// the model so a late rejection can only report against the file that ran it.
function FormatButton({ format }: { format: () => Promise<void> | undefined }) {
  const { pending, run } = usePendingAction();
  const [failed, setFailed] = useState(false);
  const onClick = () => {
    run(async () => {
      setFailed(false);
      await format();
    }, () => setFailed(true));
  };
  return (
    <>
      <button
        onClick={onClick}
        disabled={pending}
        className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-[10px] font-medium text-[#7E8A98] hover:text-[#C3CDD7] hover:bg-[#171E28] transition-colors disabled:opacity-50"
        title="Format current file"
      >
        <WandSparkles size={12} /> Format
      </button>
      {failed && <span role="alert" className="text-xs text-[#FCA5A5]">Could not format this file.</span>}
    </>
  );
}

export function AutomationProjectEditor({
  project,
  onChange,
  onSave,
  errors = [],
  readOnly = false,
  projectKey = "project",
  liveState = {},
  endpoints,
  bindings,
  eventTrigger = false,
}: Props) {
  const firstPath = project.logicEntry || project.files[0]?.path || "logic/index.ts";
  const [activePath, setActivePath] = useState(firstPath);
  const [toolPanel, setToolPanel] = useState<ToolPanel>(null);
  const toolsId = useId();
  const filesButton = useRef<HTMLButtonElement>(null);
  const currentFileButton = useRef<HTMLButtonElement>(null);
  // The editor captures Tab. Move straight to the current file when the
  // disclosure opens, and return to the disclosure when dismissed.
  useLayoutEffect(() => {
    if (toolPanel === "files") currentFileButton.current?.focus();
  }, [toolPanel]);
  const closeFiles = () => {
    setToolPanel(null);
    filesButton.current?.focus();
  };
  // "endpoints" and "events" replace the code area with a view of their own. Monaco stays
  // mounted underneath so its models, cursor and undo history survive the switch.
  const [view, setView] = useState<"code" | "endpoints" | "events">("code");
  const showingEndpoints = view === "endpoints" && endpoints !== undefined;
  const showingEvents = view === "events";
  const showingView = showingEndpoints || showingEvents;
  // A position in contracts/events.json to reveal once the code view shows that file.
  const [pendingReveal, setPendingReveal] = useState<{ line: number; column: number } | null>(null);
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const [engine, setEngine] = useState<Monaco | null>(null);
  const monacoRef = useRef<Monaco | null>(null);

  const activeFile = project.files.find((file) => file.path === activePath) ?? project.files[0];
  const language = languageFor(activeFile?.path ?? "");
  const workerFailed = useProjectWorkerFailed(language);
  const hasExtraFiles = project.files.some((file) => file.path !== project.logicEntry && file.path !== project.uiEntry);
  const canRevealFiles = !readOnly || hasExtraFiles;

  useEffect(() => {
    setActivePath(project.logicEntry || project.files[0]?.path || "logic/index.ts");
    setToolPanel(null);
    setView("code");
    setPendingReveal(null);
    // Deliberately keyed on automation identity alone. `project` is a new object on
    // every keystroke, so depending on it would reset the open tab while typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectKey]);

  useEffect(() => {
    if (monacoRef.current) syncProjectModels(monacoRef.current, projectKey, project);
  }, [project, projectKey]);

  useEffect(() => {
    if (project.files.length === 0) return;
    if (!project.files.some((file) => file.path === activePath)) {
      setActivePath(project.logicEntry || project.files[0].path);
    }
  }, [activePath, project.files, project.logicEntry]);

  const sortedFiles = useMemo(
    () => [...project.files].sort((a, b) => a.path.localeCompare(b.path)),
    [project.files],
  );
  const { byFile, projectErrors } = useMemo(() => {
    const byFile = new Map<string, TranspileError[]>();
    const projectErrors: TranspileError[] = [];
    for (const error of errors) {
      const path = typeof error.path === "string" ? diagnosticPath(error.path) : undefined;
      // A generated entry (for example __aeolus_entry__) has no editable line.
      if (!path || !project.files.some(file => file.path === path)) {
        projectErrors.push(error);
        continue;
      }
      const entries = byFile.get(path) ?? [];
      entries.push(error);
      byFile.set(path, entries);
    }
    return { byFile, projectErrors };
  }, [errors, project.files]);

  const updateFile = useCallback((filePath: string, content: string) => {
    onChange({
      ...project,
      files: project.files.map((file) => file.path === filePath ? { ...file, content } : file),
    });
  }, [onChange, project]);

  const addFile = useCallback(() => {
    const requested = window.prompt("Project file path", "shared/helpers.ts")?.trim();
    if (!requested) return;
    if (requested.startsWith("/") || requested.includes("..") || requested.includes("\\") || !CODE_EXTENSIONS.some((ext) => requested.endsWith(ext))) {
      window.alert("Use a relative .ts/.tsx/.js/.jsx/.json path inside the project.");
      return;
    }
    if (project.files.some((file) => file.path === requested)) {
      setActivePath(requested);
      setToolPanel("files");
      return;
    }
    onChange({ ...project, files: [...project.files, { path: requested, content: "" }] });
    setActivePath(requested);
    setToolPanel("files");
  }, [onChange, project]);

  const addUi = useCallback(() => {
    if (project.uiEntry) {
      setActivePath(project.uiEntry);
      return;
    }
    const path = "ui/index.tsx";
    const existing = project.files.find((file) => file.path === path);
    onChange({
      ...project,
      uiEntry: path,
      files: existing ? project.files : [...project.files, { path, content: DEFAULT_UI_SOURCE }],
    });
    setActivePath(path);
  }, [onChange, project]);

  const removeActiveFile = useCallback(() => {
    if (!activeFile || activeFile.path === project.logicEntry || activeFile.path === project.uiEntry) return;
    if (!window.confirm(`Delete ${activeFile.path}?`)) return;
    const next = project.files.filter((file) => file.path !== activeFile.path);
    onChange({ ...project, files: next });
    setActivePath(project.logicEntry || next[0]?.path || "logic/index.ts");
  }, [activeFile, onChange, project]);

  const contractsSource = project.files.find((file) => file.path === EVENT_CONTRACTS_PATH)?.content ?? null;
  const contractsCheck = useEventContractsCheck({ source: contractsSource, scope: projectKey, enabled: true });

  const declarations = useMemo(() => contractsSource !== null && contractsCheck.lastGood
    ? eventTypes(contractsCheck.lastGood, eventTrigger) : "", [contractsSource, contractsCheck.lastGood, eventTrigger]);
  useEffect(() => {
    if (!engine || !declarations) return;
    const model = (path: string) => engine.Uri.parse(automationProjectModelUri(projectKey, path)).toString();
    const uri = eventLibFor(model("logic/index.ts"));
    if (!uri) return;
    const ui = project.uiEntry ? model(project.uiEntry) : "";
    const lib = engine.typescript.typescriptDefaults.addExtraLib("// " + ui + "\n" + declarations, uri);
    return () => lib.dispose();
  }, [engine, projectKey, project.uiEntry, declarations]);

  const showContracts = useCallback((line: number, column: number) => {
    setToolPanel(null);
    setView("code");
    setActivePath(EVENT_CONTRACTS_PATH);
    setPendingReveal({ line, column });
  }, []);

  const createContracts = useCallback(() => {
    if (readOnly) return;
    if (!project.files.some((file) => file.path === EVENT_CONTRACTS_PATH)) {
      onChange({ ...project, files: [...project.files, { path: EVENT_CONTRACTS_PATH, content: CONTRACTS_TEMPLATE }] });
    }
    showContracts(1, 0);
  }, [onChange, project, readOnly, showContracts]);

  useEffect(() => {
    const ed = editorRef.current;
    if (!pendingReveal || view !== "code" || activePath !== EVENT_CONTRACTS_PATH || !ed) return undefined;
    // Wait a frame: the code area was hidden, and Monaco switches its model in its own effect.
    const frame = requestAnimationFrame(() => {
      setPendingReveal(null);
      revealReportedPosition(ed, automationProjectModelUri(projectKey, EVENT_CONTRACTS_PATH), pendingReveal.line, pendingReveal.column);
    });
    return () => cancelAnimationFrame(frame);
  }, [activePath, pendingReveal, projectKey, view]);

  const insertText = useCallback((text: string) => {
    const ed = editorRef.current;
    if (!ed) return;
    const selection = ed.getSelection();
    if (!selection) return;
    ed.executeEdits("aeolus-insert", [{ range: selection, text, forceMoveMarkers: true }]);
    ed.focus();
  }, []);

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

  if (!activeFile) return null;

  const activeErrors = byFile.get(activeFile.path) ?? [];
  const hiddenErrorPath = showingView || !activeErrors.length ? byFile.keys().next().value : undefined;
  const logicSelected = activeFile.path === project.logicEntry;
  const uiSelected = !!project.uiEntry && activeFile.path === project.uiEntry;
  const activeSurface = surfaceForPath(project, activeFile.path);
  const extraFileSelected = !logicSelected && !uiSelected;
  const liveStateEntries = Object.entries(liveState);

  const toggleTool = (panel: Exclude<ToolPanel, null>) => {
    setView("code");
    setToolPanel((current) => current === panel ? null : panel);
  };
  const codeTabActive = !showingView && toolPanel !== "files";

  return (
    <div className="h-full min-h-[300px] flex flex-col overflow-hidden rounded-xl border border-[#2A3441] bg-[#0B0F14] shadow-[0_10px_30px_rgba(0,0,0,0.12)]">
      {/* Logic and UI are the primary entry points. Files opens the complete project; the remaining buttons are contextual tools. */}
      <div className="min-h-12 shrink-0 flex flex-wrap items-stretch border-b border-[#2A3441] bg-[#10161F]">
        <div className="flex items-stretch px-2">
          <button
            aria-pressed={logicSelected && codeTabActive}
            onClick={() => { setView("code"); setActivePath(project.logicEntry); setToolPanel(null); }}
            className={`relative min-w-24 px-4 text-xs font-semibold transition-colors ${logicSelected && codeTabActive ? "text-[#5CE1E6]" : "text-[#7E8A98] hover:text-[#C3CDD7]"}`}
          >
            Logic
            {logicSelected && codeTabActive && <span className="absolute inset-x-3 bottom-0 h-0.5 rounded-full bg-[#5CE1E6]" />}
          </button>
          <button
            onClick={() => {
              setView("code");
              setToolPanel(null);
              if (project.uiEntry) setActivePath(project.uiEntry);
              else if (!readOnly) addUi();
            }}
            aria-pressed={uiSelected && codeTabActive}
            disabled={readOnly && !project.uiEntry}
            className={`relative min-w-24 px-4 text-xs font-semibold transition-colors ${uiSelected && codeTabActive ? "text-[#3BA4FF]" : "text-[#7E8A98] hover:text-[#C3CDD7] disabled:opacity-40 disabled:hover:text-[#7E8A98]"}`}
            title={project.uiEntry ? "Edit automation UI" : readOnly ? "This automation has no custom UI" : "Create automation UI"}
          >
            UI
            {uiSelected && codeTabActive && <span className="absolute inset-x-3 bottom-0 h-0.5 rounded-full bg-[#3BA4FF]" />}
          </button>
          {endpoints && (
            <button
              onClick={() => { setToolPanel(null); setView("endpoints"); }}
              aria-pressed={showingEndpoints}
              className={`relative min-w-24 px-4 text-xs font-semibold transition-colors flex items-center gap-1.5 justify-center ${showingEndpoints ? "text-[#5CE1E6]" : "text-[#7E8A98] hover:text-[#C3CDD7]"}`}
              title="Publish this project's API endpoints and manage client access"
            >
              <Network size={12} /> Endpoints
              {showingEndpoints && <span className="absolute inset-x-3 bottom-0 h-0.5 rounded-full bg-[#5CE1E6]" />}
            </button>
          )}
          <button
            onClick={() => { setToolPanel(null); setView("events"); }}
            aria-pressed={showingEvents}
            className={`relative min-w-24 px-4 text-xs font-semibold transition-colors flex items-center gap-1.5 justify-center ${showingEvents ? "text-[#5CE1E6]" : "text-[#7E8A98] hover:text-[#C3CDD7]"}`}
            title="The events this project publishes and subscribes to"
          >
            <Radio size={12} /> Events
            {showingEvents && <span className="absolute inset-x-3 bottom-0 h-0.5 rounded-full bg-[#5CE1E6]" />}
          </button>
        </div>

        <div className="flex-1" />

        <div className="flex items-center gap-1 px-2 py-1.5 before:content-[''] before:h-5 before:w-px before:bg-[#2A3441] before:mr-1">
          {canRevealFiles && (
            <>
              <button
                ref={filesButton}
                aria-expanded={toolPanel === "files"}
                aria-controls={toolPanel === "files" ? toolsId : undefined}
                onClick={() => toggleTool("files")}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md border text-[10px] font-semibold transition-colors ${
                  toolPanel === "files" || extraFileSelected
                    ? "bg-[#5CE1E6]/10 text-[#DDFBFF] border-[#5CE1E6]/35"
                    : "bg-[#5CE1E6]/5 text-[#9AD9E5] border-[#5CE1E6]/20 hover:bg-[#5CE1E6]/10 hover:text-[#DDFBFF]"
                }`}
                title="Browse the complete Automation Project"
              >
                <FolderTree size={12} /> Files
              </button>
              <span className="h-5 w-px bg-[#2A3441] mx-1" aria-hidden="true" />
            </>
          )}
          <button
            aria-expanded={toolPanel === "insert"}
            aria-controls={toolPanel === "insert" ? toolsId : undefined}
            onClick={() => toggleTool("insert")}
            className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-[10px] font-medium transition-colors ${toolPanel === "insert" ? "bg-[#1A2330] text-[#E6EDF3]" : "text-[#7E8A98] hover:text-[#C3CDD7] hover:bg-[#171E28]"}`}
            title="Insert an Aeolus pattern at the cursor"
          >
            <Blocks size={12} /> Insert
          </button>
          <button
            aria-expanded={toolPanel === "api"}
            aria-controls={toolPanel === "api" ? toolsId : undefined}
            onClick={() => toggleTool("api")}
            className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-[10px] font-medium transition-colors ${toolPanel === "api" ? "bg-[#1A2330] text-[#E6EDF3]" : "text-[#7E8A98] hover:text-[#C3CDD7] hover:bg-[#171E28]"}`}
            title="Show the API available to this file"
          >
            <BookOpen size={12} /> API
          </button>
          <FormatButton
            key={automationProjectModelUri(projectKey, activeFile.path)}
            format={() => editorRef.current?.getAction("editor.action.formatDocument")?.run()}
          />
        </div>
      </div>

      {extraFileSelected && (
        <div className="h-8 shrink-0 flex items-center gap-2 px-3 border-b border-[#202A36] bg-[#0E141C]">
          <FileCode2 size={11} className="text-[#6B7785]" />
          <span className="text-[10px] font-mono text-[#9AA6B2] truncate flex-1">{activeFile.path}</span>
          {!readOnly && (
            <button onClick={removeActiveFile} className="flex items-center gap-1 text-[9px] text-[#6B7785] hover:text-[#EF4444] transition-colors" title="Delete current file">
              <Trash2 size={11} /> Delete
            </button>
          )}
        </div>
      )}

      {(projectErrors.length > 0 || hiddenErrorPath) && (
        <div role="alert" className="max-h-24 overflow-auto shrink-0 border-b border-red-400/30 px-3 py-2 text-xs text-red-200">
          {projectErrors.map((error, index) => <p key={index}>{error.message}</p>)}
          {hiddenErrorPath && (
            <button type="button" className="underline" onClick={() => {
              setView("code");
              setActivePath(hiddenErrorPath);
            }}>
              Show build errors in {hiddenErrorPath}
            </button>
          )}
        </div>
      )}

      <div className="flex-1 min-h-0 flex overflow-hidden">
        {showingEndpoints && (
          <div className="flex-1 min-w-0 bg-[#10161F]">
            <EndpointsPanel {...endpoints} />
          </div>
        )}
        {showingEvents && (
          <div className="flex-1 min-w-0 bg-[#10161F]">
            <EventsPanel
              source={contractsSource}
              readOnly={readOnly}
              check={contractsCheck.check}
              lastGood={contractsCheck.lastGood}
              onCreate={createContracts}
              onShow={showContracts}
              bindings={bindings}
            />
          </div>
        )}
        <section className={`flex-1 min-w-0 flex flex-col ${showingView ? "hidden" : ""}`}>
          {workerFailed && (
            <p role="alert" className="shrink-0 border-b border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
              Local {language === "typescript" ? "TypeScript" : "JavaScript"} checks are unavailable.
              You can keep editing, but some errors may go unmarked.
            </p>
          )}
          <div className="flex-1 min-h-0">
            <Editor
              path={automationProjectModelUri(projectKey, activeFile.path)}
              language={language}
              // Models are synchronised explicitly by syncProjectModels(). Keeping
              // Monaco uncontrolled avoids @monaco-editor/react replaying `value`
              // through the previous model while Logic/UI paths are switching.
              defaultValue={activeFile.content}
              theme="aeolus-project-dark"
              onMount={handleMount}
              onChange={(value) => updateFile(activeFile.path, value ?? "")}
              keepCurrentModel
              options={{
                ariaLabel: `Project file ${activeFile.path}`,
                readOnly: false,
                fontFamily: "'JetBrains Mono', monospace",
                fontSize: 13,
                lineHeight: 21,
                minimap: { enabled: false },
                automaticLayout: true,
                scrollBeyondLastLine: false,
                padding: { top: 18, bottom: 18 },
                tabSize: 2,
                wordWrap: "off",
                bracketPairColorization: { enabled: true },
                renderLineHighlight: "line",
                smoothScrolling: true,
              }}
            />
          </div>

          {activeSurface === "ui" && liveStateEntries.length > 0 && (
            <div className="shrink-0 flex items-center gap-3 overflow-x-auto border-t border-[#202A36] bg-[#0E141C] px-3 py-2">
              <span className="shrink-0 text-[9px] uppercase tracking-[0.12em] text-[#6B7785]">Live state</span>
              {liveStateEntries.map(([key, value]) => (
                <div key={key} className="shrink-0 text-[10px] font-mono" title={`aeolus.read(\"${key}\") → ${formatStateValue(value)}`}>
                  <span className="text-[#5CE1E6]">{key}</span>
                  <span className="text-[#566170] mx-1">→</span>
                  <span className="text-[#B9C4CF]">{formatStateValue(value)}</span>
                </div>
              ))}
            </div>
          )}

          {activeErrors.length > 0 && (
            <div className="max-h-24 overflow-auto border-t border-[#EF4444]/30 bg-[#EF4444]/5 px-3 py-2">
              {activeErrors.map((error, index) => (
                <div key={`${error.line}-${error.column}-${index}`} className="text-[10px] font-mono text-[#FCA5A5]">
                  {error.line}:{error.column} {error.message}
                </div>
              ))}
            </div>
          )}
        </section>

        {toolPanel && !showingView && (
          <aside
            id={toolsId}
            aria-label={toolPanel === "files" ? "Project files" : toolPanel === "api" ? "File API" : "Insert pattern"}
            onKeyDown={(event) => {
              if (toolPanel !== "files" || event.key !== "Escape" || event.defaultPrevented) return;
              event.preventDefault();
              event.stopPropagation();
              closeFiles();
            }}
            className="w-[280px] max-w-[42%] shrink-0 border-l border-[#2A3441] bg-[#10161F] overflow-hidden">
            {toolPanel === "insert" && (
              <SnippetPicker
                title="Insert"
                mode={activeSurface}
                onClose={() => setToolPanel(null)}
                onInsert={insertText}
              />
            )}

            {toolPanel === "api" && (
              <div className="h-full relative">
                <ApiReference mode={activeSurface} liveState={liveState} />
                <button
                  onClick={() => setToolPanel(null)}
                  className="absolute right-2.5 top-2.5 p-1 rounded text-[#6B7785] hover:text-[#C3CDD7] hover:bg-[#1A2330] transition-colors"
                  title="Close API reference"
                >
                  <X size={13} />
                </button>
              </div>
            )}

            {toolPanel === "files" && (
              <div className="h-full flex flex-col">
                <div className="h-11 shrink-0 flex items-center gap-2 px-3 border-b border-[#2A3441]">
                  <FolderTree size={14} className="text-[#5CE1E6]" />
                  <div className="flex-1">
                    <div className="text-xs font-semibold text-[#E6EDF3]">Project files</div>
                    <div className="text-[9px] text-[#6B7785]">Add modules only when you need them</div>
                  </div>
                  {!readOnly && (
                    <button onClick={addFile} className="flex items-center gap-1 px-2 py-1 rounded text-[9px] text-[#7E8A98] hover:text-[#E6EDF3] hover:bg-[#1A2330]" title="Add project file">
                      <Plus size={11} /> New
                    </button>
                  )}
                  <button onClick={closeFiles} className="p-1 rounded text-[#6B7785] hover:text-[#C3CDD7] hover:bg-[#1A2330]" title="Close project files">
                    <X size={13} />
                  </button>
                </div>
                <div className="flex-1 overflow-auto p-2">
                  {sortedFiles.map((file) => {
                    const selected = file.path === activeFile.path;
                    const count = byFile.get(file.path)?.length ?? 0;
                    return (
                      <button
                        key={file.path}
                        ref={selected ? currentFileButton : undefined}
                        aria-current={selected ? "true" : undefined}
                        onClick={() => setActivePath(file.path)}
                        className={`w-full flex items-center gap-2 px-2.5 py-2 rounded-md text-[10px] font-mono text-left transition-colors ${selected ? "bg-[#1A2330] text-[#E6EDF3]" : "text-[#7E8A98] hover:bg-[#171E28] hover:text-[#B9C4CF]"}`}
                        title={file.path}
                      >
                        <FileCode2 size={12} className={file.path === project.logicEntry ? "text-[#5CE1E6]" : file.path === project.uiEntry ? "text-[#3BA4FF]" : "text-[#6B7785]"} />
                        <span className="truncate">{file.path}</span>
                        {count > 0 && <span className="ml-auto text-[#EF4444]">{count}</span>}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}

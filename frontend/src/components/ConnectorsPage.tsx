// frontend/src/components/ConnectorsPage.tsx — Connector management dashboard

import { RemoteDestination, RemoteSetup } from "./RemoteSetup";
import { lazy, Suspense, useState, useEffect, useCallback, useId, useLayoutEffect, useRef } from "react";
import { useConnectorSetup } from "./useConnectorSetup";
import { m as motion, AnimatePresence } from "framer-motion";
import { DynamicIcon } from "./DynamicIcon";
import { Code2, LockKeyhole, RefreshCw, Power, PowerOff, RotateCcw, ChevronRight, X, Loader2 } from "lucide-react";
import {
  fetchAvailableConnectors,
  fetchEnabledConnectors,
  enableConnector,
  disableConnector,
  retryConnector,
  fetchSetupSteps,
  patchConnectorConfig,
} from "../lib/api-client";
import { useReadOnlyDemo } from "../hooks/useReadOnlyDemo";
import { useAuthStore } from "../store/auth-store";

const HueBridgeLights = lazy(() => import("./panes/hue/HueBridgeLights").catch(() => ({
  default: () => <p role="alert">Hue light management is unavailable. Reload the page to try again.</p>,
})));

// ---------------------------------------------------------------------------
// Types (matching backend API response shapes)
// ---------------------------------------------------------------------------

interface ConfigField {
  id: string;
  label: string;
  type: "text" | "number" | "password" | "boolean" | "select";
  required: boolean;
  default?: string | number | boolean;
  placeholder?: string;
  helpText?: string;
  /** For text fields: a multi-line text area (pasted PEM certificates). */
  multiline?: boolean;
  options?: Array<{ label: string; value: string }>;
}

function validFields(fields: ConfigField[]): boolean {
  return Array.isArray(fields) && fields.every(field =>
    typeof field?.id === "string" && typeof field.label === "string" && typeof field.type === "string"
    && (field.options === undefined || (Array.isArray(field.options)
      && field.options.every(option => typeof option?.value === "string" && typeof option.label === "string"))));
}

interface ConnectorType {
  metadata: {
    id: string;
    displayName: string;
    icon: string;
    description: string;
    supportedDeviceTypes: string[];
    requiresSetup: boolean;
    /** More than one instance may be enabled, e.g. one per remote installation. */
    multiInstance?: boolean;
  };
  configSchema: ConfigField[];
}

interface EnabledConnector {
  id: string;
  connectorType: string;
  displayName: string;
  icon: string;
  config: Record<string, unknown>;
  health: {
    status: "connected" | "degraded" | "disconnected";
    lastSeen: number;
    errorMessage?: string;
    warnings?: string[];
    updatesAvailable?: boolean;
    updateType?: "bridge" | "lights" | "both";
  };
  deviceCount: number;
  enabled: boolean;
}

interface EnableDraft {
  type: string;
  values: Record<string, unknown>;
  error?: string;
}

interface ConnectorEdit {
  id: string;
  // A fresh snapshot per opening. While null, values holds only unsaved
  // changes waiting to be combined with the server's redacted settings.
  baseline: Record<string, unknown> | null;
  values: Record<string, unknown>;
  error?: string;
}

type InstanceAction = "save" | "disable" | "retry";
type PendingAction = InstanceAction | "refresh" | "refreshAfterRetry";

interface SetupStep {
  id: string;
  title: string;
  description: string;
  fields?: ConfigField[];
}

/** What the API shows instead of a stored secret. Posting it back keeps the secret. */
const PASSWORD_MASK = "********";

function errorText(error: unknown, values: Record<string, unknown>, schema?: ConfigField[]): string {
  // Connector errors can echo credentials. Never render server text for
  // submissions containing a new secret, even when the text was transformed.
  if (!schema || schema.some(field => field.type === "password" && values[field.id] && values[field.id] !== PASSWORD_MASK)) {
    return "Could not confirm the change. Check your settings and refresh the connector list before trying again.";
  }
  return error instanceof Error && error.message ? error.message : "The request failed";
}

// ---------------------------------------------------------------------------
// Health status indicator
// ---------------------------------------------------------------------------

function HealthDot({ status }: { status: "connected" | "degraded" | "disconnected" }) {
  const color =
    status === "connected" ? "bg-[#22C55E]" :
    status === "degraded" ? "bg-[#F59E0B]" :
    "bg-[#EF4444]";
  return <div className={`w-2.5 h-2.5 rounded-full ${color}`} title={status} />;
}

// ---------------------------------------------------------------------------
// Dynamic config form
// ---------------------------------------------------------------------------

function ConfigForm({
  schema,
  values,
  onChange,
}: {
  schema: ConfigField[];
  values: Record<string, unknown>;
  onChange: (values: Record<string, unknown>) => void;
}) {
  const formId = useId();
  const controlId = (fieldId: string) => `${formId}-${fieldId}`;

  const update = (fieldId: string, value: unknown) => {
    onChange({ ...values, [fieldId]: value });
  };

  return (
    <div className="space-y-3">
      {schema.map((field) => (
        <div key={field.id}>
          {/* Toggle buttons expose their label and pressed state directly. */}
          <label
            htmlFor={field.type === "boolean" ? undefined : controlId(field.id)}
            className="text-[10px] text-[#6B7785] uppercase tracking-wider block mb-1"
          >
            {field.label}
            {field.required && <span className="text-[#EF4444] ml-0.5">*</span>}
          </label>

          {field.type === "boolean" ? (
            <button
              aria-label={field.label}
              aria-pressed={!!values[field.id]}
              onClick={() => update(field.id, !values[field.id])}
              className={`px-3 py-1.5 text-xs rounded-lg border transition-colors ${
                values[field.id]
                  ? "bg-primary/20 text-primary border-primary/30"
                  : "bg-elevated text-[#6B7785] border-[#2A3441]"
              }`}
            >
              {values[field.id] ? "Enabled" : "Disabled"}
            </button>
          ) : field.type === "select" ? (
            <select
              id={controlId(field.id)}
              value={String(values[field.id] ?? field.default ?? "")}
              onChange={(e) => update(field.id, e.target.value)}
              className="w-full text-xs bg-background border border-[#2A3441] rounded px-2 py-1.5 text-[#E6EDF3] focus:outline-none focus:border-primary"
            >
              <option value="">Select...</option>
              {field.options?.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          ) : field.type === "text" && field.multiline ? (
            <textarea
              id={controlId(field.id)}
              rows={5}
              spellCheck={false}
              placeholder={field.placeholder}
              value={String(values[field.id] ?? field.default ?? "")}
              onChange={(e) => update(field.id, e.target.value)}
              className="w-full text-[10px] bg-background border border-[#2A3441] rounded px-2 py-1.5 text-[#E6EDF3] placeholder-[#6B7785] font-mono focus:outline-none focus:border-primary"
            />
          ) : (
            <input
              id={controlId(field.id)}
              type={field.type === "password" ? "password" : field.type === "number" ? "number" : "text"}
              placeholder={field.placeholder}
              value={String(values[field.id] ?? field.default ?? "")}
              onChange={(e) => update(field.id, field.type === "number" ? Number(e.target.value) : e.target.value)}
              className="w-full text-xs bg-background border border-[#2A3441] rounded px-2 py-1.5 text-[#E6EDF3] placeholder-[#6B7785] font-mono focus:outline-none focus:border-primary"
            />
          )}

          {field.type === "password" && values[field.id] === PASSWORD_MASK && (
            <p className="text-[10px] text-[#9AA6B2] mt-0.5">A secret is stored and is never shown. Leave this unchanged to keep it, or replace it with a new value.</p>
          )}
          {field.helpText && (
            <p className="text-[10px] text-[#6B7785] mt-0.5">{field.helpText}</p>
          )}
        </div>
      ))}
    </div>
  );
}

function ConnectorFields({ type, enabled, editing, children, ...form }: React.ComponentProps<typeof ConfigForm> & {
  type: string;
  enabled: EnabledConnector[];
  editing?: EnabledConnector;
  children: (blocked: boolean) => React.ReactNode;
}) {
  if (type !== "aeolus-remote" || !form.schema.some(field => field.id === "endpointPath")) {
    return <>{form.schema.length > 0 && <ConfigForm {...form} />}{children(false)}</>;
  }
  return (
    <RemoteSetup values={form.values} onChange={form.onChange} previous={editing?.config}
      others={enabled.filter(c => c.connectorType === type && c.id !== editing?.id).map(c => c.config)}
      fields={(ids, remaining = false) => {
        const schema = form.schema.filter(field => ids.includes(field.id) !== remaining);
        return schema.length ? <ConfigForm {...form} schema={schema} /> : null;
      }}>
      {children}
    </RemoteSetup>
  );
}

// ---------------------------------------------------------------------------
// Setup wizard component
// ---------------------------------------------------------------------------

interface SetupSession {
  type: string;
  connectorId: string;
  steps: SetupStep[];
  controller: AbortController;
  version: number;
  onSaved: () => void;
  onSaveFailed: () => void;
  confirmConnection: () => Promise<boolean>;
}

function SetupWizard({ session, onFinish }: {
  session: SetupSession;
  onFinish: (discard: boolean, confirmed?: boolean) => void;
}) {
  const { steps, connectorId, controller } = session;
  const {
    currentStepIdx, stepParams, setStepParams, accumulatedConfig, phase, message, close,
    isButtonPressStep, polling, pollSeconds, executeStep,
  } = useConnectorSetup(
    connectorId, steps, controller.signal, session.onSaved, session.onSaveFailed, session.confirmConnection, onFinish,
  );
  const currentStep = steps[currentStepIdx];
  if (!currentStep) return null;

  const loading = phase === "checking" || phase === "saving" || phase === "connecting";
  const saved = phase === "connecting" || phase === "connectionFailed";
  const showStep = phase === "ready" || phase === "checking" || phase === "expired";
  const failed = phase === "saveFailed" || phase === "connectionFailed" ||
    phase === "expired" || /fail|error/i.test(message);
  const action = phase === "saveFailed" ? "Retry save"
    : phase === "connectionFailed" ? "Retry connection"
    : phase === "expired" ? "Retry" : "Continue";

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-[#E6EDF3]">Setup Required</h2>
        <button aria-label="Close setup" onClick={close} className="text-[#6B7785] hover:text-[#9AA6B2]">
          <X size={16} />
        </button>
      </div>
      <div className="flex items-center gap-2 text-xs text-[#6B7785]">
        {steps.map((step, i) => (
          <div key={step.id} className="flex items-center gap-1">
            <span className={`px-2 py-0.5 rounded ${i === currentStepIdx ? "bg-primary/20 text-primary" : i < currentStepIdx ? "bg-[#22C55E]/20 text-[#22C55E]" : "bg-elevated text-[#6B7785]"}`}>
              {i + 1}
            </span>
            <span className={i === currentStepIdx ? "text-[#E6EDF3]" : ""}>{step.title}</span>
            {i < steps.length - 1 && <ChevronRight size={12} />}
          </div>
        ))}
      </div>

      {showStep && <div className="text-sm text-[#9AA6B2] space-y-2">
        {currentStep.description.split("\n\n").map((block, i) => {
          const trimmed = block.trim();
          if (trimmed.startsWith("**") && trimmed.endsWith("**")) {
            // Bold heading (e.g. **Prerequisites:**)
            return <h4 key={i} className="text-xs font-semibold text-[#E6EDF3] mt-3 first:mt-0">{trimmed.replace(/\*\*/g, "")}</h4>;
          }
          if (trimmed.includes("\n•") || trimmed.startsWith("•")) {
            // Bullet list
            const lines = trimmed.split("\n").filter(l => l.trim());
            // Check if first line is a heading
            const firstLine = lines[0].trim();
            const isHeading = firstLine.startsWith("**");
            return (
              <div key={i}>
                {isHeading && <h4 className="text-xs font-semibold text-[#E6EDF3] mt-3">{firstLine.replace(/\*\*/g, "")}</h4>}
                <ul className="space-y-1 mt-1">
                  {lines.filter(l => l.trim().startsWith("•")).map((line, j) => (
                    <li key={j} className="flex items-start gap-2 text-xs text-[#9AA6B2]">
                      <span className="text-[#6B7785] mt-0.5">•</span>
                      <span>{line.trim().replace(/^•\s*/, "")}</span>
                    </li>
                  ))}
                </ul>
              </div>
            );
          }
          return <p key={i} className="text-xs">{trimmed}</p>;
        })}
      </div>}

      {/* Visual pairing guide for physical button-press steps */}
      {showStep && isButtonPressStep && (
        <div className="flex items-center gap-4 p-4 rounded-xl bg-elevated border border-[#2A3441]">
          <div className="flex-shrink-0">
            <svg width="80" height="64" viewBox="0 0 80 64" fill="none" xmlns="http://www.w3.org/2000/svg">
              <rect x="8" y="20" width="64" height="36" rx="8" fill="#1A2330" stroke="#2A3441" strokeWidth="1.5" />
              <circle cx="20" cy="48" r="2" fill="#3BA4FF" opacity="0.6" />
              <circle cx="28" cy="48" r="2" fill="#3BA4FF" opacity="0.6" />
              <circle cx="36" cy="48" r="2" fill="#3BA4FF" opacity="0.6" />
              <circle cx="40" cy="20" r="12" fill="#121821" stroke="#3BA4FF" strokeWidth="2">
                <animate attributeName="stroke-opacity" values="1;0.3;1" dur="2s" repeatCount="indefinite" />
              </circle>
              <circle cx="40" cy="20" r="6" fill="#3BA4FF" opacity="0.3">
                <animate attributeName="opacity" values="0.3;0.7;0.3" dur="2s" repeatCount="indefinite" />
              </circle>
              <path d="M62 8 L48 16" stroke="#5CE1E6" strokeWidth="1.5" strokeLinecap="round" markerEnd="url(#arrowhead)" />
              <defs>
                <marker id="arrowhead" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
                  <path d="M0,0 L6,3 L0,6" fill="none" stroke="#5CE1E6" strokeWidth="1" />
                </marker>
              </defs>
              <text x="64" y="8" fill="#5CE1E6" fontSize="8" fontFamily="Inter, sans-serif" fontWeight="600">Press</text>
            </svg>
          </div>
          <div className="space-y-1.5">
            {polling ? (
              <>
                <div className="flex items-center gap-2">
                  <Loader2 size={14} className="animate-spin text-primary" />
                  <span className="text-xs font-medium text-[#E6EDF3]">Waiting for button press...</span>
                </div>
                <div className="w-full bg-[#2A3441] rounded-full h-1.5">
                  <div
                    className="bg-primary h-1.5 rounded-full transition-all duration-1000"
                    style={{ width: `${Math.min((pollSeconds / 30) * 100, 100)}%` }}
                  />
                </div>
                <p className="text-[10px] text-[#6B7785]">{30 - pollSeconds}s remaining</p>
              </>
            ) : (
              <>
                <div className="flex items-center gap-2">
                  <div className="w-5 h-5 rounded-full bg-[#F59E0B]/20 flex items-center justify-center">
                    <span className="text-[10px] font-bold text-[#F59E0B]">!</span>
                  </div>
                  <span className="text-xs font-medium text-[#E6EDF3]">30-second pairing window</span>
                </div>
                <p className="text-[11px] text-[#6B7785] leading-relaxed">
                  Press the button on the bridge. Aeolus will detect it automatically.
                </p>
              </>
            )}
          </div>
        </div>
      )}

      {showStep && currentStep.fields && currentStep.fields.length > 0 && !isButtonPressStep && (
        <fieldset disabled={loading}>
          <ConfigForm schema={currentStep.fields} values={{ ...accumulatedConfig, ...stepParams }} onChange={setStepParams} />
        </fieldset>
      )}

      {message && (
        <p role={failed ? "alert" : "status"} className={`text-xs px-3 py-2 rounded-lg ${failed ? "bg-[#EF4444]/10 text-[#EF4444]" : "bg-primary/10 text-primary"}`}>
          {message}
        </p>
      )}

      <div className="flex gap-2">
        <button onClick={close} className="flex-1 py-2 text-xs font-medium rounded-lg bg-elevated text-[#6B7785] border border-[#2A3441] hover:text-[#9AA6B2] transition-colors">
          {saved ? "Close" : "Cancel"}
        </button>
        {!polling && (
          <button
            onClick={executeStep}
            disabled={loading}
            className="flex-1 py-2 text-xs font-medium rounded-lg bg-primary/20 text-primary border border-primary/30 hover:bg-primary/30 transition-colors disabled:opacity-50"
          >
            {loading ? <Loader2 size={14} className="animate-spin mx-auto" /> : action}
          </button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main ConnectorsPage component
// ---------------------------------------------------------------------------

export function ConnectorsPage() {
  const readOnly = useReadOnlyDemo();
  // A change of access drops drafts and aborts the old wizard via its
  // unmount cleanup. It is not an operator request to disable the instance.
  return <ConnectorManagement key={readOnly ? "preview" : "admin"} readOnly={readOnly} />;
}

function ConnectorManagement({ readOnly }: { readOnly: boolean }) {
  const isAdmin = useAuthStore(s => s.user?.role === "admin");
  const [available, setAvailable] = useState<ConnectorType[]>([]);
  const [enabled, setEnabled] = useState<EnabledConnector[]>([]);
  const [loading, setLoading] = useState(true);

  // Config form state for enabling a connector
  const [draft, setDraft] = useState<EnableDraft | null>(null);
  const [demoPairedType, setDemoPairedType] = useState<string | null>(null);

  // Setup wizard state
  const [setup, setSetup] = useState<SetupSession | null>(null);
  const setupConnectorId = setup?.connectorId;
  const activeSetup = useRef<{ type: string; controller: AbortController } | null>(null);
  const [setupError, setSetupError] = useState<{ id?: string; message: string } | null>(null);
  const [setupType, setSetupType] = useState<string | null>(null);
  const [savedIds, setSavedIds] = useState<Set<string>>(() => new Set());
  // A failed or superseded list read must not re-enable an instance that
  // was just created. Hold the type until a newer list succeeds.
  const reservations = useRef(new Map<string, number>());
  const [awaitingList, setAwaitingList] = useState<ReadonlyMap<string, number>>(new Map());
  const setupVersion = useRef(0);
  const refreshVersion = useRef(0);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      activeSetup.current?.controller.abort();
      activeSetup.current = null;
      refreshVersion.current += 1;
    };
  }, []);

  const [edit, setEdit] = useState<ConnectorEdit | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [actionErrors, setActionErrors] = useState(new Map<string, string>());
  // Acquire synchronously, even if the next event precedes React's render.
  const inFlight = useRef(new Map<string, PendingAction>());
  const [pending, setPending] = useState<ReadonlyMap<string, PendingAction>>(new Map());

  const acceptList = useCallback((list: EnabledConnector[], version: number) => {
    if (!Array.isArray(list) || list.some(row => !row?.id || !row.connectorType || typeof row.icon !== "string"
      || typeof row.health?.status !== "string" || !row.config || typeof row.config !== "object")) {
      throw new Error("Invalid connector list");
    }
    setEnabled(list);
    setRefreshFailed(false);
    // Only the newest list can reach this point. It also completes any
    // earlier saves whose own follow-up read failed or was superseded.
    for (const [id, action] of inFlight.current) {
      if (action === "refresh" || action === "refreshAfterRetry") inFlight.current.delete(id);
    }
    setPending(new Map(inFlight.current));
    setEdit(current => {
      if (current?.baseline !== null) return current;
      const saved = list.find(conn => conn.id === current.id);
      if (!saved) return null;
      return { id: current.id, baseline: saved.config, values: { ...saved.config, ...current.values } };
    });
    for (const [type, since] of reservations.current) {
      if (since < version) reservations.current.delete(type);
    }
    setAwaitingList(new Map(reservations.current));
  }, []);

  const refresh = useCallback(() => {
    if (!mounted.current) return;
    // A list requested just after enabling can arrive after the post-pairing list.
    const version = ++refreshVersion.current;
    setRefreshFailed(false);
    Promise.all([fetchAvailableConnectors(), fetchEnabledConnectors()]).then(([avail, en]) => {
      if (refreshVersion.current !== version) return;
      const types = avail as unknown as ConnectorType[];
      if (!Array.isArray(types) || types.some(type => !type?.metadata?.id || typeof type.metadata.icon !== "string"
        || !Array.isArray(type.metadata.supportedDeviceTypes) || !validFields(type.configSchema))) {
        throw new Error("Invalid connector types");
      }
      acceptList(en as unknown as EnabledConnector[], version);
      setAvailable(types);
    }).finally(() => {
      if (refreshVersion.current === version) setLoading(false);
    }).catch(() => {
      if (refreshVersion.current === version) setRefreshFailed(true);
    });
  }, [acceptList]);

  useEffect(() => { refresh(); }, [refresh]);

  // Build a set of enabled connector types for quick lookup
  const enabledTypes = new Set(enabled.map((e) => e.connectorType));

  // ---- Enable flow ----
  const handleEnableClick = (connType: ConnectorType) => {
    const defaults: Record<string, unknown> = {};
    for (const field of connType.configSchema) {
      if (field.default !== undefined) defaults[field.id] = field.default;
    }

    // The public demo always previews the configuration locally.
    if (!readOnly && connType.metadata.requiresSetup) {
      startSetup(connType.metadata.id);
      return;
    }
    setDemoPairedType(null);
    setDraft({ type: connType.metadata.id, values: defaults });
  };

  // Invalidate immediately, including while an exit animation still holds the old wizard.
  const beginSetup = (type: string) => {
    if (activeSetup.current?.type === type) return null;
    activeSetup.current?.controller.abort();
    setSetupError(null);
    setSetup(null);
    const controller = new AbortController();
    activeSetup.current = { type, controller };
    setSetupType(type);
    return controller;
  };

  const releaseSetup = useCallback((controller: AbortController) => {
    if (activeSetup.current?.controller !== controller) return;
    activeSetup.current = null;
    setSetupType(null);
  }, []);

  const reserveType = useCallback((type: string, since: number) => {
    reservations.current.set(type, since);
    setAwaitingList(new Map(reservations.current));
  }, []);

  const finishSetup = useCallback((discard: boolean, confirmed?: boolean) => {
    if (!setup || setup.controller.signal.aborted) return;
    setup.controller.abort();
    setSetup(null);
    if (!discard) {
      releaseSetup(setup.controller);
      if (!confirmed) refresh();
      return;
    }

    // A delayed cancellation must not take the list away from another
    // wizard's connection check or start a new read after navigation.
    reserveType(setup.type, Infinity);
    const finish = (disabled: boolean) => {
      reserveType(setup.type, refreshVersion.current);
      if (activeSetup.current?.controller !== setup.controller) return;
      if (!disabled) setSetupError({
        id: setup.connectorId, message: "Could not confirm the connector was disabled. Check its status before trying again.",
      });
      releaseSetup(setup.controller);
      refresh();
    };
    disableConnector(setup.connectorId).then(result => finish(result?.success === true)).catch(() => finish(false));
  }, [setup, refresh, releaseSetup, reserveType]);

  // No list can settle an in-flight POST. Even a lost response can mean
  // an instance was created, so reconcile only with a newer list.
  const createConnector = async (type: string, values: Record<string, unknown>) => {
    reserveType(type, Infinity);
    try {
      const result = await enableConnector(type, values);
      if (result?.success !== true || typeof result.id !== "string" || !result.id.trim()) {
        throw new Error("Could not confirm the connector was enabled. Check its status before trying again.");
      }
      return result.id;
    } finally {
      reserveType(type, refreshVersion.current);
    }
  };

  const startSetup = (type: string, existingId?: string) => {
    if (!existingId && reservations.current.has(type)) return;
    const controller = beginSetup(type);
    if (!controller) return;
    let connectorId = existingId;
    const prepare = async () => {
      connectorId ??= await createConnector(type, {});
      if (controller.signal.aborted) return;
      const steps = await fetchSetupSteps(connectorId) as unknown as SetupStep[];
      if (controller.signal.aborted) return;
      if (!Array.isArray(steps) || !steps.length || steps.some(step => !step?.id || typeof step.description !== "string"
        || (step.fields !== undefined && !validFields(step.fields)))) {
        throw new Error("Invalid setup steps");
      }
      // Remember the save immediately, even if a different wizard replaces
      // this one during connection verification. Never retain submitted values.
      const id = connectorId;
      setSetup({
        type, connectorId, steps, controller, version: ++setupVersion.current,
        onSaveFailed: refresh,
        onSaved: () => {
          reserveType(type, refreshVersion.current);
          setSavedIds(previous => new Set(previous).add(id));
        },
        // This is a connector list read just like Refresh. Take ownership at
        // request start so a late confirmation cannot undo a newer refresh.
        confirmConnection: async () => {
          const version = ++refreshVersion.current;
          const list = await fetchEnabledConnectors() as unknown as EnabledConnector[];
          if (controller.signal.aborted || version !== refreshVersion.current) return false;
          acceptList(list, version);
          return list.find(row => row.id === id)?.health?.status === "connected";
        },
      });
      if (!existingId) refresh();
    };
    prepare().catch(() => {
      if (controller.signal.aborted) return;
      setSetupError({ id: connectorId, message: connectorId ? "Could not load setup. Try Setup again from the connector card."
        : "Could not confirm the connector was enabled. Check its status before trying again." });
      releaseSetup(controller);
      if (!existingId) refresh();
    });
  };

  const handleEnableSubmit = () => {
    if (!draft || readOnly || reservations.current.has(draft.type)) return;
    createConnector(draft.type, draft.values).then(() => {
      setDraft(current => current === draft ? null : current);
    }).finally(() => refresh()).catch(err => {
      const schema = available.find(type => type.metadata.id === draft.type)?.configSchema;
      setDraft(current => current === draft ? { ...draft, error: errorText(err, draft.values, schema) } : current);
    });
  };

  const handleInstanceAction = (id: string, action: InstanceAction) => {
    if (readOnly || inFlight.current.has(id)) return;
    const submitted = action === "save" ? edit : null;
    if (action === "save" && submitted?.id !== id) return;
    inFlight.current.set(id, action);
    setPending(new Map(inFlight.current));
    setActionErrors(previous => {
      const next = new Map(previous);
      next.delete(id);
      return next;
    });
    const request = submitted ? patchConnectorConfig(id, submitted.values)
      : action === "disable" ? disableConnector(id) : retryConnector(id);
    request.then(result => {
      if (result?.success !== true) throw new Error("Could not confirm the change. Check the connector before trying again.");
      if (submitted) {
        // Every edit, including reopening this same instance, has a new
        // snapshot. Only close the exact version the server acknowledged.
        inFlight.current.set(id, "refresh");
        setEdit(current => {
          if (current === submitted) return null;
          if (current?.id !== id || !current.baseline) return current;
          // Keep edits made after submitting or since reopening. Rebuild the
          // rest from the next list, never from submitted passwords.
          const base = current.baseline === submitted.baseline ? submitted.values : current.baseline;
          const changes = Object.entries(current.values).filter(([key, value]) => value !== base[key]);
          return { id, baseline: null, values: Object.fromEntries(changes) };
        });
      } else if (action === "disable") {
        setSetupError(current => current?.id === id ? null : current);
        setEdit(current => current?.id === id ? null : current);
        setEnabled(current => current.filter(conn => conn.id !== id));
        setSavedIds(previous => {
          const next = new Set(previous);
          next.delete(id);
          return next;
        });
      } else {
        inFlight.current.set(id, "refreshAfterRetry");
      }
      refresh();
    }).finally(() => {
      if (inFlight.current.get(id) === action) inFlight.current.delete(id);
      setPending(new Map(inFlight.current));
    }).catch(err => {
      if (submitted) {
        const type = enabled.find(conn => conn.id === id)?.connectorType;
        const schema = available.find(item => item.metadata.id === type)?.configSchema;
        setEdit(current => current === submitted ? { ...submitted, error: errorText(err, submitted.values, schema) } : current);
        // A failed save can pause the connector. Refresh the card even when a
        // new draft or a submitted secret prevents showing the response text.
        refresh();
      } else {
        const message = action === "disable" ? "Could not disable" : "Could not retry";
        setActionErrors(previous => new Map(previous).set(id, message));
      }
    });
  };

  const disableButton = (id: string) => (
    <button
      onClick={() => handleInstanceAction(id, "disable")}
      disabled={pending.has(id)}
      className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-[#EF4444]/10 text-[#EF4444] border border-[#EF4444]/20 hover:bg-[#EF4444]/20 transition-colors disabled:opacity-50"
    >
      <PowerOff size={12} />
      Disable
    </button>
  );

  const incomplete = (conn: EnabledConnector) =>
    !savedIds.has(conn.id) && conn.health.status === "disconnected" && conn.deviceCount === 0
    && !Object.values(conn.config).some(value => value && value !== PASSWORD_MASK);
  const visible = enabled.filter(conn => {
    if (conn.id === setupConnectorId) return false;
    const type = available.find(item => item.metadata.id === conn.connectorType);
    return !type?.metadata.requiresSetup || !incomplete(conn);
  });

  if (loading) {
    return <div className="text-center py-12 text-[#6B7785]">Loading connectors...</div>;
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-[#E6EDF3]">Connectors</h1>
        <button onClick={refresh} className="text-[#6B7785] hover:text-primary transition-colors" title="Refresh">
          <RefreshCw size={16} />
        </button>
      </div>

      {readOnly && (
        <div className="flex items-start gap-3 rounded-xl border border-[#31506A] bg-[#0D1822] px-4 py-3">
          <LockKeyhole size={17} className="mt-0.5 shrink-0 text-[#72B7E6]" />
          <div>
            <div className="text-xs font-semibold uppercase tracking-[0.12em] text-[#8CC9F0]">
              Public demo · read only
            </div>
            <p className="mt-1 text-xs leading-relaxed text-[#8B9AAA]">
              Connectors teach Aeolus how to talk to commercial hardware and local ecosystems. Open any
              connector below to explore its real configuration or setup flow. You can interact with the
              controls here, but the public demo never saves credentials or changes connector state.
            </p>
          </div>
        </div>
      )}

      {refreshFailed && ![...pending.values()].some(action => action === "refresh" || action === "refreshAfterRetry") && (
        <p role="alert" className="text-xs text-amber-200">Could not refresh connectors. Use Refresh to check the current list.</p>
      )}
      {setupError && <p role="alert" className="text-xs text-amber-200">{setupError.message}</p>}

      {/* Setup wizard overlay */}
      <AnimatePresence>
        {setup && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            className="bg-surface border border-primary/30 rounded-xl p-5"
          >
            <SetupWizard key={setup.version} session={setup} onFinish={finishSetup} />
          </motion.div>
        )}
      </AnimatePresence>

      {/* Enabled connectors — hide connectors mid-setup or with incomplete setup */}
      {visible.length > 0 && (
        <div className="space-y-3">
          <h2 className="text-xs font-semibold text-[#9AA6B2] uppercase tracking-wider">Active Connectors</h2>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {visible.map((conn) => (
              <div key={conn.id} className="bg-surface border border-[#2A3441] rounded-xl p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <div className="p-2 rounded-lg bg-primary/10">
                      <DynamicIcon name={conn.icon} size={18} className="text-primary" />
                    </div>
                    <div>
                      <div className="text-sm font-medium text-[#E6EDF3]">{conn.displayName}</div>
                      <div className="text-[10px] text-[#6B7785] font-mono">{conn.connectorType}</div>
                    </div>
                  </div>
                  <HealthDot status={conn.health.status} />
                </div>

                <div className="flex items-center gap-4 text-xs text-[#9AA6B2]">
                  <span>{conn.deviceCount} device{conn.deviceCount !== 1 ? "s" : ""}</span>
                  <span className="capitalize">{conn.health.status}</span>
                  {conn.health.lastSeen > 0 && (
                    <span>Last seen {new Date(conn.health.lastSeen).toLocaleTimeString()}</span>
                  )}
                </div>

                {!readOnly && conn.connectorType === "aeolus-remote" && (
                  <div className="space-y-1">
                    <RemoteDestination config={conn.config} />
                    <p className="break-all font-mono text-[11px] text-[#9AA6B2]">aeolus-remote-{conn.id}</p>
                  </div>
                )}

                {conn.health.errorMessage && (
                  <p className="text-[10px] text-[#EF4444] bg-[#EF4444]/10 px-2 py-1 rounded">{conn.health.errorMessage}</p>
                )}

                {conn.health.warnings?.map((warning) => (
                  <p key={warning} role="status" className="text-[10px] text-amber-200 bg-amber-500/10 border border-amber-500/30 px-2 py-1 rounded">{warning}</p>
                ))}

                {actionErrors.has(conn.id) && (
                  <p role="alert" className="text-xs text-[#EF4444]">{actionErrors.get(conn.id)} {conn.displayName}.</p>
                )}
                {(pending.get(conn.id) === "refresh" || pending.get(conn.id) === "refreshAfterRetry") && (
                  <div role={refreshFailed ? "alert" : "status"} className="text-xs text-amber-200">
                    {pending.get(conn.id) === "refresh" ? "Configuration saved. " : "Retry requested. "}
                    {refreshFailed ? "Could not reload settings." : "Waiting for current settings."}
                    <button type="button" className="ml-2 underline" onClick={refresh}>
                      Refresh settings
                    </button>
                  </div>
                )}

                {edit?.id === conn.id && pending.get(conn.id) !== "refresh" && (() => {
                  const schema = available.find((a) => a.metadata.id === conn.connectorType)?.configSchema ?? [];
                  return (
                    <div className="space-y-3 pt-2 border-t border-[#2A3441]">
                      <ConnectorFields schema={schema} values={edit.values}
                        onChange={values => setEdit({ ...edit, values, error: undefined })}
                        type={conn.connectorType} enabled={enabled} editing={conn}>
                        {blocked => <>
                          {edit.error && <p role="alert" className="text-[10px] text-[#EF4444] bg-[#EF4444]/10 px-2 py-1 rounded">{edit.error}</p>}
                          <div className="flex gap-2">
                            <button
                              onClick={() => handleInstanceAction(conn.id, "save")}
                              disabled={blocked || pending.has(conn.id)}
                              className="px-3 py-1.5 text-xs font-medium rounded-lg bg-primary/20 text-primary border border-primary/30 hover:bg-primary/30 transition-colors disabled:opacity-50"
                            >
                              Save configuration
                            </button>
                            <button
                              onClick={() => setEdit(null)}
                              className="px-3 py-1.5 text-xs font-medium rounded-lg bg-elevated text-[#9AA6B2] border border-[#2A3441]"
                            >
                              Cancel
                            </button>
                          </div>
                        </>}
                      </ConnectorFields>
                    </div>
                  );
                })()}

                {!readOnly && (
                  <div className="flex gap-2">
                    {edit?.id !== conn.id && (
                      <button
                        onClick={() => {
                          const baseline = { ...conn.config };
                          setEdit({ id: conn.id, baseline, values: baseline });
                        }}
                        disabled={pending.get(conn.id) === "refresh" || pending.get(conn.id) === "disable"}
                        className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-elevated text-[#9AA6B2] border border-[#2A3441] hover:text-[#E6EDF3] transition-colors"
                      >
                        Edit configuration
                      </button>
                    )}
                    {conn.health.status === "disconnected" && (
                      <button
                        onClick={() => handleInstanceAction(conn.id, "retry")}
                        disabled={pending.has(conn.id)}
                        className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-[#F59E0B]/20 text-[#F59E0B] border border-[#F59E0B]/30 hover:bg-[#F59E0B]/30 transition-colors disabled:opacity-50"
                      >
                        <RotateCcw size={12} />
                        Retry
                      </button>
                    )}
                    {disableButton(conn.id)}
                  </div>
                )}

                {isAdmin && !readOnly && conn.connectorType === "hue" && conn.health.status !== "disconnected"
                  && !pending.has(conn.id) && (
                  <Suspense fallback={<p role="status" className="text-xs">Loading Hue lights…</p>}>
                    <HueBridgeLights connectorId={conn.id} health={conn.health}
                      includeLegacy={enabled.filter(item => item.connectorType === "hue").length === 1} />
                  </Suspense>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Available connector types */}
      <div className="space-y-3">
        <h2 className="text-xs font-semibold text-[#9AA6B2] uppercase tracking-wider">Available Connectors</h2>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {available.map((connType) => {
            // A multi-instance type stays enableable; the others show "Active" once enabled.
            const isEnabled = enabledTypes.has(connType.metadata.id) && !connType.metadata.multiInstance;
            const activeCount = enabled.filter((e) => e.connectorType === connType.metadata.id).length;
            const form = draft?.type === connType.metadata.id ? draft : null;
            const waiting = awaitingList.has(connType.metadata.id);
            const submitting = awaitingList.get(connType.metadata.id) === Infinity;

            // Check if this is a requiresSetup connector with incomplete setup (ghost record)
            const enabledInstance = enabled.find((e) => e.connectorType === connType.metadata.id);
            const isIncompleteSetup = isEnabled && connType.metadata.requiresSetup
              && enabledInstance && incomplete(enabledInstance);

            return (
              <div key={connType.metadata.id} className="bg-surface border border-[#2A3441] rounded-xl p-5 space-y-4">
                <div className="flex items-start justify-between gap-4">
                  <div className="flex items-start gap-3">
                    <div className="p-2.5 rounded-lg bg-elevated shrink-0">
                      <DynamicIcon name={connType.metadata.icon} size={20} className="text-[#9AA6B2]" />
                    </div>
                    <div className="space-y-1">
                      <div className="text-sm font-semibold text-[#E6EDF3]">{connType.metadata.displayName}</div>
                      <div className="text-xs text-[#6B7785] leading-relaxed">{connType.metadata.description}</div>
                    </div>
                  </div>
                  <div className="shrink-0">
                  {readOnly ? (
                    <button
                      onClick={() => form ? setDraft(null) : handleEnableClick(connType)}
                      className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-primary/10 text-primary border border-primary/25 hover:bg-primary/20 transition-colors"
                    >
                      <ChevronRight size={12} />
                      {form ? "Close" : connType.metadata.requiresSetup ? "Explore setup" : "Explore config"}
                    </button>
                  ) : setupType === connType.metadata.id ? (
                    <span className="text-xs text-[#9AA6B2]">Setup in progress</span>
                  ) : waiting && !form ? (
                    <span className="text-xs text-[#9AA6B2]">Refresh to check</span>
                  ) : isIncompleteSetup ? (
                    <button
                      onClick={() => startSetup(connType.metadata.id, enabledInstance.id)}
                      disabled={pending.has(enabledInstance.id)}
                      className="flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-lg bg-[#F59E0B]/20 text-[#F59E0B] border border-[#F59E0B]/30 hover:bg-[#F59E0B]/30 transition-colors disabled:opacity-50"
                    >
                      Setup
                    </button>
                  ) : isEnabled && !form ? (
                    <span className="text-[10px] px-2 py-0.5 rounded bg-[#22C55E]/20 text-[#22C55E]">Active</span>
                  ) : (
                    <button
                      onClick={() => form ? setDraft(null) : handleEnableClick(connType)}
                      className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-primary/20 text-primary border border-primary/30 hover:bg-primary/30 transition-colors"
                    >
                      <Power size={12} />
                      {form ? "Cancel" : "Enable"}
                    </button>
                  )}
                  </div>
                </div>

                <div className="flex flex-wrap gap-2">
                  {connType.metadata.multiInstance && activeCount > 0 && (
                    <span className="text-[10px] px-2 py-1 rounded-md bg-[#22C55E]/15 text-[#22C55E]">{activeCount} active</span>
                  )}
                  {connType.metadata.supportedDeviceTypes.map((dt) => (
                    <span key={dt} className="text-[10px] px-2 py-1 rounded-md bg-elevated text-[#6B7785] capitalize">{dt}</span>
                  ))}
                </div>

                {/* An incomplete instance can still need a manual Disable after cleanup failed. */}
                {isIncompleteSetup && !readOnly && !waiting && setupType !== connType.metadata.id && enabledInstance.health.errorMessage && (
                  <div className="flex items-center gap-2">
                    <p className="text-xs text-amber-200">{enabledInstance.health.errorMessage}</p>
                    {disableButton(enabledInstance.id)}
                    {actionErrors.has(enabledInstance.id) && <p role="alert" className="text-xs text-[#EF4444]">Could not disable.</p>}
                  </div>
                )}

                {/* Config form when enabling */}
                {form && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: "auto" }}
                    className="pt-2 border-t border-[#2A3441]"
                  >
                    <fieldset disabled={submitting} className="space-y-3">
                      <ConnectorFields schema={connType.configSchema} values={form.values}
                        onChange={values => setDraft({ ...form, values, error: undefined })}
                        type={connType.metadata.id} enabled={readOnly ? [] : enabled}>
                        {blocked => <>
                          {form.error && <p role="alert" className="text-[10px] text-[#EF4444] bg-[#EF4444]/10 px-2 py-1 rounded">{form.error}</p>}

                          {readOnly && connType.metadata.requiresSetup && (
                            <div className="rounded-lg border border-[#31506A] bg-[#0D1822] p-3 space-y-3">
                              <div className="space-y-1">
                                <div className="text-[10px] font-semibold uppercase tracking-wider text-[#8CC9F0]">Setup preview</div>
                                <p className="text-xs leading-relaxed text-[#8B9AAA]">
                                  Aeolus discovers the bridge on the local network, waits for its physical link button,
                                  stores the resulting local API credential, then discovers devices. The demo can mimic
                                  that physical button press without creating a connector.
                                </p>
                              </div>
                              {demoPairedType === connType.metadata.id ? (
                                <div className="rounded-lg border border-[#22C55E]/25 bg-[#22C55E]/8 px-3 py-2 text-xs text-[#8ED9A5]">
                                  Bridge authorised · next Aeolus would discover its devices. Nothing was saved.
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setDemoPairedType(connType.metadata.id)}
                                  className="w-full py-2 text-xs font-medium rounded-lg bg-[#F59E0B]/15 text-[#E7BB70] border border-[#F59E0B]/25 hover:bg-[#F59E0B]/20 transition-colors"
                                >
                                  Simulate physical bridge button
                                </button>
                              )}
                            </div>
                          )}

                          <button
                            onClick={readOnly ? undefined : handleEnableSubmit}
                            disabled={blocked || readOnly || waiting || isEnabled}
                            className="w-full py-2 text-xs font-medium rounded-lg bg-primary/20 text-primary border border-primary/30 hover:bg-primary/30 transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                          >
                            {submitting ? (
                              <Loader2 size={14} className="animate-spin mx-auto" />
                            ) : readOnly ? (
                              "Demo preview · not saved"
                            ) : (
                              "Enable Connector"
                            )}
                          </button>
                        </>}
                      </ConnectorFields>
                    </fieldset>
                  </motion.div>
                )}
              </div>
            );
          })}

          <div className="bg-surface border border-dashed border-primary/30 rounded-xl p-5 space-y-4">
            <div className="flex items-start gap-3">
              <div className="p-2.5 rounded-lg bg-primary/10 shrink-0">
                <Code2 size={20} className="text-primary" />
              </div>
              <div className="space-y-1">
                <div className="text-sm font-semibold text-[#E6EDF3]">Your hardware here</div>
                <p className="text-xs text-[#6B7785] leading-relaxed">
                  Aeolus is open source. If the bridge, protocol or weird bit of kit you use is missing,
                  connectors are designed to be extended without changing the automation model.
                </p>
              </div>
            </div>
            <a
              href="https://github.com/j-a-m-i-e-c/aeolus/blob/main/src/connectors/README.md"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:text-[#7FD9F2] transition-colors"
            >
              Write a connector <ChevronRight size={12} />
            </a>
          </div>
        </div>

        {available.length === 0 && !refreshFailed && (
          <div className="text-center py-8 text-[#6B7785]">
            <p className="text-sm">No connector types discovered</p>
            <p className="text-[10px] mt-1">Add connector modules to src/connectors/ and restart</p>
          </div>
        )}
      </div>
    </div>
  );
}

// End of ConnectorsPage

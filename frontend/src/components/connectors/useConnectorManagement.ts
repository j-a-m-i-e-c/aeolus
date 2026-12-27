import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  fetchAvailableConnectors,
  fetchEnabledConnectors,
  enableConnector,
  disableConnector,
  retryConnector,
  fetchSetupSteps,
  patchConnectorConfig,
} from "../../lib/api-client";
import {
  availableConnectors, connectorErrorText, enabledConnectors, PASSWORD_MASK, setupSteps,
  type ConnectorType, type EnabledConnector, type SetupStep,
} from "./connector-config";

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

export interface SetupSession {
  type: string;
  connectorId: string;
  steps: SetupStep[];
  controller: AbortController;
  version: number;
  onSaved: () => void;
  onSaveFailed: () => void;
  confirmConnection: () => Promise<boolean>;
}

// Enabling, editing and pairing share one list revision. A newer refresh
// must supersede pending reads from any of these operations.
export function useConnectorManagement(readOnly: boolean) {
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

  const acceptList = useCallback((data: unknown, version: number) => {
    const list = enabledConnectors(data);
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
    return list;
  }, []);

  const refresh = useCallback(() => {
    if (!mounted.current) return;
    // A list requested just after enabling can arrive after the post-pairing list.
    const version = ++refreshVersion.current;
    setRefreshFailed(false);
    Promise.all([fetchAvailableConnectors(), fetchEnabledConnectors()]).then(([avail, en]) => {
      if (refreshVersion.current !== version) return;
      const types = availableConnectors(avail);
      acceptList(en, version);
      setAvailable(types);
    }).finally(() => {
      if (refreshVersion.current === version) setLoading(false);
    }).catch(() => {
      if (refreshVersion.current === version) setRefreshFailed(true);
    });
  }, [acceptList]);

  useEffect(() => { refresh(); }, [refresh]);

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
      const response = await fetchSetupSteps(connectorId);
      if (controller.signal.aborted) return;
      const steps = setupSteps(response);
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
          const response = await fetchEnabledConnectors();
          if (controller.signal.aborted || version !== refreshVersion.current) return false;
          const list = acceptList(response, version);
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
      setDraft(current => current === draft ? { ...draft, error: connectorErrorText(err, draft.values, schema) } : current);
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
        setEdit(current => current === submitted ? { ...submitted, error: connectorErrorText(err, submitted.values, schema) } : current);
        // A failed save can pause the connector. Refresh the card even when a
        // new draft or a submitted secret prevents showing the response text.
        refresh();
      } else {
        const message = action === "disable" ? "Could not disable" : "Could not retry";
        setActionErrors(previous => new Map(previous).set(id, message));
      }
    });
  };

  const incomplete = (conn: EnabledConnector) =>
    !savedIds.has(conn.id) && conn.health.status === "disconnected" && conn.deviceCount === 0
    && !Object.values(conn.config).some(value => value && value !== PASSWORD_MASK);
  const visible = enabled.filter(conn => {
    if (conn.id === setupConnectorId) return false;
    const type = available.find(item => item.metadata.id === conn.connectorType);
    return !type?.metadata.requiresSetup || !incomplete(conn);
  });

  return {
    available, enabled, loading, refresh, refreshFailed,
    wizard: { session: setup, error: setupError, type: setupType, start: startSetup, finish: finishSetup },
    enable: {
      draft, awaitingList, demoPairedType,
      open: handleEnableClick,
      close: () => setDraft(null),
      change: (values: Record<string, unknown>) => {
        if (draft) setDraft({ ...draft, values, error: undefined });
      },
      simulatePairing: setDemoPairedType,
      submit: handleEnableSubmit,
    },
    instances: {
      visible, incomplete, pending, actionErrors, edit,
      beginEdit: (conn: EnabledConnector) => {
        const baseline = { ...conn.config };
        setEdit({ id: conn.id, baseline, values: baseline });
      },
      cancelEdit: () => setEdit(null),
      change: (values: Record<string, unknown>) => {
        if (edit) setEdit({ ...edit, values, error: undefined });
      },
      run: handleInstanceAction,
    },
  };
}

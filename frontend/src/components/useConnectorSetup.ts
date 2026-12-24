import { useCallback, useEffect, useRef, useState } from "react";
import {
  executeConnectorSetupStep, fetchEnabledConnectors, patchConnectorConfig, retryConnector,
} from "../lib/api-client";

type Config = Record<string, unknown>;
type Phase = "ready" | "checking" | "expired" | "saving" | "saveFailed" | "connecting" | "connectionFailed";

interface Step {
  id: string;
  fields?: { id: string }[];
}

const PAIRING_WINDOW_MS = 30_000;
const NEXT_CHECK_MS = 3_000;

/** Only a settled request can schedule the next check. The clock also bounds a stalled request. */
function watchButton(
  id: string, params: Config, session: AbortSignal,
  progress: (seconds: number) => void,
  expire: () => void,
  paired: (data: Config) => void,
) {
  const attempt = new AbortController();
  const { signal } = attempt;
  const started = performance.now();
  let next: ReturnType<typeof setTimeout> | undefined;
  const deadline = setTimeout(timeout, PAIRING_WINDOW_MS);
  const clock = setInterval(() => {
    if (current()) progress(Math.floor((performance.now() - started) / 1000));
  }, 1000);

  function stop() {
    clearTimeout(next);
    clearTimeout(deadline);
    clearInterval(clock);
    session.removeEventListener("abort", stop);
    attempt.abort();
  }

  function timeout() {
    stop();
    expire();
  }

  function current() {
    if (signal.aborted) return false;
    if (performance.now() - started < PAIRING_WINDOW_MS) return true;
    timeout();
    return false;
  }

  async function check() {
    if (!current()) return;
    // A transient network error or an unpressed button can both be retried within this window.
    const result = await executeConnectorSetupStep(id, "press-button", params, signal).catch(() => null);
    if (!current()) return;
    if (result?.complete === true && result.success !== false) {
      stop();
      paired((result.data ?? {}) as Config);
    } else {
      next = setTimeout(check, NEXT_CHECK_MS);
    }
  }

  session.addEventListener("abort", stop);
  // StrictMode may tear down the first effect before the wizard is actually active.
  void Promise.resolve().then(check);
  return stop;
}

export function useConnectorSetup(
  connectorId: string, steps: Step[], signal: AbortSignal,
  onSaved: () => void, onFinish: (discard: boolean, confirmed?: Record<string, unknown>[]) => void,
) {
  const [currentStepIdx, setCurrentStepIdx] = useState(0);
  const [stepParams, setStepParams] = useState<Config>({});
  const [accumulatedConfig, setAccumulatedConfig] = useState<Config>({});
  const [phase, setPhase] = useState<Phase>("ready");
  const [message, setMessage] = useState("");
  const [pollSeconds, setPollSeconds] = useState(0);
  const saved = useRef(false);
  const step = steps[currentStepIdx];
  const isButtonPressStep = step?.id === "press-button";
  const polling = isButtonPressStep && phase === "ready";

  const connect = useCallback(async () => {
    if (signal.aborted) return;
    setPhase("connecting");
    setMessage("Configuration saved. Checking the connection…");
    let confirmed: Record<string, unknown>[] | undefined;
    try {
      const result = await retryConnector(connectorId);
      // Retry can acknowledge the request even if the connector failed to connect.
      if (!signal.aborted && result.success === true) {
        const list = await fetchEnabledConnectors();
        const instance = list.find(row => row.id === connectorId);
        if ((instance?.health as { status?: string } | undefined)?.status === "connected") confirmed = list;
      }
    } catch {
      // Keep the saved configuration available even if health could not be read.
    }
    if (signal.aborted) return;
    if (confirmed) onFinish(false, confirmed);
    else {
      setPhase("connectionFailed");
      setMessage("Configuration saved. Could not confirm the connection. Retry the connection or close setup.");
    }
  }, [connectorId, onFinish, signal]);

  const save = useCallback(async (config: Config) => {
    if (signal.aborted) return;
    setAccumulatedConfig(config);
    setPhase("saving");
    setMessage("Paired. Saving configuration…");
    const result = await patchConnectorConfig(connectorId, config).catch(() => null);
    if (signal.aborted) return;
    if (result?.success !== true) {
      setPhase("saveFailed");
      setMessage("Paired. Could not confirm the configuration was saved. Retry saving without pairing again.");
      return;
    }
    saved.current = true;
    onSaved();
    await connect();
  }, [connect, connectorId, onSaved, signal]);

  useEffect(() => {
    if (!polling || signal.aborted) return;
    return watchButton(connectorId, { ...accumulatedConfig, ...stepParams }, signal, setPollSeconds, () => {
      setPhase("expired");
      setMessage("Pairing timed out. Press the bridge button and click Retry.");
    }, data => { void save({ ...accumulatedConfig, ...data }); });
  }, [polling, connectorId, accumulatedConfig, stepParams, signal, save]);

  async function executeStep() {
    if (!step || signal.aborted) return;
    if (phase === "connectionFailed") return connect();
    if (phase === "saveFailed") return save(accumulatedConfig);
    if (phase === "expired") {
      setMessage("");
      setPollSeconds(0);
      setPhase("ready");
      return;
    }
    if (phase !== "ready" || isButtonPressStep) return;
    setPhase("checking");
    setMessage("");
    try {
      const result = await executeConnectorSetupStep(connectorId, step.id, { ...accumulatedConfig, ...stepParams });
      if (signal.aborted) return;
      const config = { ...accumulatedConfig, ...(result.data as Config | undefined) };
      if (result.complete === true && result.success !== false) return save(config);
      setMessage(String(result.message || ""));
      const next = steps[currentStepIdx + 1];
      if (result.success === true && next) {
        const prefilled: Config = {};
        for (const field of next.fields ?? []) {
          if (config[field.id] !== undefined) prefilled[field.id] = config[field.id];
        }
        setAccumulatedConfig(config);
        setStepParams(prefilled);
        setCurrentStepIdx(currentStepIdx + 1);
      }
    } catch (err) {
      if (signal.aborted) return;
      setMessage(err instanceof Error ? err.message : "Step failed");
    }
    setPhase("ready");
  }

  const close = () => { if (!signal.aborted) onFinish(!saved.current); };
  return {
    currentStepIdx, stepParams, setStepParams, accumulatedConfig, message, phase, close,
    isButtonPressStep, polling, pollSeconds, executeStep,
  };
}

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { sendAction } from "../lib/api-client";
import { useDeviceStore, type Device } from "../store/device-store";

type Command =
  | [action: "toggle", preview?: { on: boolean }]
  | [action: "brightness", params: { brightness: number }]
  | [action: "color", params: { hue: number; saturation: number }]
  | [action: "rename", params: { name: string }]
  | [action: "delete", params: Record<string, never>];
type Action = Command[0];
const controlLabels: Record<string, string> = { on: "on/off", ct: "color temperature" };
type Attempt = {
  deviceId: string;
  action: Action;
  status: "pending" | "confirmed" | "failed";
  preview?: { observation: Device["state"]; values: Device["state"] };
};

/** Foreground controls own their pending actions and feedback per device. */
export function useDeviceActions() {
  const latest = useRef(new Map<string, Attempt>());
  const [attempts, setAttempts] = useState(new Map<string, Attempt>());

  useLayoutEffect(() => () => { latest.current.clear(); }, []);

  const forget = useCallback((id: string) => {
    for (const [key, attempt] of latest.current) {
      if (attempt.deviceId === id) latest.current.delete(key);
    }
    setAttempts(new Map(latest.current));
  }, []);

  async function send(deviceId: string, ...[action, params]: Command) {
    const key = action + ":" + deviceId;
    const previous = latest.current.get(key);
    // A slider or palette can supply a new value before the first reply.
    if (previous?.status === "pending" && action !== "brightness" && action !== "color") return false;
    const attempt: Attempt = { deviceId, action, status: "pending" };
    if ((action === "toggle" || action === "color") && params) {
      const observation = useDeviceStore.getState().devices[deviceId]?.state;
      if (observation) attempt.preview = { observation, values: params };
    }
    latest.current.set(key, attempt);
    setAttempts(new Map(latest.current));

    let success = false;
    try {
      const result = action === "toggle"
        ? await sendAction(deviceId, action)
        : await sendAction(deviceId, action, params);
      success = result.success === true;
    } catch {
      // A lost reply leaves the physical outcome uncertain. Never resend here.
    }
    if (latest.current.get(key) !== attempt) return false;
    if (!success) latest.current.set(key, { deviceId, action, status: "failed" });
    else if (attempt.preview) latest.current.set(key, { ...attempt, status: "confirmed" });
    else latest.current.delete(key);
    setAttempts(new Map(latest.current));
    return success;
  }

  function pending(deviceId: string, action: Action) {
    return attempts.get(action + ":" + deviceId)?.status === "pending";
  }

  function feedback(deviceId: string) {
    const failed = [...attempts.values()].filter(a => a.deviceId === deviceId && a.status === "failed");
    if (!failed.length) return null;
    return (
      <p role="alert" className="text-xs text-[#F59E0B]">
        Could not confirm {failed.map(a => a.action).join(", ")}. Check the device before trying again.
      </p>
    );
  }

  function stateFor(device: Device) {
    // Never put speculative state in the shared device store. Each control
    // previews only its own fields until the next observation or a rejection.
    const toggle = attempts.get("toggle:" + device.id)?.preview;
    const color = attempts.get("color:" + device.id)?.preview;
    if (!toggle && !color) return device.state;
    return {
      ...device.state,
      ...(toggle?.observation === device.state && toggle.values),
      ...(color?.observation === device.state && color.values),
    };
  }

  function previewNotice(device: Device, controls: string[]) {
    // A local preview can be followed by a server echo of the requested
    // value. Ignore unrelated fields such as actionType that may persist
    // long after a connector has reported all the displayed values.
    const fields = new Set(controls.filter(key => device.stateProvenance?.[key]?.origin === "optimistic"));
    for (const action of ["toggle", "color"]) {
      const preview = attempts.get(action + ":" + device.id)?.preview;
      if (preview?.observation === device.state) {
        for (const key of controls) if (Object.hasOwn(preview.values, key)) fields.add(key);
      }
    }
    return fields.size ? (
      <p className="break-words text-xs text-amber-200">
        Unconfirmed preview · {[...fields].map(field => controlLabels[field] ?? field).join(", ")}
      </p>
    ) : null;
  }

  return { send, pending, feedback, stateFor, previewNotice, forget };
}

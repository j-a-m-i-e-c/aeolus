import { useTabDevices } from "../../tabs/use-tab-devices";
import { useLayoutEffect, useState } from "react";
import { useDeviceStore } from "../../../store/device-store";
import { useDeviceActions } from "../../../hooks/useDeviceActions";

export function useHueLights(onRemoved: (id: string) => void) {
  const devices = useTabDevices();
  const actions = useDeviceActions();
  const { forget } = actions;
  const [rowVersions, setRowVersions] = useState(new Map<string, number>());

  // A bridge can reuse an ID. Catch removals even if the next light arrives
  // in the same React batch. Discard pending replies, drafts and slider gestures.
  useLayoutEffect(() => useDeviceStore.subscribe(({ devices: next }, { devices: previous }) => {
    if (next === previous) return;
    for (const light of Object.values(previous)) {
      if (light.integration !== "hue" || light.type !== "light") continue;
      const replacement = next[light.id];
      if (replacement?.integration === "hue" && replacement.type === "light"
        && replacement.connectorInstanceId === light.connectorInstanceId) continue;
      forget(light.id);
      setRowVersions(rows => new Map(rows).set(light.id, (rows.get(light.id) ?? 0) + 1));
      onRemoved(light.id);
    }
  }), [forget, onRemoved]);

  const lights = Object.values(devices).filter(d => d.integration === "hue" && d.type === "light");
  return { lights, actions, rowVersions };
}

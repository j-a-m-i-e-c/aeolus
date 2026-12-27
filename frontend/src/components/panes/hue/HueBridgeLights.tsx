import { useCallback, useState } from "react";
import { useDeviceStore } from "../../../store/device-store";
import { SearchLightsButton } from "./SearchLightsButton";
import { FirmwareUpdateBanner } from "./FirmwareUpdateBanner";
import { useHueLights } from "./useHueLights";

interface Props {
  connectorId: string;
  includeLegacy: boolean;
  health: { updatesAvailable?: boolean; updateType?: "bridge" | "lights" | "both" };
}

export default function HueBridgeLights({ connectorId, includeLegacy, health }: Props) {
  const [rename, setRename] = useState<{ id: string; value: string } | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const { lights, actions, rowVersions } = useHueLights(useCallback((id: string) => {
    setRename(current => current?.id === id ? null : current);
    setDeletingId(current => current === id ? null : current);
  }, []));

  // Older records have no instance ID. Show those only when there is one Hue bridge.
  const owned = lights.filter(light => light.connectorInstanceId === connectorId
    || (includeLegacy && !light.connectorInstanceId));

  async function handleRename() {
    const name = rename?.value.trim();
    if (!rename || !name) return;
    const { id } = rename;
    const previousName = useDeviceStore.getState().devices[id]?.name;
    if (!await actions.send(id, "rename", { name })) return;
    const store = useDeviceStore.getState();
    const device = store.devices[id];
    if (device && device.name === previousName) {
      store.setDevices({ ...store.devices, [id]: { ...device, name } });
    }
    setRename(current => current === rename ? null : current);
  }

  async function handleDelete(id: string) {
    if (!await actions.send(id, "delete", {})) return;
    useDeviceStore.getState().removeDevice(id);
    setDeletingId(current => current === id ? null : current);
  }

  return (
    <section aria-label="Hue bridge lights" className="space-y-3 border-t border-[#2A3441] pt-3 text-xs text-secondary">
      <FirmwareUpdateBanner updatesAvailable={health.updatesAvailable ?? false} updateType={health.updateType} />
      <h3 className="font-medium text-[#E6EDF3]">Manage bridge lights</h3>
      <p>Changes apply to the bridge and every tab using these lights.</p>
      <SearchLightsButton connectorId={connectorId} />
      <ul className="max-h-64 divide-y divide-[#2A3441] overflow-auto">
        {owned.map(light => {
          const busy = actions.pending(light.id, "delete") || actions.pending(light.id, "rename");
          return (
            <li key={`${rowVersions.get(light.id) ?? 0}:${light.id}`} className="space-y-2 py-2">
              {rename?.id === light.id ? (
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    aria-label="Light name"
                    value={rename.value}
                    onChange={e => setRename({ id: light.id, value: e.target.value })}
                    onKeyDown={e => {
                      if (e.key === "Enter" && !busy) void handleRename();
                      if (e.key === "Escape") setRename(null);
                    }}
                    autoFocus
                    className="min-w-0 flex-1 rounded border border-[#30363D] bg-background px-2 py-1.5 text-[#E6EDF3]"
                  />
                  <button disabled={busy || !rename.value.trim()} onClick={() => void handleRename()} className="py-1.5 text-primary disabled:opacity-50">Save name</button>
                  <button onClick={() => setRename(null)} className="py-1.5">Cancel rename</button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-3">
                  <div className="min-w-0 flex-1 break-words">
                    <span className="block text-[#E6EDF3]">{light.name}</span>
                    <span className="text-[10px]">{light.id}</span>
                  </div>
                  <button title="Rename" disabled={busy} onClick={() => {
                    setDeletingId(null);
                    setRename({ id: light.id, value: light.name });
                  }} className="py-1.5 text-primary disabled:opacity-50">Rename</button>
                  <button title="Remove from bridge" disabled={busy} onClick={() => {
                    setRename(null);
                    setDeletingId(light.id);
                  }} className="py-1.5 text-red-300 disabled:opacity-50">Remove from bridge</button>
                </div>
              )}
              {deletingId === light.id && (
                <div className="space-y-1 rounded-lg border border-red-500/30 bg-red-500/5 p-2">
                  <p>Remove <strong>{light.name}</strong> from this bridge? You’ll need to pair it again before using it.</p>
                  <button disabled={busy} onClick={() => void handleDelete(light.id)} className="mr-3 rounded bg-red-700 px-3 py-1.5 text-white disabled:opacity-50">Remove</button>
                  <button onClick={() => setDeletingId(null)} className="py-1.5">Cancel</button>
                </div>
              )}
              {actions.feedback(light.id)}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

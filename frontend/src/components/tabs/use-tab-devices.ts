import { useMemo } from "react";
import { useDeviceStore } from "../../store/device-store";
import { useTabView } from "./tab-view";

export function useTabDevices() {
  const devices = useDeviceStore(s => s.devices);
  const ids = useTabView()?.resources?.deviceIds;
  return useMemo(() => {
    if (!ids) return devices;
    return Object.fromEntries(ids.filter(id => Object.hasOwn(devices, id)).map(id => [id, devices[id]]));
  }, [devices, ids]);
}

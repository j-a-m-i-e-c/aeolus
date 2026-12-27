import { useTabDevices } from "./tabs/use-tab-devices";
// frontend/src/components/SensorPanel.tsx — Live sensor data display

import { RemoteReading } from "./RemoteReading";
import { ReportAge } from "./ReportAge";
import { useDeviceStore } from "../store/device-store";
import { Sparkline } from "./Sparkline";

export function SensorPanel() {
  const devices = useTabDevices();
  const deviceHistory = useDeviceStore((s) => s.deviceHistory);
  const sensors = Object.values(devices).filter((d) => d.type === "sensor");

  if (sensors.length === 0) return null;

  return (
    <div className="bg-surface border border-[#2A3441] rounded-xl p-4">
      <h2 className="text-sm font-semibold text-[#9AA6B2] uppercase tracking-wider mb-3">
        {sensors.some(sensor => sensor.integration === "aeolus-remote") ? "Sensors" : "Live Sensors"}
      </h2>
      <div className="space-y-2">
        {sensors.map((sensor) => sensor.integration === "aeolus-remote" ? (
          <div key={sensor.id} className="space-y-1.5 border-b border-[#2A3441] py-2 last:border-0">
            <h3 className="truncate text-sm font-medium text-[#E6EDF3]">{sensor.name}</h3>
            <ReportAge device={sensor} />
            <RemoteReading device={sensor} />
          </div>
        ) : (
          <div key={sensor.id} className="flex items-center justify-between py-1.5 border-b border-[#2A3441] last:border-0">
            <div className="min-w-0">
              <span className="text-sm text-[#E6EDF3]">{sensor.name}</span>
              <ReportAge device={sensor} />
            </div>
            <div className="flex items-center gap-3">
              <Sparkline values={deviceHistory[sensor.id] || []} />
              {Object.entries(sensor.state).map(([key, value]) => (
                <span key={key} className="font-mono text-sm text-accent">
                  {String(value)}
                </span>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// frontend/src/components/SystemHealth.tsx — System health display

import { useDeviceStore, type HealthStatus } from "../store/device-store";
import { Activity, Cpu, Zap } from "lucide-react";

export function HealthUnavailable({ health, mqttOnly = false }: { health: HealthStatus | null; mqttOnly?: boolean }) {
  return (
    <div role="status" className="text-xs text-amber-200">
      <p>{mqttOnly ? "MQTT status unavailable" : "System health unavailable"}</p>
      {health && (
        <p>
          Last sample <time dateTime={health.timestamp}>{new Date(health.timestamp).toLocaleString()}</time>
          {" "}· MQTT was {health.mqtt}
        </p>
      )}
    </div>
  );
}

export function SystemHealth() {
  const health = useDeviceStore((s) => s.health);
  const unavailable = useDeviceStore((s) => s.healthUnavailable);
  if (!health) return unavailable ? <HealthUnavailable health={null} /> : null;

  const formatUptime = (seconds: number) => {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
  };

  return (
    <div className="bg-surface border border-[#2A3441] rounded-xl p-4">
      <h2 className="text-sm font-semibold text-[#9AA6B2] uppercase tracking-wider mb-3">
        System Health
      </h2>
      {unavailable && <HealthUnavailable health={health} />}
      <div className="grid grid-cols-3 gap-4">
        <div className="flex items-center gap-2">
          <Cpu size={14} className="text-primary" />
          <div>
            <div className="text-lg font-semibold text-[#E6EDF3]">{health.deviceCount}</div>
            <div className="text-[10px] text-[#6B7785] uppercase">Devices</div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Zap size={14} className="text-accent" />
          <div>
            <div className="text-lg font-semibold text-[#E6EDF3]">{health.ruleCount}</div>
            <div className="text-[10px] text-[#6B7785] uppercase">Rules</div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Activity size={14} className={unavailable ? "text-amber-200" : "text-[#22C55E]"} />
          <div>
            <div className="text-lg font-semibold text-[#E6EDF3]">{formatUptime(health.uptime)}</div>
            <div className="text-[10px] text-[#6B7785] uppercase">Uptime</div>
          </div>
        </div>
      </div>
    </div>
  );
}

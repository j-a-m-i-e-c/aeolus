// frontend/src/components/DeviceDetail.tsx — Expanded device detail view

import { MqttCommandPreview } from "./MqttCommandPreview";
import { DeviceReporting } from "./DeviceReporting";
import { RemoteReading } from "./RemoteReading";
import { m as motion } from "framer-motion";
import { X, Lightbulb, Thermometer, ToggleLeft, Wind, Clock } from "lucide-react";
import { useDeviceActions } from "../hooks/useDeviceActions";
import { useDeviceStore, type FieldProvenance } from "../store/device-store";

const TYPE_ICONS = {
  light: Lightbulb,
  sensor: Thermometer,
  switch: ToggleLeft,
  climate: Wind,
};

const originLabels = {
  mqtt: "MQTT report",
  connector: "Connector report",
  retained: "Retained MQTT message",
  optimistic: "Optimistic update · unconfirmed",
  derived: "Derived value",
};

function localTime(value?: number) {
  return value && value > 0 && value <= 8.64e15 ? new Date(value).toLocaleString() : "unknown";
}

function FieldOrigin({ info }: { info?: FieldProvenance }) {
  if (!info || !Object.hasOwn(originLabels, info.origin)) {
    return <p className="text-xs text-secondary">Origin and time unknown</p>;
  }
  const local = info.origin === "optimistic" || info.origin === "derived";
  return (
    <div className="text-xs text-secondary">
      <p className={info.origin === "optimistic" || info.origin === "retained" ? "text-amber-200" : undefined}>
        {originLabels[info.origin]}
      </p>
      <p>{local ? "Updated" : "Received"} {localTime(info.receivedAt)}</p>
      {(!local || info.sourceAt !== undefined) && <p>Source time {localTime(info.sourceAt)}</p>}
    </div>
  );
}

interface DeviceDetailProps {
  readOnly?: boolean;
  deviceId: string;
  onClose: () => void;
}

export function DeviceDetail({ deviceId, onClose, readOnly = false }: DeviceDetailProps) {
  const actions = useDeviceActions();
  const device = useDeviceStore((s) => s.devices[deviceId]);

  if (!device) return null;

  const Icon = TYPE_ICONS[device.type] || ToggleLeft;
  const isOn = device.state.on === true;
  const showToggle = device.type === "light" || device.type === "switch";
  const showBrightness = device.type === "light" && device.capabilities.includes("brightness");

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm"
      onClick={onClose}
    >
      <motion.div
        role="dialog"
        aria-modal="true"
        aria-label={device.name}
        onKeyDown={event => { if (event.key === "Escape") onClose(); }}
        initial={{ scale: 0.95, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        exit={{ scale: 0.95, opacity: 0 }}
        transition={{ duration: 0.2 }}
        className="max-h-[90vh] overflow-y-auto bg-surface border border-[#2A3441] rounded-2xl p-6 w-full max-w-md shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between mb-6">
          <div className="flex items-center gap-3">
            <div className={`p-2.5 rounded-xl ${isOn ? "bg-primary/20" : "bg-elevated"}`}>
              <Icon size={24} className={isOn ? "text-primary" : "text-[#6B7785]"} />
            </div>
            <div>
              <h2 className="text-lg font-semibold text-[#E6EDF3]">{device.name}</h2>
              <span className="text-xs text-[#6B7785] uppercase tracking-wider">{device.type} · {device.integration}</span>
            </div>
          </div>
          <button autoFocus aria-label="Close device details" onClick={onClose} className="text-[#6B7785] hover:text-[#E6EDF3] transition-colors">
            <X size={20} />
          </button>
        </div>

        <DeviceReporting device={device} />

        {device.integration === "aeolus-remote" ? <RemoteReading device={device} /> : <>
        {/* State */}
        <div className="bg-background rounded-xl p-4 mb-4">
          <h3 className="text-xs font-semibold text-[#6B7785] uppercase tracking-wider mb-3">Current State</h3>
          <dl className="divide-y divide-[#2A3441]">
            {Object.entries(device.state).map(([key, value]) => (
              <div key={key} className="grid grid-cols-2 gap-x-2 gap-y-1 py-2 first:pt-0 last:pb-0">
                <dt className="break-words text-sm text-[#9AA6B2]">{key}</dt>
                <dd className="break-words text-right text-sm font-mono text-accent">{String(value)}</dd>
                <dd className="col-span-2">
                  <FieldOrigin info={device.stateProvenance?.[key]} />
                </dd>
              </div>
            ))}
          </dl>
        </div>

        {/* Capabilities */}
        <div className="bg-background rounded-xl p-4 mb-4">
          <h3 className="text-xs font-semibold text-[#6B7785] uppercase tracking-wider mb-3">Capabilities</h3>
          <div className="flex flex-wrap gap-2">
            {device.capabilities.map((cap) => (
              <span key={cap} className="text-xs bg-elevated px-2 py-1 rounded text-[#9AA6B2] border border-[#2A3441]">
                {cap}
              </span>
            ))}
          </div>
        </div>

        {device.integration === "mqtt" && (
          <MqttCommandPreview key={device.id} deviceId={device.id} />
        )}

        {/* Controls */}
        {!readOnly && (showToggle || showBrightness) && (
          <div className="bg-background rounded-xl p-4 mb-4">
            <h3 className="text-xs font-semibold text-[#6B7785] uppercase tracking-wider mb-3">Controls</h3>
            <div className="space-y-3">
              {showToggle && (
                <button
                  disabled={actions.pending(device.id, "toggle")}
                  onClick={() => { void actions.send(device.id, "toggle"); }}
                  className={`w-full py-2.5 rounded-lg text-sm font-medium transition-all duration-200 ${
                    isOn
                      ? "bg-primary/20 text-primary border border-primary/30 hover:bg-primary/30"
                      : "bg-elevated text-[#9AA6B2] border border-[#2A3441] hover:text-[#E6EDF3]"
                  }`}
                >
                  {isOn ? "Turn Off" : "Turn On"}
                </button>
              )}
              {showBrightness && (
                <div>
                  <label className="text-xs text-[#6B7785] mb-1 block">Brightness</label>
                  <input
                    type="range"
                    min="0"
                    max="100"
                    value={Number(device.state.brightness ?? 100)}
                    onChange={(e) => { void actions.send(device.id, "brightness", { brightness: Number(e.target.value) }); }}
                    className="w-full accent-primary"
                  />
                </div>
              )}
              {actions.feedback(device.id)}
            </div>
          </div>
        )}

        {/* Metadata */}
        <div className="flex items-center gap-2 text-xs text-[#6B7785]">
          <Clock size={12} />
          Last registry update {localTime(device.lastSeen)}
        </div>
        </>}
      </motion.div>
    </motion.div>
  );
}

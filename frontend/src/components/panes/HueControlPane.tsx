// frontend/src/components/panes/HueControlPane.tsx — Hue light control pane (capability-driven)

import { useState, useCallback, useRef } from "react";
import { m as motion, AnimatePresence } from "framer-motion";
import { Lightbulb, Sun, Palette } from "lucide-react";
import type { PaneConfig } from "../../types/dashboard";
import { useAuthStore } from "../../store/auth-store";
import { ReportAge } from "../ReportAge";
import { ColorTempSlider } from "./hue/ColorTempSlider";
import { useHueLights } from "./hue/useHueLights";

const COLOR_SWATCHES = [
  { label: "Red", hue: 0, sat: 254 },
  { label: "Orange", hue: 5000, sat: 254 },
  { label: "Yellow", hue: 10000, sat: 254 },
  { label: "Green", hue: 21845, sat: 254 },
  { label: "Cyan", hue: 32768, sat: 254 },
  { label: "Blue", hue: 43690, sat: 254 },
  { label: "Purple", hue: 49000, sat: 254 },
  { label: "Pink", hue: 56000, sat: 200 },
  { label: "Warm White", hue: 8000, sat: 120 },
  { label: "Cool White", hue: 34000, sat: 50 },
];

function hueToHsl(h: number, s: number, b: number): string {
  const hDeg = Math.round((h / 65535) * 360);
  const sPct = Math.round((s / 254) * 100);
  const lPct = Math.round((b / 100) * 50); // b is canonical brightness 0–100
  return `hsl(${hDeg}, ${sPct}%, ${Math.max(lPct, 10)}%)`;
}

function getTypeBadge(capabilities: string[]): { label: string; color: string } {
  if (capabilities.includes("color")) {
    return { label: "Color", color: "bg-[#8B5CF6]/20 text-[#8B5CF6]" };
  }
  if (capabilities.includes("color-temperature")) {
    return { label: "Tunable", color: "bg-[#F59E0B]/20 text-[#F59E0B]" };
  }
  if (capabilities.includes("brightness")) {
    return { label: "Dimmable", color: "bg-[#3B82F6]/20 text-[#3B82F6]" };
  }
  return { label: "On/Off", color: "bg-[#6B7785]/20 text-[#6B7785]" };
}

interface Props {
  config: PaneConfig;
}

export function HueControlPane({ config: _config }: Props) {
  const isAdmin = useAuthStore(s => s.user?.role === "admin");
  const [colorPickerOpen, setColorPickerOpen] = useState<string | null>(null);
  const { lights: hueLights, actions, rowVersions } = useHueLights(useCallback((id: string) => {
    setColorPickerOpen(current => current === id ? null : current);
  }, []));

  if (hueLights.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-12 text-[#6B7785]">
        <Lightbulb size={32} className="mb-3 opacity-40" />
        <p className="text-sm">No Hue lights found.</p>
        {isAdmin && <p className="text-xs mt-1">Open Connectors to set up Hue or search for lights.</p>}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {isAdmin && <p className="text-xs text-secondary">Manage bridge lights in Connectors → Hue.</p>}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {hueLights.map((light) => {
          const state = actions.stateFor(light);
          const isOn = Boolean(state.on);
          const brightness = Number(light.state.brightness ?? 100);
          const reachable = light.state.reachable !== false && light.state.online !== false;
          const hueVal = Number(state.hue ?? 0);
          const satVal = Number(state.saturation ?? 0);
          const capabilities = (light.capabilities ?? []) as string[];
          const controls = ["on"];
          if (capabilities.includes("brightness")) controls.push("brightness");
          if (capabilities.includes("color-temperature")) controls.push("ct");
          if (capabilities.includes("color")) controls.push("hue", "saturation");
          const badge = getTypeBadge(capabilities);
          const modelId = (light.state.modelId as string) ?? "";
          const manufacturer = (light.state.manufacturer as string) ?? "";

          return (
            <div
              key={`${rowVersions.get(light.id) ?? 0}:${light.id}`}
              className={`bg-surface border border-[#2A3441] rounded-xl p-4 space-y-3 transition-opacity ${
                !reachable ? "opacity-50 pointer-events-none" : ""
              }`}
            >
              {/* Header */}
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 min-w-0">
                  <Lightbulb size={16} className={isOn ? "text-[#F59E0B]" : "text-[#6B7785]"} />
                  <div className="min-w-0">
                    <span className="text-sm font-medium text-[#E6EDF3] block truncate">{light.name}</span>
                    {(modelId || manufacturer) && (
                      <span className="text-[10px] text-[#6B7785] block truncate">
                        {manufacturer}{manufacturer && modelId ? " · " : ""}{modelId}
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <span className={`text-[10px] px-1.5 py-0.5 rounded ${badge.color}`}>
                    {badge.label}
                  </span>
                  <span
                    className={`text-[10px] px-1.5 py-0.5 rounded ${
                      reachable
                        ? "bg-[#22C55E]/20 text-[#22C55E]"
                        : "bg-[#EF4444]/20 text-[#EF4444]"
                    }`}
                  >
                    {reachable ? "online" : "offline"}
                  </span>
                </div>
              </div>

              <ReportAge device={light} />

              {/* Toggle — always shown */}
              <button
                disabled={actions.pending(light.id, "toggle")}
                onClick={() => { void actions.send(light.id, "toggle", { on: !isOn }); }}
                className={`w-full py-2 rounded-lg text-xs font-medium transition-all duration-200 ${
                  isOn
                    ? "bg-[#F59E0B]/20 text-[#F59E0B] border border-[#F59E0B]/30"
                    : "bg-elevated text-[#6B7785] border border-[#2A3441] hover:text-[#9AA6B2]"
                }`}
              >
                {isOn ? "Turn Off" : "Turn On"}
              </button>

              {/* Brightness — if capability present */}
              {capabilities.includes("brightness") && (
                <BrightnessSlider
                  key={reachable ? "online" : "offline"}
                  brightness={brightness}
                  disabled={!reachable}
                  onCommit={(value) => { void actions.send(light.id, "brightness", { brightness: value }); }}
                />
              )}

              {/* Color Temperature — if capability present */}
              {capabilities.includes("color-temperature") && (
                <ColorTempSlider
                  deviceId={light.id}
                  currentCt={Number(light.state.ct ?? 300)}
                  ctMin={Number(light.state.ctMin ?? 153)}
                  ctMax={Number(light.state.ctMax ?? 500)}
                  disabled={!reachable}
                />
              )}

              {/* Color picker — if capability present */}
              {capabilities.includes("color") && (
                <div className="relative">
                  <button
                    onClick={() =>
                      setColorPickerOpen(colorPickerOpen === light.id ? null : light.id)
                    }
                    className="flex items-center gap-1.5 text-[10px] text-[#6B7785] hover:text-[#9AA6B2] transition-colors"
                  >
                    <div
                      className="w-3 h-3 rounded-full border border-[#2A3441]"
                      style={{ backgroundColor: hueToHsl(hueVal, satVal, brightness) }}
                    />
                    <Palette size={10} />
                    Colour
                  </button>
                  <AnimatePresence>
                    {colorPickerOpen === light.id && (
                      <motion.div
                        initial={{ opacity: 0, y: -4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -4 }}
                        className="absolute z-10 mt-1 left-0 bg-elevated border border-[#2A3441] rounded-lg p-2 shadow-lg"
                      >
                        <div className="grid grid-cols-5 gap-1.5">
                          {COLOR_SWATCHES.map((swatch) => (
                            <button
                              key={swatch.label}
                              onClick={() => {
                                void actions.send(light.id, "color", { hue: swatch.hue, saturation: swatch.sat });
                                setColorPickerOpen(null);
                              }}
                              className="w-7 h-7 rounded-full border border-[#2A3441] hover:scale-110 transition-transform"
                              style={{ backgroundColor: hueToHsl(swatch.hue, swatch.sat, 200) }}
                              title={swatch.label}
                            />
                          ))}
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              )}
              {actions.previewNotice(light, controls)}
              {actions.feedback(light.id)}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function BrightnessSlider({ brightness, disabled, onCommit }: {
  brightness: number;
  disabled: boolean;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState<number | null>(null);
  const changed = useRef(false);

  function discard() {
    changed.current = false;
    setDraft(null);
  }

  function commit() {
    // A touch gesture can also generate mouse events. Consume each edit once.
    if (!changed.current || disabled || draft === null) return;
    discard();
    // The connector converts this percentage to Hue units at the API boundary.
    onCommit(Math.round(Math.min(100, Math.max(0, draft))));
  }

  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <span className="text-[10px] text-[#6B7785] flex items-center gap-1">
          <Sun size={10} /> Brightness {draft !== null && <span className="text-amber-200">Preview</span>}
        </span>
        <span className="text-[10px] text-[#9AA6B2] font-mono">
          {Math.round(draft ?? brightness)}%
        </span>
      </div>
      <input
        type="range"
        aria-label="Brightness"
        min="1"
        max="100"
        value={draft ?? brightness}
        disabled={disabled}
        onChange={(e) => {
          changed.current = true;
          setDraft(Number(e.target.value));
        }}
        onMouseUp={commit}
        onTouchEnd={commit}
        onTouchCancel={discard}
        onBlur={discard}
        onKeyUp={(e) => {
          if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(e.key)) commit();
        }}
        className="w-full accent-[#F59E0B] h-1"
      />
    </div>
  );
}

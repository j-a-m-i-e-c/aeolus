// frontend/src/components/panes/hue/ColorTempSlider.tsx — Color temperature slider

import { useState, useLayoutEffect } from "react";
import { Thermometer } from "lucide-react";
import { sendAction } from "../../../lib/api-client";

interface Props {
  deviceId: string;
  currentCt: number;
  ctMin: number;
  ctMax: number;
  disabled?: boolean;
}

export function ColorTempSlider(props: Props) {
  // A different light or a disabled control must never inherit an unsent edit.
  return <TemperatureInput key={props.disabled ? "disabled" : "active:" + props.deviceId} {...props} />;
}

function TemperatureInput({ deviceId, currentCt, ctMin, ctMax, disabled }: Props) {
  const [localCt, setLocalCt] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);

  useLayoutEffect(() => {
    if (localCt === null || disabled) return;
    let current = true;
    async function submit() {
      let success = false;
      try {
        const result = await sendAction(deviceId, "color-temp", { ct: localCt });
        success = result.success === true;
      } catch {
        // The device may still apply the command after a lost response.
      }
      if (current) {
        setFailed(!success);
        setLocalCt(null);
      }
    }

    const timer = setTimeout(() => { void submit(); }, 300);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [deviceId, disabled, localCt]);

  const displayCt = localCt ?? currentCt;

  // Gradient from cool (blue-ish) to warm (orange-ish)
  const gradientStyle = {
    background: `linear-gradient(to right, #A6C8FF, #FFD580, #FF9F43)`,
  };

  return (
    <div className={disabled ? "opacity-50 pointer-events-none" : ""}>
      <div className="flex items-center justify-between mb-1">
        <span className="text-[10px] text-[#6B7785] flex items-center gap-1">
          <Thermometer size={10} /> Color Temp {localCt !== null && <span className="text-amber-200">Preview</span>}
        </span>
        <span className="text-[10px] text-[#9AA6B2] font-mono">
          {displayCt} mirek
        </span>
      </div>
      <div className="relative h-2 rounded-full overflow-hidden" style={gradientStyle}>
        <input
          type="range"
          min={ctMin}
          max={ctMax}
          value={displayCt}
          aria-label="Color temperature"
          onChange={(e) => { setFailed(false); setLocalCt(Number(e.target.value)); }}
          disabled={disabled}
          className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
        />
      </div>
      <div className="flex justify-between mt-0.5">
        <span className="text-[9px] text-[#6B7785]">Cool</span>
        <span className="text-[9px] text-[#6B7785]">Warm</span>
      </div>
      {failed && (
        <p role="alert" className="text-xs text-[#F59E0B]">
          Could not confirm color temperature. Check the device before trying again.
        </p>
      )}
    </div>
  );
}

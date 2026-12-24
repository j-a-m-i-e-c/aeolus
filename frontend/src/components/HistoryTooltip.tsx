import type { InspectionTooltip } from "../hooks/useChartInspection";

interface HistoryTooltipProps {
  reading: InspectionTooltip;
  pointerTime: string;
  decimals: number;
  width: number;
}

/** The chart's slider already announces the selected instant and values. */
export function HistoryTooltip({ reading, pointerTime, decimals, width }: HistoryTooltipProps) {
  const { x, y, values, time } = reading;
  const keyboard = y === undefined;
  const above = !keyboard && y > 52 + values.length * 16;
  // Keep the focus readout opposite its crosshair, even on a narrow chart.
  const side = x > width / 2 ? { left: 8 } : { right: 8 };
  return (
    <div
      aria-hidden="true"
      className="absolute pointer-events-none z-50 max-w-[calc(100%-1rem)] rounded-lg border border-[#2A3441] bg-[#1A2330] px-3 py-2 shadow-lg"
      style={{
        ...(keyboard ? side : { left: Math.max(0, Math.min(x + 12, width - 180)) }),
        top: keyboard ? 8 : above ? y - 10 : y + 10,
        transform: above ? "translateY(-100%)" : undefined,
      }}
    >
      <div className="text-xs font-mono text-[#B5C2D0]">{keyboard ? time : pointerTime}</div>
      {values.map(({ field, color, value }) => (
        <div key={field} className="flex items-center gap-2 text-xs">
          <span className="inline-block size-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />
          <span className="break-all text-[#B5C2D0]">{field}:</span>
          <span className="font-mono text-[#E6EDF3]">{keyboard ? String(value) : value.toFixed(decimals)}</span>
        </div>
      ))}
      {keyboard && <p className="mt-1 text-xs text-[#B5C2D0]">← → Move between readings</p>}
    </div>
  );
}

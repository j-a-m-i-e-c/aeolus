// frontend/src/components/TimeRangeSelector.tsx — Pill-button toggle for chart time range

import type { TimeRange } from "../store/metrics-history-store";
export type { TimeRange };

interface TimeRangeSelectorProps {
  value: TimeRange;
  onChange: (range: TimeRange) => void;
}

const TIME_RANGES: TimeRange[] = ["1h", "6h", "24h", "7d", "30d"];

export function TimeRangeSelector({ value, onChange }: TimeRangeSelectorProps) {
  return (
    <div role="group" aria-label="Metrics time range" className="flex flex-wrap items-center gap-1">
      {TIME_RANGES.map((range) => {
        const isActive = range === value;
        return (
          <button
            key={range}
            type="button"
            aria-pressed={isActive}
            onClick={() => onChange(range)}
            className="rounded-full px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#5CE1E6]"
            style={{
              backgroundColor: isActive ? "#3BA4FF" : "transparent",
              color: isActive ? "#0B0F14" : "#9AA6B2",
            }}
          >
            {range}
          </button>
        );
      })}
    </div>
  );
}

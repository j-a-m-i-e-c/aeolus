import { useLayoutEffect, useMemo, useState, type KeyboardEvent, type MouseEvent } from "react";

interface Series {
  field: string;
  color: string;
  points: { timestamp: number; value: number }[];
}

interface Reading {
  timestamp: number;
  values: { field: string; color: string; value: number }[];
}

export type InspectionTooltip = Reading & { x: number; y?: number; time: string };

interface InspectionOptions {
  label: string;
  mapX: (timestamp: number) => number;
  loading?: boolean;
  // Device history includes snapshots without any measurement. Hovering over
  // those gaps must not pick up values from another snapshot.
  snapshots?: { timestamp: number }[];
  fixedWindow?: boolean;
}

type Cursor = { timestamp: number } | { x: number; y: number };

// One stop per timestamp, regardless of the number of series or records.
// Preserve the first reading for a field within that instant, as on hover.
function indexReadings(series: Series[]) {
  const byTime = new Map<number, Reading>();
  for (const { field, color, points } of series) {
    for (const { timestamp, value } of points) {
      let reading = byTime.get(timestamp);
      if (!reading) {
        reading = { timestamp, values: [] };
        byTime.set(timestamp, reading);
      }
      if (!reading.values.some(v => v.field === field)) reading.values.push({ field, color, value });
    }
  }
  return [...byTime.values()].sort((a, b) => a.timestamp - b.timestamp);
}

export function useChartInspection(series: Series[], { label, mapX, loading, snapshots, fixedWindow }: InspectionOptions) {
  const readings = useMemo(() => indexReadings(series), [series]);
  const [cursor, setCursor] = useState<Cursor | null>(null);

  // Keep keyboard selection at the same timestamp as the window rolls.
  // Device hover positions expire with the snapshot or plotting area.
  useLayoutEffect(() => {
    if (!readings.length) setCursor(null);
    else if (snapshots) setCursor(current => current && "x" in current ? null : current);
  }, [readings, snapshots, mapX]);

  // A refresh can retain the plotted rows. Keep listening for exits while
  // inspection is hidden so a departed cursor cannot reopen the tooltip.
  const exits = {
    onBlur: () => setCursor(null),
    onMouseLeave: () => setCursor(current => current && "x" in current ? null : current),
  };
  if (!readings.length || loading) return { controls: exits, tooltip: null };
  const last = readings.length - 1;
  const pointer = cursor && "x" in cursor ? cursor : null;
  let index = last;
  if (cursor && "timestamp" in cursor) {
    const selected = readings.findIndex(row => row.timestamp === cursor.timestamp);
    if (selected >= 0) index = selected;
  } else if (pointer) {
    let nearest = Infinity;
    let timestamp = 0;
    // A single instant on an auto-scaled axis has no time span. Every
    // snapshot would map to its centre, including those with no reading.
    const candidates = readings.length === 1 && !fixedWindow ? readings : snapshots ?? readings;
    for (const row of candidates) {
      const distance = Math.abs(mapX(row.timestamp) - pointer.x);
      if (distance < nearest) {
        nearest = distance;
        timestamp = row.timestamp;
      }
    }
    index = fixedWindow && nearest > 8 ? -1 : readings.findIndex(row => row.timestamp === timestamp);
  }

  const position = index < 0 ? last : index;
  const reading = readings[position];
  const time = new Date(reading.timestamp).toLocaleString(undefined, {
    year: "numeric", month: "short", day: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    ...(reading.timestamp % 1000 && { fractionalSecondDigits: 3 }),
  });
  const values = reading.values.map(({ field, value }) => `${field} ${value}`).join(", ");

  function onKeyDown(event: KeyboardEvent<SVGSVGElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    let next = position;
    switch (event.key) {
      case "Home": next = 0; break;
      case "End": next = last; break;
      case "ArrowLeft": case "ArrowDown": next--; break;
      case "ArrowRight": case "ArrowUp": next++; break;
      case "PageDown": next -= 10; break;
      case "PageUp": next += 10; break;
      case "Escape": setCursor(null); return;
      default: return;
    }
    event.preventDefault();
    setCursor({ timestamp: readings[Math.max(0, Math.min(next, last))].timestamp });
  }

  const tooltip: InspectionTooltip | null = cursor && index >= 0 ? {
    ...reading,
    x: pointer && !snapshots ? pointer.x : mapX(reading.timestamp),
    y: pointer?.y,
    time,
  } : null;

  return {
    controls: {
      role: "slider",
      tabIndex: 0,
      "aria-label": label,
      "aria-valuemin": 1,
      "aria-valuemax": readings.length,
      "aria-valuenow": position + 1,
      "aria-valuetext": `${time}, ${values}`,
      onFocus: () => setCursor({ timestamp: reading.timestamp }),
      ...exits,
      onKeyDown,
      onMouseMove: (event: MouseEvent<SVGSVGElement>) => {
        const rect = event.currentTarget.getBoundingClientRect();
        setCursor({ x: event.clientX - rect.left, y: event.clientY - rect.top });
      },
    },
    tooltip,
  };
}

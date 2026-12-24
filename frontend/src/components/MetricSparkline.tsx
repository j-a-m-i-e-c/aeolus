// A metric is an observation at a time. Never interpolate across a missing
// interval or infer sampling frequency from the current retention settings.

import { useEffect, useId, useRef, useState } from "react";
import type { ChartBounds, MetricPoint } from "../store/metrics-history-store";

interface MetricSparklineProps {
  data: MetricPoint[];
  peakData?: MetricPoint[];
  spikes?: Array<{ at: number; value: number }>;
  currentValue?: number;
  sampledFrom?: number;
  height?: number;
  color?: string;
  label: string;
  unit: string;
  bounds: ChartBounds;
  history: boolean;
  unavailable?: string;
}

const MARGIN = 12;
const HEIGHT = 80;
const DAY = 86_400_000;

function duration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.floor(ms / 1000);
  return [
    [Math.floor(seconds / 86400), "d"],
    [Math.floor(seconds / 3600) % 24, "h"],
    [Math.floor(seconds / 60) % 60, "min"],
    [seconds % 60, "s"],
  ].filter(([n]) => n).map(([n, unit]) => `${n} ${unit}`).join(" ");
}

function Time({ at, date = true }: { at: number; date?: boolean }) {
  const stamp = new Date(at);
  return (
    <time dateTime={stamp.toISOString()} title={stamp.toLocaleString()}>
      {stamp.toLocaleString([], {
        ...(date && { month: "short", day: "numeric" }),
        hour: "2-digit", minute: "2-digit", second: "2-digit",
      })}
    </time>
  );
}

function describeSpan(points: MetricPoint[], history: boolean): string {
  const noun = history ? "window end" : "sample";
  if (points.length === 1) return `1 ${noun}`;
  const span = points[points.length - 1].timestamp - points[0].timestamp;
  return `${points.length.toLocaleString()} ${noun}s · ${duration(span)} span`;
}

function coverageLabel(points: MetricPoint[]): string {
  const partial = points.filter(p => p.coverage?.status === "partial").length;
  const unknown = points.filter(p => !p.coverage || p.coverage.status === "unknown").length;
  return [
    partial && `${partial} partial`,
    unknown && `${unknown} with unknown coverage`,
  ].filter(Boolean).join(" · ");
}

// Mount rows only on request. The table gives keyboard and screen reader
// users the exact measurements and spike times without tabbing across the SVG.
function Readings({ data: points, peakData, spikes, unit, history }: MetricSparklineProps) {
  const [expanded, setExpanded] = useState(false);
  const peaks = expanded ? new Map(peakData?.map(p => [p.timestamp, p.value])) : undefined;
  return (
    <details className="mt-1" onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer text-[#75C5FF]">{describeSpan(points, history)}</summary>
      {expanded && (
        <div className="mt-2 max-h-48 overflow-auto" tabIndex={0} role="region" aria-label="Recorded values">
          <table className="w-full text-left">
            <thead>
              <tr>
                <th>{history ? "Window end" : "Sample time"}</th>
                <th>{unit}</th>
                {peakData && <th>Peak</th>}
                {history && <th>Coverage</th>}
              </tr>
            </thead>
            <tbody>
              {points.map(({ timestamp, value, coverage }, index) => (
                <tr key={index} className="border-t border-[#2A3441]">
                  <td><Time at={timestamp} /></td>
                  <td>{value}</td>
                  {peakData && <td>{peaks?.get(timestamp) ?? "—"}</td>}
                  {history && <td>
                    {coverage?.status ?? "unknown"}
                    {coverage && <div>
                      {coverage.sampleCount} sample{coverage.sampleCount === 1 ? "" : "s"}<br />
                      <Time at={coverage.firstSampleAt} /> – <Time at={coverage.lastSampleAt} />
                    </div>}
                  </td>}
                </tr>
              ))}
            </tbody>
          </table>
          {spikes?.map(({ at, value }, index) => (
            <p key={index}>Spike at <Time at={at} /> · {value} {unit}</p>
          ))}
        </div>
      )}
    </details>
  );
}

export function MetricSparkline(props: MetricSparklineProps) {
  const {
    label, data: points, peakData: peakPoints = [], spikes = [], currentValue, unit,
    bounds, history, sampledFrom, unavailable, height = HEIGHT, color = "#3BA4FF",
  } = props;
  const container = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(300);
  const id = useId();
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(2 * MARGIN + 1, entry.contentRect.width)));
    if (container.current) observer.observe(container.current);
    return () => observer.disconnect();
  }, []);

  const values = [...points, ...peakPoints, ...spikes].map(p => p.value);
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const x = (time: number) => MARGIN + (time - bounds.from) / (bounds.to - bounds.from) * (width - 2 * MARGIN);
  const y = (value: number) => height - 8 - (value - low) / (high - low || 1) * (height - 16);
  // Disconnected subpaths keep empty time blank even for a single sample.
  // One path per series also bounds the DOM size for a sampled 30-day read.
  const marks = (series: MetricPoint[], stems = false) => series.map(({ timestamp, value }) =>
    `M${x(timestamp)},${y(value)}${stems ? `V${y(0)}` : "h0"}`
  ).join("");
  const coverage = history ? coverageLabel(points) : "";
  const latest = points.at(-1);
  const sameDay = bounds.to - bounds.from < DAY
    && new Date(bounds.from).toDateString() === new Date(bounds.to).toDateString();
  const empty = unavailable ?? (history ? "No windows in this range" : "No samples in this range");
  const display = currentValue?.toLocaleString(undefined, {
    maximumSignificantDigits: unit === "per window" ? 16 : 4,
  });

  return (
    <figure ref={container} aria-labelledby={id} className="min-w-0 rounded-lg border border-[#1E2A3A] bg-[#121821] p-4 text-xs text-[#A7B6C5]">
      <figcaption className="flex flex-wrap items-baseline justify-between gap-1">
        <span id={id} className="font-medium">{label}</span>
        {latest && <span className="text-base font-semibold tabular-nums text-[#E6EDF3]">
          <span className="sr-only">Latest observed </span>
          {display} {unit}
          {latest.coverage?.status === "partial" && <span className="ml-1 text-xs text-amber-300">(partial)</span>}
        </span>}
      </figcaption>
      {latest ? (
        <svg role="img" aria-label={`${label} · ${describeSpan(points, history)}`}
          width="100%" height={height} viewBox={`0 0 ${width} ${height}`} className="block">
          <path d={marks(points, true)} fill="none" stroke={color} strokeOpacity={0.35} strokeWidth="1.5" />
          <path d={marks(points)} fill="none" stroke={color} strokeWidth="3" strokeLinecap="round" />
          {peakPoints.length > 0 && (
            <path d={marks(peakPoints)} fill="none" stroke="#5CE1E6" strokeWidth="2.5" strokeLinecap="round" />
          )}
          {spikes.map(({ at, value }, index) => (
            <circle key={index} cx={x(at)} cy={y(value)} r={4} fill="#F87171">
              <title>Spike at {new Date(at).toLocaleString()} · {value} {unit}</title>
            </circle>
          ))}
        </svg>
      ) : <p style={{ height }} className="flex items-center justify-center">{empty}</p>}
      <div className="flex justify-between gap-2 border-t border-[#344456] pt-1 tabular-nums">
        <Time at={bounds.from} date={!sameDay} />
        <Time at={bounds.to} date={!sameDay} />
      </div>
      {latest && <>
        <Readings {...props} />
        {sampledFrom !== undefined && <p>Sampled from {sampledFrom.toLocaleString()} records</p>}
        {coverage && <p className="mt-1 text-amber-300">{coverage}</p>}
      </>}
    </figure>
  );
}

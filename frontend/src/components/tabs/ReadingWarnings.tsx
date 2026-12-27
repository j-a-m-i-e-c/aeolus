import { useEffect, useId, useMemo, useReducer, useState } from "react";
import type { TabResourcesConfig } from "../../lib/tab-resources";
import { useDeviceStore } from "../../store/device-store";
import { RemoteReading } from "../RemoteReading";
import { readingAge, readingFields } from "./reading-fields";
import { useTabView } from "./tab-view";
import { useTabDevices } from "./use-tab-devices";

export function ReadingWarnings() {
  const tab = useTabView();
  return tab?.resources?.deviceIds.length ? <Readings key={tab.tabId} resources={tab.resources} /> : null;
}

function preview(value: unknown) {
  if (value == null) return "—";
  if (typeof value === "object") return "Structured value";
  const text = String(value);
  return text.length > 120 ? text.slice(0, 120) + "…" : text;
}

function Readings({ resources }: { resources: TabResourcesConfig }) {
  const devices = useTabDevices();
  const connected = useDeviceStore(s => s.wsConnected && s.snapshotReady);
  const [open, setOpen] = useState(false);
  const panel = useId();
  const [, tick] = useReducer(n => n + 1, 0);
  const active = open || resources.warnings.length > 0;
  const limits = useMemo(() => {
    const values = new Map(resources.deviceIds.map(id => [id, new Map<string, number>()]));
    for (const w of resources.warnings) values.get(w.deviceId)?.set(w.field, w.seconds);
    return values;
  }, [resources]);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(tick, 1000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [active]);

  const now = Date.now();
  let overdue = 0;
  let uncertain = 0;
  const groups = [...limits].flatMap(([id, deviceLimits]) => {
    if (!Object.hasOwn(devices, id)) {
      uncertain += deviceLimits.size;
      return [];
    }
    const device = devices[id];
    // With the panel closed only configured warnings need a clock.
    const fields = new Set(open ? readingFields(device) : []);
    for (const field of deviceLimits.keys()) fields.add(field);
    const rows = [...fields].map(field => {
      const limit = deviceLimits.get(field);
      const { label, seconds } = readingAge(device, field, now);
      let warning = "";
      if (limit && seconds === undefined) {
        uncertain++;
        warning = "Cannot check";
      } else if (limit && seconds !== undefined && seconds >= limit) {
        overdue++;
        warning = "Overdue";
      }
      return { field, limit, label, warning };
    });
    return [{ device, rows }];
  });

  return <div className="mx-4 rounded-lg border border-[#2A3441] bg-surface text-xs text-[#B9C4CF]">
    <button type="button" aria-expanded={open} aria-controls={panel} onClick={() => setOpen(!open)}
      className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 text-left">
      <span className="font-medium text-white">Readings</span>
      <span role="status" className="text-amber-200">
        {[overdue && `${overdue} overdue`, uncertain && `${uncertain} cannot be checked`, !connected && "Updates paused"]
          .filter(Boolean).join(" · ")}
      </span>
      <span className="ml-auto">{open ? "Hide" : "Show"}</span>
    </button>
    <div hidden={!open} id={panel} className="max-h-80 space-y-3 overflow-y-auto break-words px-3 pb-3">
      {open && <>
        <p>Warnings use the sample time when available, otherwise the time Aeolus received the reading. They only apply to this tab.</p>
        {groups.length < resources.deviceIds.length && <p>Some linked devices are unavailable.</p>}
        {groups.map(({ device, rows }) => <section key={device.id}>
          <h3 className="font-medium text-white">{device.name} ({device.id})</h3>
          {!rows.length && <p>No readings yet</p>}
          {device.integration === "aeolus-remote" && <RemoteReading device={device} />}
          {rows.map(({ field, limit, label, warning }) => <div key={field}
            className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-[#2A3441] py-1.5 tabular-nums">
            <span className="min-w-0 font-mono text-white">{field}
              {device.integration !== "aeolus-remote" && <> · {preview(Object.hasOwn(device.state, field) ? device.state[field] : null)}</>}
            </span>
            <span>{label}</span>
            {limit && <span className={warning ? "text-amber-200" : ""}>
              {warning && `${warning} · `}Limit {limit % 60 === 0 ? `${limit / 60}m` : `${limit}s`}
            </span>}
          </div>)}
        </section>)}
      </>}
    </div>
  </div>;
}

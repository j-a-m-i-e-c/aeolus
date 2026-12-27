import { useRef, useState } from "react";
import { isReportTimeout, MAX_REPORT_TIMEOUT_SECONDS } from "../../lib/device-reporting";
import type { TabInventory, TabResourcesConfig } from "../../lib/tab-resources";
import { useDeviceStore } from "../../store/device-store";
import { readingFields } from "./reading-fields";

type Warning = TabResourcesConfig["warnings"][number];
const control = "rounded-lg border border-[#344254] bg-background px-2 py-2 text-white";

function Limit({ warning, label, change, remove }: {
  warning: Warning; label: string; change: (seconds: number) => void; remove: () => void;
}) {
  const [unit, setUnit] = useState(warning.seconds % 60 === 0 ? 60 : 1);
  const amount = warning.seconds / unit;
  return <div className="flex flex-wrap items-center gap-2 border-b border-[#273343] py-2">
    <span className="min-w-0 flex-auto">{label}</span>
    <label className="flex items-center gap-2">Warn after
      <input className={control + " w-24"} type="number" min={1 / unit} max={MAX_REPORT_TIMEOUT_SECONDS / unit}
        step="any" aria-label={`${label} · warn after`} aria-invalid={!isReportTimeout(warning.seconds)}
        value={Number.isFinite(amount) ? amount : ""} onChange={e => change(e.target.valueAsNumber * unit)} />
    </label>
    <select className={control} aria-label={`Time unit for ${label}`} value={unit}
      onChange={e => { setUnit(Number(e.target.value)); change(amount * Number(e.target.value)); }}>
      <option value={60}>minutes</option>
      <option value={1}>seconds</option>
    </select>
    <button type="button" onClick={remove} className="px-2 py-2 text-amber-200" aria-label={`Remove warning for ${label}`}>Remove</button>
  </div>;
}

export function ReadingWarningEditor({ draft, update, devices }: {
  draft: TabResourcesConfig; update: (value: TabResourcesConfig) => void; devices: TabInventory["devices"];
}) {
  const live = useDeviceStore(s => s.devices);
  const picker = useRef<HTMLSelectElement>(null);
  const [selection, setSelection] = useState("");
  const selected = devices.filter(d => draft.deviceIds.includes(d.id));
  const choices = selected.flatMap(({ id, name }) => {
    if (!Object.hasOwn(live, id)) return [];
    const used = new Set(draft.warnings.filter(w => w.deviceId === id).map(w => w.field));
    return readingFields(live[id])
      .filter(field => field && field.length <= 1024 && !used.has(field))
      .map(field => ({ key: JSON.stringify([id, field]), deviceId: id, name, field }));
  });
  const chosen = choices.find(choice => choice.key === selection);

  function add() {
    if (!chosen) return;
    const { deviceId, field } = chosen;
    update({ ...draft, warnings: [...draft.warnings, { deviceId, field, seconds: 120 }] });
    setSelection("");
    picker.current?.focus();
  }

  return <div className="space-y-2">
    <h3 className="font-semibold text-white">Reading warnings</h3>
    <p>Choose a reading to warn about on this tab. This leaves device timeouts and Logic unchanged.</p>
    <div className="flex flex-wrap gap-2">
      <select ref={picker} aria-label="Reading to watch" className={control + " min-w-0 max-w-full flex-auto"}
        value={chosen?.key ?? ""} onChange={e => setSelection(e.target.value)}>
        <option value="">{choices.length ? "Choose a reading…" : "No more readings available"}</option>
        {choices.map(({ key, deviceId, name, field }) =>
          <option key={key} value={key}>{name} ({deviceId}) · {field}</option>)}
      </select>
      <button type="button" className={control + " disabled:opacity-50"} disabled={!chosen} onClick={add}>Add warning</button>
    </div>
    {draft.warnings.map(w => {
      const device = selected.find(d => d.id === w.deviceId);
      return device && <Limit key={JSON.stringify([w.deviceId, w.field])} warning={w} label={`${device.name} (${device.id}) · ${w.field}`}
        change={seconds => update({ ...draft, warnings: draft.warnings.map(item => item === w ? { ...w, seconds } : item) })}
        remove={() => {
          update({ ...draft, warnings: draft.warnings.filter(item => item !== w) });
          picker.current?.focus();
        }} />;
    })}
  </div>;
}

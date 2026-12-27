import { useId } from "react";
import { RemoteSetup } from "../RemoteSetup";
import { PASSWORD_MASK, type ConfigField, type EnabledConnector } from "./connector-config";

export function ConfigForm({
  schema,
  values,
  onChange,
}: {
  schema: ConfigField[];
  values: Record<string, unknown>;
  onChange: (values: Record<string, unknown>) => void;
}) {
  const formId = useId();
  const controlId = (fieldId: string) => `${formId}-${fieldId}`;

  const update = (fieldId: string, value: unknown) => {
    onChange({ ...values, [fieldId]: value });
  };

  return (
    <div className="space-y-3">
      {schema.map((field) => (
        <div key={field.id}>
          {/* Toggle buttons expose their label and pressed state directly. */}
          <label
            htmlFor={field.type === "boolean" ? undefined : controlId(field.id)}
            className="text-[10px] text-[#6B7785] uppercase tracking-wider block mb-1"
          >
            {field.label}
            {field.required && <span className="text-[#EF4444] ml-0.5">*</span>}
          </label>

          {field.type === "boolean" ? (
            <button
              aria-label={field.label}
              aria-pressed={!!values[field.id]}
              onClick={() => update(field.id, !values[field.id])}
              className={`px-3 py-1.5 text-xs rounded-lg border transition-colors ${
                values[field.id]
                  ? "bg-primary/20 text-primary border-primary/30"
                  : "bg-elevated text-[#6B7785] border-[#2A3441]"
              }`}
            >
              {values[field.id] ? "Enabled" : "Disabled"}
            </button>
          ) : field.type === "select" ? (
            <select
              id={controlId(field.id)}
              value={String(values[field.id] ?? field.default ?? "")}
              onChange={(e) => update(field.id, e.target.value)}
              className="w-full text-xs bg-background border border-[#2A3441] rounded px-2 py-1.5 text-[#E6EDF3] focus:outline-none focus:border-primary"
            >
              <option value="">Select...</option>
              {field.options?.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          ) : field.type === "text" && field.multiline ? (
            <textarea
              id={controlId(field.id)}
              rows={5}
              spellCheck={false}
              placeholder={field.placeholder}
              value={String(values[field.id] ?? field.default ?? "")}
              onChange={(e) => update(field.id, e.target.value)}
              className="w-full text-[10px] bg-background border border-[#2A3441] rounded px-2 py-1.5 text-[#E6EDF3] placeholder-[#6B7785] font-mono focus:outline-none focus:border-primary"
            />
          ) : (
            <input
              id={controlId(field.id)}
              type={field.type === "password" ? "password" : field.type === "number" ? "number" : "text"}
              placeholder={field.placeholder}
              value={String(values[field.id] ?? field.default ?? "")}
              onChange={(e) => update(field.id, field.type === "number" ? Number(e.target.value) : e.target.value)}
              className="w-full text-xs bg-background border border-[#2A3441] rounded px-2 py-1.5 text-[#E6EDF3] placeholder-[#6B7785] font-mono focus:outline-none focus:border-primary"
            />
          )}

          {field.type === "password" && values[field.id] === PASSWORD_MASK && (
            <p className="text-[10px] text-[#9AA6B2] mt-0.5">A secret is stored and is never shown. Leave this unchanged to keep it, or replace it with a new value.</p>
          )}
          {field.helpText && (
            <p className="text-[10px] text-[#6B7785] mt-0.5">{field.helpText}</p>
          )}
        </div>
      ))}
    </div>
  );
}

export function ConnectorFields({ type, enabled, editing, children, ...form }: React.ComponentProps<typeof ConfigForm> & {
  type: string;
  enabled: EnabledConnector[];
  editing?: EnabledConnector;
  children: (blocked: boolean) => React.ReactNode;
}) {
  if (type !== "aeolus-remote" || !form.schema.some(field => field.id === "endpointPath")) {
    return <>{form.schema.length > 0 && <ConfigForm {...form} />}{children(false)}</>;
  }
  return (
    <RemoteSetup values={form.values} onChange={form.onChange} previous={editing?.config}
      others={enabled.filter(c => c.connectorType === type && c.id !== editing?.id).map(c => c.config)}
      fields={(ids, remaining = false) => {
        const schema = form.schema.filter(field => ids.includes(field.id) !== remaining);
        return schema.length ? <ConfigForm {...form} schema={schema} /> : null;
      }}>
      {children}
    </RemoteSetup>
  );
}

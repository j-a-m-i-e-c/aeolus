import { useState, type ReactNode } from "react";
import { ArrowRight, Globe2 } from "lucide-react";

type Config = Record<string, unknown>;

function target(values: Config) {
  const base = String(values.baseUrl ?? "").trim();
  const path = String(values.endpointPath ?? "").trim();
  if (!/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(base)) return null;
  let origin: string;
  try { origin = new URL(base).origin; } catch { return null; }
  if (path.length > 512 || !/^\/api\/exposed\/v1\/[a-z0-9][a-z0-9-]{0,62}(?:\/[A-Za-z0-9._~-]+)+$/.test(path)
    || path.split("/").some(part => part === "." || part === "..")) return null;
  return origin + path;
}

/** Show only a validated destination. Never print credentials, query strings or arbitrary config. */
export function RemoteDestination({ config }: { config: Config }) {
  const url = target(config);
  if (!url) return null;
  return (
    <div className="min-w-0 space-y-1 text-xs">
      <div className="flex items-center gap-2 text-[#9AA6B2]">
        <Globe2 size={13} /> Read only
        <ArrowRight size={12} />
        <span className="truncate text-[#E6EDF3]">{String(config.displayName ?? "").trim() || "Remote " + new URL(url).pathname.split("/")[4]}</span>
      </div>
      <code className="block break-all text-[11px] text-[#8CC9F0]">{url}</code>
    </div>
  );
}

export function RemoteSetup({ values, onChange, previous, others, fields, children }: {
  values: Config;
  onChange: (config: Config) => void;
  previous?: Config;
  others: Config[];
  fields: (ids: string[], remaining?: boolean) => ReactNode;
  children: (blocked: boolean) => ReactNode;
}) {
  const [address, setAddress] = useState("");
  const [confirmed, setConfirmed] = useState("");
  const url = target(values);
  const changed = previous && url && target(previous) !== url;
  const duplicate = url && others.some(other => target(other) === url);
  const parts = address.trim().match(/^(https?:\/\/[^/]+)(\/.*)$/i);
  const pasted = parts && target({ baseUrl: parts[1], endpointPath: parts[2] });
  const route = ["baseUrl", "endpointPath", "displayName"];
  const transport = ["allowPlaintextHttp", "trustedCertificate", "maxResponseKiB"];
  const plaintext = /^http:\/\//i.test(String(values.baseUrl ?? "").trim());
  const time = ["sourceTimeField", "requireSourceTime", "pollIntervalSeconds", "staleAfterSeconds"];
  return (
    <div className="space-y-4">
      <section className="space-y-3">
        <h3 className="text-sm font-medium text-[#E6EDF3]">1. Choose a published GET route</h3>
        <p className="text-xs text-[#9AA6B2]">Copy the URL from Endpoints on the other installation, or fill in the site and path below. Add one connection per route.</p>
        <div className="flex gap-2">
          <input type="url" aria-label="Published GET URL" autoComplete="off" spellCheck={false}
            className="min-w-0 flex-1 rounded border border-[#2A3441] bg-background p-2 text-xs text-[#E6EDF3]"
            placeholder="https://north.lan/api/exposed/v1/farm/tank"
            value={address} onChange={e => setAddress(e.target.value)} />
          <button type="button" disabled={!pasted} className="rounded bg-primary/15 px-3 text-xs text-primary disabled:opacity-50"
            onClick={() => {
              if (!pasted) return;
              const parsed = new URL(pasted);
              onChange({ ...values, baseUrl: parsed.origin, endpointPath: parsed.pathname });
              setAddress("");
            }}>Use URL</button>
        </div>
        {address && !pasted && <p className="text-xs text-amber-200">Use a full published URL without credentials, query or fragment.</p>}
        {fields(route)}
      </section>
      <section className="space-y-3">
        <h3 className="text-sm font-medium text-[#E6EDF3]">2. Grant read access</h3>
        <p className="text-xs text-[#9AA6B2]">On the publisher, grant this route to a dedicated client. Paste its key here.</p>
        {fields(["apiKey"])}
        {plaintext && <p className="text-xs text-amber-200">Plain HTTP sends your key and readings unencrypted. Use HTTPS or explicitly allow HTTP on a trusted network.</p>}
        <details open={plaintext || !!values.trustedCertificate} className="space-y-2">
          <summary className="cursor-pointer text-xs text-[#8CC9F0]">Certificates, HTTP and response limits</summary>
          {fields(transport)}
        </details>
      </section>
      <section className="space-y-3">
        <h3 className="text-sm font-medium text-[#E6EDF3]">3. Set freshness limits</h3>
        <p className="text-xs text-[#9AA6B2]">To judge sample age, choose the measurement timestamp in the response. Without it, only fetch time is available.</p>
        {fields(time)}
      </section>
      <section className="space-y-3">
        {fields(["displayFields"])}
        {fields([...route, "apiKey", ...transport, ...time, "displayFields"], true)}
      </section>
      {url && (
        <div className="rounded-lg border border-[#31506A] bg-[#0D1822] p-3 space-y-2">
          <RemoteDestination config={values} />
          {duplicate && <p className="text-xs text-amber-200">This route is already connected. Use a distinct device name if the extra connection is intentional.</p>}
          {changed && (
            <label className="flex items-start gap-2 text-xs text-amber-200">
              <input type="checkbox" checked={confirmed === url} onChange={e => setConfirmed(e.target.checked ? url : "")} />
              I confirm the new destination. This device will switch sources and send the configured key there.
            </label>
          )}
        </div>
      )}
      {address && <p className="text-xs text-amber-200">Apply or clear the pasted URL before saving.</p>}
      {!url && (values.baseUrl || values.endpointPath) ? <p className="text-xs text-amber-200">Check the site origin and published route path.</p> : null}
      {children(!!address || !url || (!!changed && confirmed !== url))}
    </div>
  );
}

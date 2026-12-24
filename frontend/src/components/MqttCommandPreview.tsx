import { useEffect, useState } from "react";
import { fetchMqttCommandPreview, type MqttPreview } from "../lib/api-client";

const sourceLabels = {
  device: "Configured command topic",
  telemetry: "From device telemetry",
  "state-topic": "Derived from the state topic",
  id: "Derived from the device ID",
};
const actionLabels = { toggle: "Toggle", brightness: "Brightness 50%", command: "Custom command" };

export function MqttCommandPreview({ deviceId }: { deviceId: string }) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<MqttPreview | "loading" | "unavailable">("loading");

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    fetchMqttCommandPreview(deviceId, signal).then(
      (data) => { if (!signal.aborted) setResult(data); },
      () => { if (!signal.aborted) setResult("unavailable"); },
    );
    return () => controller.abort();
  }, [deviceId, revision]);

  return (
    <section aria-label="MQTT command preview" className="bg-background rounded-xl p-4 mb-4 space-y-2 text-xs text-secondary">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold uppercase tracking-wider">MQTT command preview</h3>
        <button
          type="button"
          className="py-1 text-accent hover:underline disabled:opacity-60"
          aria-label="Refresh MQTT preview"
          disabled={result === "loading"}
          onClick={() => { setResult("loading"); setRevision((n) => n + 1); }}
        >
          Refresh
        </button>
      </div>
      {typeof result === "string" ? (
        <p role="status">{result === "loading" ? "Loading preview…" : "Preview unavailable. Refresh to try again."}</p>
      ) : <RouteDetails preview={result} />}
    </section>
  );
}

function RouteDetails({ preview }: { preview: MqttPreview }) {
  const ack = preview.acknowledgement;
  return (
    <>
      <div role="status" className="space-y-2">
        <p>Command topic at last refresh</p>
        {preview.commandTopic ? (
          <code className="block break-all whitespace-pre-wrap text-sm text-accent">{preview.commandTopic}</code>
        ) : <p className="text-amber-300">The command topic is empty.</p>}
        {preview.sharedWithVisibleDevice && (
          <p className="text-amber-300">Another visible device uses this command topic. Check which devices listen before sending.</p>
        )}
        {ack && !ack.matchesFilter && (
          <p className="text-amber-300">The reply topic is outside the acknowledgement filter. Aeolus will miss replies there.</p>
        )}
      </div>
      <details className="space-y-2">
        <summary className="cursor-pointer text-primary">Routing and example payloads</summary>
        <p>{sourceLabels[preview.source]} · QoS {preview.qos}</p>
        {ack ? (
          <dl className="space-y-1">
            <dt>Reply topic</dt>
            <dd><code className="break-all whitespace-pre-wrap text-primary">{ack.responseTopic}</code></dd>
            <dt>Acknowledgement filter</dt>
            <dd><code className="break-all whitespace-pre-wrap text-primary">{ack.filter}</code></dd>
          </dl>
        ) : <p>No acknowledgement requested.</p>}
        {preview.examples.map(({ action, payload }) => (
          <div key={action}>
            <p>{actionLabels[action]}</p>
            <code className="block break-all whitespace-pre-wrap text-primary">{payload}</code>
          </div>
        ))}
        <p>This preview sends nothing and cannot confirm delivery or device behaviour.</p>
      </details>
    </>
  );
}

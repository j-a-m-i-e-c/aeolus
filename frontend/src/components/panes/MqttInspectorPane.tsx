// frontend/src/components/panes/MqttInspectorPane.tsx — Pane wrapper for MqttInspector

import type { PaneConfig } from "../../types/dashboard";
import { MqttInspector } from "../MqttInspector";

interface Props {
  config: PaneConfig;
}

export function MqttInspectorPane({ config }: Props) {
  return (
    <>
      <p className="mb-2 text-xs text-secondary">Site feed · Publish and manage private topics in System → MQTT tools.</p>
      <MqttInspector embedded topicPattern={typeof config.topicPattern === "string" ? config.topicPattern : undefined} />
    </>
  );
}

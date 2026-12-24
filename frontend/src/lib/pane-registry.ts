// frontend/src/lib/pane-registry.ts — Maps Pane_Type identifiers to React components and metadata

import type { ComponentType } from "react";
import type { PaneConfig } from "../types/dashboard";
import { SensorPanelPane } from "../components/panes/SensorPanelPane";
import { DataCollectionPane } from "../components/panes/DataCollectionPane";
import { MqttInspectorPane } from "../components/panes/MqttInspectorPane";
import { HueControlPane } from "../components/panes/HueControlPane";
import { KasaControlPane } from "../components/panes/KasaControlPane";
import { AutomationRulesPane } from "../components/panes/AutomationRulesPane";
import { AutomationPane } from "../components/panes/AutomationPane";
import { SystemStatsPane } from "../components/panes/SystemStatsPane";
import { TopicTreePane } from "../components/panes/TopicTreePane";
import { EventLogPane } from "../components/panes/EventLogPane";
import { ConnectorsPane } from "../components/panes/ConnectorsPane";
import { TriggerButtonPane } from "../components/panes/TriggerButtonPane";
import { StateHistoryPane } from "../components/panes/StateHistoryPane";
import { ScheduleViewerPane } from "../components/panes/ScheduleViewerPane";
import { MetricsPane } from "../components/panes/MetricsPane";
import { MetricsChartsPane } from "../components/panes/MetricsChartsPane";
import { isPaneType, PANE_METADATA, type PaneType, type PaneMetadata } from "./pane-metadata";

export interface PaneRegistryEntry extends PaneMetadata {
  component: ComponentType<{ config: PaneConfig; paneId?: string }>;
}

// Adding or removing a pane in the catalogue requires a matching renderer here.
const renderers: Record<PaneType, PaneRegistryEntry["component"]> = {
  "hue-control": HueControlPane,
  "kasa-control": KasaControlPane,
  "trigger-button": TriggerButtonPane,
  "automation": AutomationPane,
  "automation-rules": AutomationRulesPane,
  "sensor-panel": SensorPanelPane,
  "mqtt-inspector": MqttInspectorPane,
  "topic-tree": TopicTreePane,
  "event-log": EventLogPane,
  "state-history": StateHistoryPane,
  "schedule-viewer": ScheduleViewerPane,
  "metrics": MetricsPane,
  "metrics-charts": MetricsChartsPane,
  "data-collection": DataCollectionPane,
  "system-stats": SystemStatsPane,
  "connectors-page": ConnectorsPane,
};

export const PANE_REGISTRY: Record<string, PaneRegistryEntry> = Object.fromEntries(
  (Object.keys(PANE_METADATA) as PaneType[]).map(type => [type, { ...PANE_METADATA[type], component: renderers[type] }]),
);

export function getPaneEntry(paneType: string): PaneRegistryEntry | undefined {
  return isPaneType(paneType) ? PANE_REGISTRY[paneType] : undefined;
}

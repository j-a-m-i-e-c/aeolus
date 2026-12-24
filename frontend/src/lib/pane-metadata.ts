// The store and picker only need static defaults. Keep component imports in pane-registry.
import type { PaneConfig } from "../types/dashboard";

export interface PaneMetadata {
  displayName: string;
  defaultIcon: string;
  defaultConfig: PaneConfig;
  defaultSize: { w: number; h: number };
  category: "controls" | "automations" | "monitoring" | "system";
}

export const PANE_METADATA = {
  // ── Controls ──
  "hue-control": {
    displayName: "Hue Lights",
    defaultIcon: "lightbulb",
    defaultConfig: {},
    defaultSize: { w: 12, h: 6 },
    category: "controls",
  },
  "kasa-control": {
    displayName: "Kasa Devices",
    defaultIcon: "plug",
    defaultConfig: {},
    defaultSize: { w: 12, h: 6 },
    category: "controls",
  },
  "trigger-button": {
    displayName: "Trigger Button",
    defaultIcon: "zap",
    defaultConfig: { triggerName: "my-trigger", label: "Fire!", color: "primary" },
    defaultSize: { w: 4, h: 3 },
    category: "controls",
  },

  // ── Automations ──
  "automation": {
    displayName: "Automation",
    defaultIcon: "code",
    defaultConfig: { ruleId: "" },
    defaultSize: { w: 6, h: 9 },
    category: "automations",
  },
  "automation-rules": {
    displayName: "Automation List",
    defaultIcon: "git-branch",
    defaultConfig: {},
    defaultSize: { w: 12, h: 8 },
    category: "automations",
  },
  // ── Monitoring ──
  "sensor-panel": {
    displayName: "Sensor Panel",
    defaultIcon: "thermometer",
    defaultConfig: {},
    defaultSize: { w: 12, h: 4 },
    category: "monitoring",
  },
  "mqtt-inspector": {
    displayName: "MQTT Inspector",
    defaultIcon: "radio",
    defaultConfig: {},
    defaultSize: { w: 6, h: 5 },
    category: "monitoring",
  },
  "topic-tree": {
    displayName: "Topic Tree",
    defaultIcon: "folder-tree",
    defaultConfig: {},
    defaultSize: { w: 6, h: 5 },
    category: "monitoring",
  },
  "event-log": {
    displayName: "Event Log",
    defaultIcon: "scroll-text",
    defaultConfig: {},
    defaultSize: { w: 12, h: 4 },
    category: "monitoring",
  },
  "state-history": {
    displayName: "State History",
    defaultIcon: "line-chart",
    defaultConfig: { timeRange: "1h" },
    defaultSize: { w: 6, h: 5 },
    category: "monitoring",
  },
  "schedule-viewer": {
    displayName: "Cron Schedule Viewer",
    defaultIcon: "calendar-clock",
    defaultConfig: {},
    defaultSize: { w: 6, h: 6 },
    category: "monitoring",
  },
  "metrics": {
    displayName: "Metrics",
    defaultIcon: "activity",
    defaultConfig: {},
    defaultSize: { w: 12, h: 5 },
    category: "monitoring",
  },
  "metrics-charts": {
    displayName: "Metrics History",
    defaultIcon: "bar-chart-3",
    defaultConfig: {},
    defaultSize: { w: 12, h: 6 },
    category: "monitoring",
  },
  "data-collection": {
    displayName: "Data Collection",
    defaultIcon: "database",
    defaultConfig: { collection: "" },
    defaultSize: { w: 6, h: 5 },
    category: "monitoring",
  },

  // ── System ──
  "system-stats": {
    displayName: "System Stats",
    defaultIcon: "server",
    defaultConfig: {},
    defaultSize: { w: 12, h: 3 },
    category: "system",
  },
  "connectors-page": {
    displayName: "Connectors",
    defaultIcon: "plug",
    defaultConfig: {},
    defaultSize: { w: 12, h: 8 },
    category: "system",
  },
} satisfies Record<string, PaneMetadata>;

export type PaneType = keyof typeof PANE_METADATA;

export function isPaneType(value: string): value is PaneType {
  return Object.hasOwn(PANE_METADATA, value);
}

export function getPaneMetadata(value: string): PaneMetadata | undefined {
  return isPaneType(value) ? PANE_METADATA[value] : undefined;
}

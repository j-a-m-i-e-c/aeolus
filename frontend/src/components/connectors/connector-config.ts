export interface ConfigField {
  id: string;
  label: string;
  type: "text" | "number" | "password" | "boolean" | "select";
  required: boolean;
  default?: string | number | boolean;
  placeholder?: string;
  helpText?: string;
  /** For text fields: a multi-line text area (pasted PEM certificates). */
  multiline?: boolean;
  options?: Array<{ label: string; value: string }>;
}

export interface ConnectorType {
  metadata: {
    id: string;
    displayName: string;
    icon: string;
    description: string;
    supportedDeviceTypes: string[];
    requiresSetup: boolean;
    /** More than one instance may be enabled, e.g. one per remote installation. */
    multiInstance?: boolean;
  };
  configSchema: ConfigField[];
}

export interface EnabledConnector {
  id: string;
  connectorType: string;
  displayName: string;
  icon: string;
  config: Record<string, unknown>;
  health: {
    status: "connected" | "degraded" | "disconnected";
    lastSeen: number;
    errorMessage?: string;
    warnings?: string[];
    updatesAvailable?: boolean;
    updateType?: "bridge" | "lights" | "both";
  };
  deviceCount: number;
  enabled: boolean;
}

export interface SetupStep {
  id: string;
  title: string;
  description: string;
  fields?: ConfigField[];
}

function validFields(fields: ConfigField[]): boolean {
  return Array.isArray(fields) && fields.every(field =>
    typeof field?.id === "string" && typeof field.label === "string" && typeof field.type === "string"
    && (field.options === undefined || (Array.isArray(field.options)
      && field.options.every(option => typeof option?.value === "string" && typeof option.label === "string"))));
}

// Use the same checks for normal refreshes and the setup connection check.
export function enabledConnectors(data: unknown): EnabledConnector[] {
  const list = data as EnabledConnector[];
  if (!Array.isArray(list) || list.some(row => !row?.id || !row.connectorType || typeof row.icon !== "string"
    || typeof row.health?.status !== "string" || !row.config || typeof row.config !== "object")) {
    throw new Error("Invalid connector list");
  }
  return list;
}

export function availableConnectors(data: unknown): ConnectorType[] {
  const types = data as ConnectorType[];
  if (!Array.isArray(types) || types.some(type => !type?.metadata?.id || typeof type.metadata.icon !== "string"
    || !Array.isArray(type.metadata.supportedDeviceTypes) || !validFields(type.configSchema))) {
    throw new Error("Invalid connector types");
  }
  return types;
}

export function setupSteps(data: unknown): SetupStep[] {
  const steps = data as SetupStep[];
  if (!Array.isArray(steps) || !steps.length || steps.some(step => !step?.id || typeof step.description !== "string"
    || (step.fields !== undefined && !validFields(step.fields)))) {
    throw new Error("Invalid setup steps");
  }
  return steps;
}

/** What the API shows instead of a stored secret. Posting it back keeps the secret. */
export const PASSWORD_MASK = "********";

export function connectorErrorText(error: unknown, values: Record<string, unknown>, schema?: ConfigField[]): string {
  // Connector errors can echo credentials. Never render server text for
  // submissions containing a new secret, even when the text was transformed.
  if (!schema || schema.some(field => field.type === "password" && values[field.id] && values[field.id] !== PASSWORD_MASK)) {
    return "Could not confirm the change. Check your settings and refresh the connector list before trying again.";
  }
  return error instanceof Error && error.message ? error.message : "The request failed";
}

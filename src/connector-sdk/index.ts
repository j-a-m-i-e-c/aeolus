/** Private polling prototype. Keep this entry point independent of the host. */
export interface Field {
  id: string;
  label: string;
  type: "text" | "password" | "number" | "boolean";
  required: boolean;
}

export type Config = Readonly<Record<string, unknown>>;
export type SwitchAction = "on" | "off" | "toggle";

interface Observation {
  /** Stable within the instance, independent of display name and config edits. */
  key: string;
  name: string;
  type: string;
  state: Readonly<Record<string, unknown>>;
  /** Unix milliseconds of the actual sample. Omit devices never sampled. */
  observedAt: number;
}

export type Reading = Observation & (
  | { access: "read"; actions?: never; execute?: never }
  | {
      access: "control";
      actions: readonly [SwitchAction, ...SwitchAction[]];
      /** Dispatch once. Resolution does not confirm a physical effect. */
      execute(action: SwitchAction): Promise<void>;
    }
);

export interface Session {
  connect(): Promise<void>;
  discover(signal: AbortSignal): Promise<readonly Reading[]>;
  health(): { status: "connected" | "degraded" | "disconnected"; lastSeen: number };
  update(config: Config): void;
  disconnect(): Promise<void>;
  dispose(): Promise<void>;
}

export interface Definition {
  metadata: {
    id: string;
    displayName: string;
    icon: string;
    description: string;
    supportedDeviceTypes: readonly string[];
  };
  fields: readonly Field[];
  /** Pure and synchronous. Never include field values in errors. */
  validate(config: Config): string[];
  create(context: { readonly instanceId: string; readonly config: Config }): Session;
}

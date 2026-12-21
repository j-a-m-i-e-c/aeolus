// frontend/src/lib/event-contracts-api.ts — checking a draft contracts/events.json (F3-E3).
//
// The server runs the same parser that saves and registration use, so the digests shown
// are the ones an admin approves. Nothing is stored; the route is refused in the public demo.
import { authFetch } from "./auth-fetch";
import { API_URL } from "./env";

export const EVENT_CONTRACTS_PATH = "contracts/events.json";

export interface InspectedEvent {
  name: string;
  version: number;
  description: string | null;
  digest: string;
  schema: ContractSchema;
}
export interface InspectedSubscription {
  alias: string;
  event: string;
  version: number;
  description: string | null;
}
export interface InspectedContracts {
  strict: boolean;
  publishes: InspectedEvent[];
  subscribes: InspectedSubscription[];
}
export interface ContractError {
  path: string;
  line: number;
  column: number;
  message: string;
}
export type InspectResult = { ok: true; contracts: InspectedContracts } | { ok: false; errors: ContractError[] };

/** The schema subset contracts use: enough of JSON Schema to describe a payload. */
export interface ContractSchema {
  type?: string | string[];
  description?: string;
  properties?: Record<string, ContractSchema>;
  required?: string[];
  items?: ContractSchema;
  enum?: unknown[];
  [keyword: string]: unknown;
}

export class EventContractsRequestError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "EventContractsRequestError";
  }
}

export async function inspectEventContracts(source: string, signal?: AbortSignal): Promise<InspectResult> {
  const res = await authFetch(`${API_URL}/api/event-contracts/inspect`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source }),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) {
    let message = `The contracts could not be checked (${res.status})`;
    try {
      const body = (await res.json()) as { error?: unknown };
      if (typeof body.error === "string") message = body.error;
    } catch {
      // keep the generic message
    }
    throw new EventContractsRequestError(message, res.status);
  }
  return (await res.json()) as InspectResult;
}

/**
 * A starting point that changes nothing: with nothing published the project is not strict,
 * so every event it emits today is still allowed after it is saved.
 */
export const CONTRACTS_TEMPLATE = `${JSON.stringify({ formatVersion: 1, publishes: [], subscribes: [] }, null, 2)}\n`;

/** Shown beside an empty file, to copy from. */
export const CONTRACTS_EXAMPLE = JSON.stringify({
  name: "tank.low",
  version: 1,
  description: "The tank crossed its low threshold",
  schema: { type: "object", required: ["levelPercent"], properties: { levelPercent: { type: "number", minimum: 0, maximum: 100 } } },
}, null, 2);

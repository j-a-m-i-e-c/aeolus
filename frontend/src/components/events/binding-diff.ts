// frontend/src/components/events/binding-diff.ts — how the draft's contracts differ from the
// active deployment's, in terms of what saving the draft does to subscriptions (F3-E3 S2).
//
// Bindings and approvals act on the active deployment, never on unsaved edits. The server
// re-evaluates every approval when a deployment is activated (application-events §6.3), so
// these are the consequences an admin should know before saving, not a second rule engine.
import type { InspectedContracts } from "../../lib/event-contracts-api";

export interface ActiveAlias {
  alias: string;
  event: string;
  version: number;
  /** The subscription's status, when one exists. */
  status: string | null;
}

export type AliasChange =
  | { kind: "added"; alias: string; event: string; version: number }
  | { kind: "removed"; alias: string; event: string; version: number; status: string | null }
  | { kind: "changed"; alias: string; from: { event: string; version: number }; to: { event: string; version: number }; status: string | null };

export type PublishChange =
  | { kind: "added"; name: string; version: number }
  | { kind: "removed"; name: string; version: number }
  | { kind: "changed"; name: string; from: { version: number; digest: string }; to: { version: number; digest: string } };

export interface ContractsDiff {
  aliases: AliasChange[];
  /** Null when the active deployment's published events could not be read. */
  publishes: PublishChange[] | null;
}

const EMPTY: InspectedContracts = { strict: false, publishes: [], subscribes: [] };

/**
 * `draft` is the draft's contracts (null when the project has no contracts file, which
 * declares nothing). `activePublishes` is null when they could not be read.
 */
export function diffContracts(activeAliases: readonly ActiveAlias[], activePublishes: InspectedContracts["publishes"] | null, draft: InspectedContracts | null): ContractsDiff {
  const next = draft ?? EMPTY;
  const aliases: AliasChange[] = [];
  for (const active of activeAliases) {
    const drafted = next.subscribes.find((s) => s.alias === active.alias);
    if (!drafted) aliases.push({ kind: "removed", alias: active.alias, event: active.event, version: active.version, status: active.status });
    else if (drafted.event !== active.event || drafted.version !== active.version) {
      aliases.push({ kind: "changed", alias: active.alias, from: { event: active.event, version: active.version }, to: { event: drafted.event, version: drafted.version }, status: active.status });
    }
  }
  for (const drafted of next.subscribes) {
    if (!activeAliases.some((a) => a.alias === drafted.alias)) aliases.push({ kind: "added", alias: drafted.alias, event: drafted.event, version: drafted.version });
  }

  let publishes: PublishChange[] | null = null;
  if (activePublishes) {
    publishes = [];
    for (const active of activePublishes) {
      const drafted = next.publishes.find((p) => p.name === active.name);
      if (!drafted) publishes.push({ kind: "removed", name: active.name, version: active.version });
      // A description-only edit keeps the digest, and so keeps every approval.
      else if (drafted.digest !== active.digest || drafted.version !== active.version) {
        publishes.push({ kind: "changed", name: active.name, from: { version: active.version, digest: active.digest }, to: { version: drafted.version, digest: drafted.digest } });
      }
    }
    for (const drafted of next.publishes) {
      if (!activePublishes.some((p) => p.name === drafted.name)) publishes.push({ kind: "added", name: drafted.name, version: drafted.version });
    }
  }
  return { aliases, publishes };
}

/** One sentence per change: what saving the draft does. */
export function describeAliasChange(change: AliasChange): string {
  const bound = change.kind !== "added" && change.status !== null && change.status !== "withdrawn";
  switch (change.kind) {
    case "added":
      return `${change.alias} (${change.event} v${change.version}) is new in the draft. It can be bound once the project is saved.`;
    case "removed":
      return `${change.alias} is not in the draft. Saving ends its subscription${bound ? " (unavailable)" : ""}; nothing more is delivered for it.`;
    case "changed":
      return `${change.alias} changes from ${change.from.event} v${change.from.version} to ${change.to.event} v${change.to.version}. ${change.status === "approved" ? "Saving makes its subscription stale. Bind it again after saving." : bound ? "Rebind after saving to approve the new declaration." : "Bind the new declaration after saving."}`;
  }
}

export function describePublishChange(change: PublishChange): string {
  switch (change.kind) {
    case "added":
      return `${change.name} v${change.version} is new in the draft. Other automations can bind it once the project is saved.`;
    case "removed":
      return `${change.name} is not published in the draft. Saving ends every approval of it (unavailable).`;
    case "changed":
      return `${change.name} changes contract (v${change.from.version}, digest ${change.from.digest.slice(0, 12)}… to v${change.to.version}, digest ${change.to.digest.slice(0, 12)}…). Saving makes every approval of it stale until an admin approves the new digest.`;
  }
}

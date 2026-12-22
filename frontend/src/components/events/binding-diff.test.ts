import { describe, expect, it } from "vitest";
import type { InspectedContracts } from "../../lib/event-contracts-api";
import { describeAliasChange, describePublishChange, diffContracts, type ActiveAlias } from "./binding-diff";
import { bindingsFor } from "./bindings-access";

const D1 = "a".repeat(64);
const D2 = "b".repeat(64);
const event = (name: string, version: number, digest: string, description: string | null = null) => ({ name, version, digest, description, schema: { type: "number" } });
const ACTIVE: ActiveAlias[] = [
  { alias: "keep", event: "tank.low", version: 1, status: "approved" },
  { alias: "gone", event: "tank.high", version: 1, status: "approved" },
  { alias: "moved", event: "pump.on", version: 1, status: "pending" },
  { alias: "unbound", event: "pump.off", version: 1, status: null },
];
const ACTIVE_PUBLISHES = [event("level", 1, D1, "old words"), event("alarm", 1, D1), event("retired", 1, D1)];

describe("diffContracts", () => {
  it("lists what saving the draft does to each alias and published event", () => {
    const draft: InspectedContracts = {
      strict: true,
      publishes: [event("level", 1, D1, "new words"), event("alarm", 2, D2), event("fresh", 1, D2)],
      subscribes: [
        { alias: "keep", event: "tank.low", version: 1, description: null },
        { alias: "moved", event: "pump.on", version: 2, description: null },
        { alias: "unbound", event: "pump.off", version: 1, description: "reworded" },
        { alias: "added", event: "valve.open", version: 1, description: null },
      ],
    };
    const diff = diffContracts(ACTIVE, ACTIVE_PUBLISHES, draft);
    expect(diff.aliases).toEqual([
      { kind: "removed", alias: "gone", event: "tank.high", version: 1, status: "approved" },
      { kind: "changed", alias: "moved", from: { event: "pump.on", version: 1 }, to: { event: "pump.on", version: 2 }, status: "pending" },
      { kind: "added", alias: "added", event: "valve.open", version: 1 },
    ]);
    // A description-only edit keeps the digest, so it is no change.
    expect(diff.publishes).toEqual([
      { kind: "changed", name: "alarm", from: { version: 1, digest: D1 }, to: { version: 2, digest: D2 } },
      { kind: "removed", name: "retired", version: 1 },
      { kind: "added", name: "fresh", version: 1 },
    ]);
  });

  it("treats a draft without the file as declaring nothing, and unreadable publishes as unknown", () => {
    const diff = diffContracts(ACTIVE.slice(0, 1), null, null);
    expect(diff.aliases).toEqual([{ kind: "removed", alias: "keep", event: "tank.low", version: 1, status: "approved" }]);
    expect(diff.publishes).toBeNull();
    expect(diffContracts([], [], { strict: false, publishes: [], subscribes: [] })).toEqual({ aliases: [], publishes: [] });
  });

  it("says what each change means", () => {
    expect(describeAliasChange({ kind: "added", alias: "a", event: "e", version: 1 })).toMatch(/can be bound once the project is saved/);
    expect(describeAliasChange({ kind: "removed", alias: "a", event: "e", version: 1, status: "approved" })).toMatch(/ends its subscription \(unavailable\)/);
    expect(describeAliasChange({ kind: "removed", alias: "a", event: "e", version: 1, status: null })).not.toMatch(/unavailable/);
    expect(describeAliasChange({ kind: "removed", alias: "a", event: "e", version: 1, status: "withdrawn" })).not.toMatch(/unavailable/);
    expect(describeAliasChange({ kind: "changed", alias: "a", from: { event: "e", version: 1 }, to: { event: "e", version: 2 }, status: "approved" })).toMatch(/makes its subscription stale\. Bind it again/);
    expect(describeAliasChange({ kind: "changed", alias: "a", from: { event: "e", version: 1 }, to: { event: "e", version: 2 }, status: null })).toMatch(/Bind the new declaration/);
    expect(describeAliasChange({ kind: "changed", alias: "a", from: { event: "e", version: 1 }, to: { event: "e", version: 2 }, status: "pending" })).toMatch(/Rebind after saving/);
    expect(describePublishChange({ kind: "added", name: "n", version: 1 })).toMatch(/Other automations can bind it/);
    expect(describePublishChange({ kind: "removed", name: "n", version: 1 })).toMatch(/ends every approval of it/);
    expect(describePublishChange({ kind: "changed", name: "n", from: { version: 1, digest: D1 }, to: { version: 1, digest: D2 } })).toMatch(/aaaaaaaaaaaa… to v1, digest bbbbbbbbbbbb…\). Saving makes every approval of it stale/);
  });
});

describe("bindingsFor", () => {
  it("offers the bindings only for a saved automation, to a real admin, outside the public demo", () => {
    expect(bindingsFor("a1", { isAdmin: true, publicDemo: false, unsavedChanges: true })).toEqual({ automationId: "a1", unsavedChanges: true });
    expect(bindingsFor("a1", { isAdmin: false, publicDemo: false, unsavedChanges: false })).toBeUndefined();
    expect(bindingsFor("a1", { isAdmin: true, publicDemo: true, unsavedChanges: false })).toBeUndefined();
    expect(bindingsFor(null, { isAdmin: true, publicDemo: false, unsavedChanges: false })).toBeUndefined();
    expect(bindingsFor(undefined, { isAdmin: true, publicDemo: false, unsavedChanges: false })).toBeUndefined();
    expect(bindingsFor("", { isAdmin: true, publicDemo: false, unsavedChanges: false })).toBeUndefined();
  });
});

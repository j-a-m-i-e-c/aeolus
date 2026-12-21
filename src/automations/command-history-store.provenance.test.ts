// src/automations/command-history-store.provenance.test.ts — F3-E2-C3: the four trigger
// provenance columns of migration 029 are written and read back, and a database from
// before 029 keeps working without them.
import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { CommandHistoryStore, type CommandRecord } from "./command-history-store.js";

const base = (commandId: string, extra: Partial<CommandRecord> = {}): CommandRecord => ({
  commandId, correlationId: `k-${commandId}`, sourceKind: "automation", ruleId: "r", targetDeviceId: "d", actionType: "on",
  effectiveTier: "DISPATCHED", lifecycleState: "REQUESTED", requestedAt: 1, ...extra,
});

describe("trigger provenance on command records", () => {
  it("records a trusted event's provenance, an MQTT claim, and nothing when none is known", () => {
    const db = new Database(":memory:");
    runMigrations(db, migrations, { skipCheckpoint: true });
    const store = new CommandHistoryStore(db);
    store.create(base("trusted", { triggerProvenance: "host", triggerDeploymentGeneration: 3, triggerCauseProvenance: "mqtt", triggerSubscriptionId: "s1" }));
    store.create(base("claimed", { triggerProvenance: "mqtt" }));
    store.create(base("unknown"));
    expect(store.get("trusted")).toMatchObject({ triggerProvenance: "host", triggerDeploymentGeneration: 3, triggerCauseProvenance: "mqtt", triggerSubscriptionId: "s1" });
    expect(store.get("claimed")).toMatchObject({ triggerProvenance: "mqtt" });
    expect(store.get("claimed")).not.toHaveProperty("triggerSubscriptionId");
    expect(store.get("unknown")).not.toHaveProperty("triggerProvenance");
  });

  it("works on a database from before migration 029", () => {
    const db = new Database(":memory:");
    runMigrations(db, migrations.filter((m) => m.id <= 28), { skipCheckpoint: true });
    const store = new CommandHistoryStore(db);
    store.create(base("old", { triggerProvenance: "host" }));
    expect(store.get("old")).not.toHaveProperty("triggerProvenance");
  });
});

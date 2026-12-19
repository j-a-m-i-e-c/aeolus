// src/project-deployments/deployment-store.test.ts — capture, deterministic retention,
// pinning that always leaves room for the next save, explicit quota refusal that rolls
// the whole save back, and immutability.
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { createDeploymentStore, DeploymentPinError, DeploymentQuotaError, DEPLOYMENT_LIMITS, type DeploymentLimits } from "./deployment-store.js";

let db: DatabaseType;
let clock: number;
beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db, migrations, { skipCheckpoint: true });
  clock = 1000;
});
afterEach(() => db.close());

const store = (limits: Partial<DeploymentLimits> = {}) => createDeploymentStore(db, { limits, now: () => ++clock });
function addAutomation(id: string, ruleType = "script") {
  db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at, revision) VALUES (?, ?, 't', ?, 1, 1, 1)").run(id, id, ruleType);
  if (ruleType === "script") db.prepare("INSERT INTO automation_projects (automation_id, logic_entry, created_at, updated_at) VALUES (?, 'logic/index.ts', 1, 1)").run(id);
}
/** A save as the routes make it: change the source, advance the revision, capture, in one transaction. */
function save(s: ReturnType<typeof store>, id: string, content: string, origin: "created" | "source" = "source", activate = false) {
  return db.transaction(() => {
    db.prepare("DELETE FROM automation_project_files WHERE automation_id = ?").run(id);
    db.prepare("INSERT INTO automation_project_files (automation_id, path, content, created_at, updated_at) VALUES (?, 'logic/index.ts', ?, 1, 1)").run(id, content);
    db.prepare("UPDATE automation_rules SET revision = revision + 1 WHERE id = ?").run(id);
    return s.capture(id, { origin, actor: "u1", ...(activate ? { activate } : {}) });
  })();
}
const generations = (id: string) => (db.prepare("SELECT generation FROM project_deployments WHERE automation_id = ? ORDER BY generation").all(id) as Array<{ generation: number }>).map((r) => r.generation);
const fileOf = (id: string) => (db.prepare("SELECT content FROM automation_project_files WHERE automation_id = ?").get(id) as { content: string } | undefined)?.content;
const revisionOf = (id: string) => (db.prepare("SELECT revision FROM automation_rules WHERE id = ?").get(id) as { revision: number }).revision;
const sized = (bytes: number, tag: string) => `// ${tag}\n${"x".repeat(bytes)}`;
/** The stored size of one deployment holding `sized(bytes, tag)`, measured rather than assumed. */
function unitBytes(bytes: number): number {
  const probe = createDeploymentStore(db);
  addAutomation("probe");
  save(probe, "probe", sized(bytes, "p0"), "created");
  const size = probe.usage("probe").bytes;
  db.prepare("DELETE FROM automation_rules WHERE id = 'probe'").run();
  return size;
}

describe("deployment store", () => {
  it("has the approved limits", () => {
    expect(DEPLOYMENT_LIMITS).toEqual({ perAutomationCount: 25, perAutomationBytes: 8 * 1024 * 1024, installationBytes: 128 * 1024 * 1024, pinReserveBytes: 1024 * 1024 });
  });

  it("captures only inside a transaction, numbers generations, and records the revision the save produced", () => {
    const s = store();
    addAutomation("a1");
    expect(() => s.capture("a1", { origin: "created", actor: "u1" })).toThrow(/inside the save's transaction/);
    expect(save(s, "a1", "one", "created")).toMatchObject({ generation: 1, created: true });
    expect(save(s, "a1", "two")).toMatchObject({ generation: 2, created: true });
    const [newest, first] = s.list("a1");
    expect(newest).toMatchObject({ generation: 2, origin: "source", authoringRevision: 3, current: true, pinned: false, createdBy: "u1" });
    expect(first).toMatchObject({ generation: 1, origin: "created", authoringRevision: 2, current: false });
    expect(s.get("a1", 1)!.content.project.files).toEqual([{ path: "logic/index.ts", content: "one" }]);
    expect(s.get("a1", 9)).toBeNull();
    expect(s.newest("a1")!.fingerprint).toBe(s.currentContent("a1")!.fingerprint);
  });

  it("records nothing when the content equals the newest deployment, and nothing for a form rule", () => {
    const s = store();
    addAutomation("a1");
    save(s, "a1", "one", "created");
    expect(save(s, "a1", "one")).toMatchObject({ generation: 1, created: false });
    expect(generations("a1")).toEqual([1]);
    // Returning to older content is a change from the newest, so it is a new generation.
    save(s, "a1", "two");
    expect(save(s, "a1", "one")).toMatchObject({ generation: 3, created: true });
    addAutomation("form", "form");
    expect(db.transaction(() => s.capture("form", { origin: "created", actor: "u1" }))()).toBeNull();
    expect(s.currentContent("form")).toBeNull();
  });

  it("prunes an automation's oldest unprotected deployments past the count limit, keeping pinned and newest", () => {
    const s = store({ perAutomationCount: 3 });
    addAutomation("a1");
    save(s, "a1", "g1", "created");
    s.setPinned("a1", 1, true);
    for (const n of [2, 3, 4, 5]) save(s, "a1", `g${n}`);
    expect(generations("a1")).toEqual([1, 4, 5]);
    // Generations are never reused after pruning.
    save(s, "a1", "g6");
    expect(generations("a1")).toEqual([1, 5, 6]);
  });

  it("prunes by bytes per automation, oldest first", () => {
    const s = store({ perAutomationBytes: 3000, pinReserveBytes: 0 });
    addAutomation("a1");
    for (const n of [1, 2, 3, 4]) save(s, "a1", sized(900, `g${n}`), n === 1 ? "created" : "source");
    expect(generations("a1")).toEqual([3, 4]);
    expect(s.usage("a1").bytes).toBeLessThanOrEqual(3000);
  });

  it("prunes across the installation by creation time, then automation, then generation", () => {
    const s = store({ installationBytes: Math.floor(unitBytes(1000) * 4.5), pinReserveBytes: 0 });
    for (const id of ["b", "a"]) addAutomation(id);
    save(s, "b", sized(1000, "b1"), "created");
    save(s, "a", sized(1000, "a1"), "created");
    save(s, "b", sized(1000, "b2"));
    save(s, "a", sized(1000, "a2"));
    // Four of ~1 KiB fit; the fifth removes the oldest unprotected: b's generation 1.
    save(s, "a", sized(1000, "a3"));
    expect([generations("a"), generations("b")]).toEqual([[1, 2, 3], [2]]);
    save(s, "b", sized(1000, "b3"));
    expect([generations("a"), generations("b")]).toEqual([[2, 3], [2, 3]]);
  });

  it("refuses a save when only protected history remains, and keeps nothing of it", () => {
    const s = store({ installationBytes: Math.floor(unitBytes(1000) * 3.5), pinReserveBytes: 0 });
    addAutomation("a");
    addAutomation("b");
    save(s, "a", sized(1000, "a1"), "created");
    s.setPinned("a", 1, true);
    save(s, "b", sized(1000, "b1"), "created");
    const before = { rows: db.prepare("SELECT * FROM project_deployments ORDER BY id").all(), file: fileOf("a"), revision: revisionOf("a") };
    let refused: unknown;
    try {
      save(s, "a", sized(2000, "a2"));
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(DeploymentQuotaError);
    expect(refused).toMatchObject({ statusCode: 409, limit: "installation-bytes", details: { reason: "history-full", limit: "installation-bytes" } });
    // The save's own writes, and any pruning, rolled back with it.
    expect(db.prepare("SELECT * FROM project_deployments ORDER BY id").all()).toEqual(before.rows);
    expect([fileOf("a"), revisionOf("a")]).toEqual([before.file, before.revision]);
    // Unpinning makes room, and the same save then succeeds.
    s.setPinned("a", 1, false);
    expect(save(s, "a", sized(2000, "a2"))).toMatchObject({ generation: 2, created: true });
    expect(generations("a")).toEqual([2]);
  });

  it("refuses an automation's save when its pinned history fills its own byte limit", () => {
    const s = store({ perAutomationBytes: Math.floor(unitBytes(1000) * 2.5), pinReserveBytes: 0 });
    addAutomation("a");
    save(s, "a", sized(1000, "a1"), "created");
    s.setPinned("a", 1, true);
    save(s, "a", sized(1000, "a2"));
    s.setPinned("a", 2, true);
    expect(() => save(s, "a", sized(1000, "a3"))).toThrow(DeploymentQuotaError);
    expect(generations("a")).toEqual([1, 2]);
  });

  it("limits pins so the next save always has room in the automation", () => {
    const s = store({ perAutomationCount: 3 });
    addAutomation("a");
    for (const n of [1, 2, 3]) save(s, "a", `g${n}`, n === 1 ? "created" : "source");
    s.setPinned("a", 1, true);
    s.setPinned("a", 2, true);
    expect(() => s.setPinned("a", 3, true)).toThrow(DeploymentPinError);
    expect(() => s.setPinned("a", 3, true)).toThrow(/At most 2 versions/);
    // With the maximum pinned, saves still succeed by pruning the unpinned one.
    save(s, "a", "g4");
    save(s, "a", "g5");
    expect(generations("a")).toEqual([1, 2, 5]);
    // Pinning an already pinned one, and unpinning, always work.
    expect(s.setPinned("a", 1, true)!.pinned).toBe(true);
    expect(s.setPinned("a", 2, false)!.pinned).toBe(false);
    expect(s.setPinned("a", 99, true)).toBeNull();
  });

  it("refuses a pin that would leave less than the reserve under either byte limit", () => {
    const s = store({ perAutomationBytes: 3000, installationBytes: 100_000, pinReserveBytes: 1500 });
    addAutomation("a");
    save(s, "a", sized(1000, "a1"), "created");
    save(s, "a", sized(100, "a2"));
    // The newest (a2, small) is protected already, so pinning it fits; pinning a1 as well
    // would put protected bytes (a1 + a2) over the 1500 the reserve allows.
    expect(s.setPinned("a", 2, true)!.pinned).toBe(true);
    expect(() => s.setPinned("a", 1, true)).toThrow(/too little room in this automation's history/);

    // Installation-wide, with b alone: protected is the newest (b2, small), and pinning b1
    // would leave less than one b1 of room.
    db.prepare("DELETE FROM automation_rules WHERE id = 'a'").run();
    const unit = unitBytes(1000);
    const wide = store({ installationBytes: Math.floor(unit * 2.2), pinReserveBytes: unit });
    addAutomation("b");
    save(wide, "b", sized(1000, "b1"), "created");
    save(wide, "b", sized(100, "b2"));
    expect(() => wide.setPinned("b", 1, true)).toThrow(/too little room in this installation/);
    // The newest is already protected, so pinning it takes no installation room.
    expect(wide.setPinned("b", 2, true)!.pinned).toBe(true);
  });

  it("counts an unpinned newest deployment as protected when checking a pin against the automation reserve", () => {
    const unit = unitBytes(1000);
    // Room for three deployments; with the reserve, protected bytes may reach 2.5 of them.
    const reserve = 1000;
    const s = store({ perAutomationBytes: Math.floor(unit * 2.5) + reserve, pinReserveBytes: reserve });
    addAutomation("a");
    for (const n of [1, 2, 3]) save(s, "a", sized(1000, `g${n}`), n === 1 ? "created" : "source");
    expect(generations("a")).toEqual([1, 2, 3]);
    // Pinned g1 plus the unpinned newest g3 already take two units.
    expect(s.setPinned("a", 1, true)!.pinned).toBe(true);
    // Pinned bytes alone (g1 + g2) would fit; with the newest counted, the reserve would be broken.
    expect(() => s.setPinned("a", 2, true)).toThrow(/too little room in this automation's history/);
    expect(s.get("a", 2)!.pinned).toBe(false);
    // Pinning the newest adds nothing: it is already protected.
    expect(s.setPinned("a", 3, true)!.pinned).toBe(true);
    expect(() => s.setPinned("a", 2, true)).toThrow(/too little room in this automation's history/);
  });

  it("keeps an installed automation's original provenance on later deployments, unless the caller states it", () => {
    const s = store();
    addAutomation("w");
    const digest = "c".repeat(64);
    db.prepare(`INSERT INTO automation_package_metadata (automation_id, package_id, name, version, requirements, updated_by, updated_at, installed_from_digest)
      VALUES ('w', 'com.example.water', 'Water', '1.0.0', '{"roles":[],"connectors":[]}', 'u1', 1, ?)`).run(digest);
    db.transaction(() => s.capture("w", { origin: "installed", actor: "u1", provenanceDigest: digest }))();
    save(s, "w", "edited");
    db.transaction(() => {
      db.prepare("UPDATE automation_package_metadata SET version = '1.1.0' WHERE automation_id = 'w'").run();
      return s.capture("w", { origin: "metadata", actor: "u1" });
    })();
    expect(s.list("w").map((d) => [d.origin, d.provenanceDigest])).toEqual([["metadata", digest], ["source", digest], ["installed", digest]]);
    // Provenance is where it came from, not a fingerprint of the later source.
    expect(s.list("w").every((d) => d.fingerprint !== digest)).toBe(true);
    // An automation authored here has none.
    addAutomation("local");
    save(s, "local", "mine", "created");
    expect(s.newest("local")!.provenanceDigest).toBeNull();
  });

  it("keeps content immutable: only pinned may change, and history goes with the automation", () => {
    const s = store();
    addAutomation("a1");
    save(s, "a1", "one", "created");
    for (const column of ["content", "fingerprint", "origin", "generation", "authoring_revision", "created_by", "provenance_digest"]) {
      const value = column === "generation" || column === "authoring_revision" ? 9 : column === "fingerprint" || column === "provenance_digest" ? "b".repeat(64) : column === "origin" ? "source" : "changed";
      expect(() => db.prepare(`UPDATE project_deployments SET ${column} = ?`).run(value), column).toThrow(/immutable/);
    }
    expect(() => db.prepare("UPDATE project_deployments SET pinned = 1").run()).not.toThrow();
    db.prepare("DELETE FROM automation_rules WHERE id = 'a1'").run();
    expect(generations("a1")).toEqual([]);
  });

  it("pages newest first and reports usage", () => {
    const s = store();
    addAutomation("a1");
    for (const n of [1, 2, 3, 4, 5]) save(s, "a1", `g${n}`, n === 1 ? "created" : "source");
    expect(s.list("a1", { limit: 2 }).map((d) => d.generation)).toEqual([5, 4]);
    expect(s.list("a1", { before: 4, limit: 2 }).map((d) => d.generation)).toEqual([3, 2]);
    expect(s.list("a1", { limit: 1000 })).toHaveLength(5);
    s.setPinned("a1", 2, true);
    expect(s.usage("a1")).toMatchObject({ count: 5, pinnedCount: 1, limits: DEPLOYMENT_LIMITS });
    expect(s.usage("a1").bytes).toBe(s.usage("a1").installationBytes);
  });

  describe("the active deployment (F2-D2)", () => {
    const pointer = (id: string) => db.prepare("SELECT active_deployment_id FROM automation_rules WHERE id = ?").pluck().get(id) as string | null;
    const idOf = (id: string, generation: number) => db.prepare("SELECT id FROM project_deployments WHERE automation_id = ? AND generation = ?").pluck().get(id, generation) as string;

    it("activating moves the pointer before retention, so the version it replaces can be pruned", () => {
      const s = store({ perAutomationCount: 2 });
      addAutomation("a1");
      expect(save(s, "a1", "one", "created", true)).toMatchObject({ generation: 1, deploymentId: idOf("a1", 1) });
      save(s, "a1", "two", "source", true);
      save(s, "a1", "three", "source", true);
      expect(generations("a1")).toEqual([2, 3]);
      expect(pointer("a1")).toBe(idOf("a1", 3));
      // An unchanged save activates the newest deployment it matches.
      db.prepare("UPDATE automation_rules SET active_deployment_id = NULL WHERE id = 'a1'").run();
      expect(save(s, "a1", "three", "source", true)).toMatchObject({ created: false, generation: 3, deploymentId: idOf("a1", 3) });
      expect(pointer("a1")).toBe(idOf("a1", 3));
    });

    it("never prunes an active deployment that is not the newest, per automation", () => {
      const s = store({ perAutomationCount: 2 });
      addAutomation("a1");
      save(s, "a1", "one", "created", true);
      save(s, "a1", "two", "source", true);
      // Active, but no longer newest: as after a restore that records nothing yet.
      db.prepare("UPDATE automation_rules SET active_deployment_id = ? WHERE id = 'a1'").run(idOf("a1", 1));
      save(s, "a1", "three");
      expect(generations("a1")).toEqual([1, 3]);
      expect(pointer("a1")).toBe(idOf("a1", 1));
      expect(s.list("a1").map((d) => [d.generation, d.current])).toEqual([[3, false], [1, true]]);
    });

    it("records a restore's note and lineage, and lists them", () => {
      const s = store();
      addAutomation("a1");
      save(s, "a1", "one", "created", true);
      save(s, "a1", "two", "source", true);
      const restored = db.transaction(() => {
        db.prepare("UPDATE automation_project_files SET content = 'one' WHERE automation_id = 'a1'").run();
        return s.capture("a1", { origin: "restored", actor: "u1", restoredFromGeneration: 1, note: "v2 broke the pump schedule", activate: true });
      })();
      expect(restored).toMatchObject({ generation: 3, created: true });
      expect(s.list("a1").map((d) => [d.generation, d.origin, d.restoredFromGeneration, d.note, d.current])).toEqual([
        [3, "restored", 1, "v2 broke the pump schedule", true],
        [2, "source", null, null, false],
        [1, "created", null, null, false],
      ]);
      expect(s.get("a1", 3)!.note).toBe("v2 broke the pump schedule");
    });

    it("skips another automation's active deployment when pruning across the installation", () => {
      const unit = unitBytes(4_000);
      const s = store({ installationBytes: unit * 3 + Math.floor(unit / 2), pinReserveBytes: 0 });
      addAutomation("a1");
      save(s, "a1", sized(4_000, "a1"), "created", true);
      save(s, "a1", sized(4_000, "a2"), "source", true);
      db.prepare("UPDATE automation_rules SET active_deployment_id = ? WHERE id = 'a1'").run(idOf("a1", 1));
      addAutomation("b1");
      save(s, "b1", sized(4_000, "b1"), "created", true);
      // Over the limit: the oldest deployment is a1's generation 1, which is active.
      save(s, "b1", sized(4_000, "b2"), "source", true);
      expect(generations("a1")).toEqual([1, 2]);
      expect(generations("b1")).toEqual([2]);
    });
  });
});

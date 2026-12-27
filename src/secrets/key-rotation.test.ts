// src/secrets/key-rotation.test.ts — root key rotation, its recovery at every stage
// boundary, and pruning (H2c). Crashes here are injected exceptions;
// __integration__/secrets-rotation-crash.integration.test.ts kills real processes at the same points.
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readBinding } from "./binding.js";
import { connectorContext, sealSecret, settingContext } from "./envelope.js";
import { SecretsUnavailableError } from "./errors.js";
import { activeKey, generateKeyring, keyById, loadKeyring, replaceKeyringAtomic } from "./keyring.js";
import { createJournal, journalDir, JournalWriter, readJournal } from "../access/journal.js";
import { pruneKeys, readRotationMarker, rotateKey, ROTATION_SETTING, type PrunePoint, type RotationPoint } from "./key-rotation.js";
import { findUnrecognisedEnvelopes } from "./locations.js";
import { openDatabaseExclusive } from "./offline.js";
import { writeSecretSetting } from "./secret-store.js";
import { startSecrets } from "./startup.js";
import { createInstallation, decryptAll, envelopeKeyIds, keyStatuses, lookup, removeInstallation, temporaryFiles, type Installation } from "../__test-helpers__/h2c-fixtures.js";

class Crash extends Error {}
type CrashPoint = RotationPoint | PrunePoint;
const crashAt = (target: CrashPoint) => (point: CrashPoint) => { if (point === target) throw new Crash(point); };

let inst: Installation;
let db: Database.Database;
beforeEach(() => {
  inst = createInstallation();
  db = new Database(inst.dbPath);
});
afterEach(() => {
  if (db.open) db.close();
  removeInstallation(inst);
});

const ring = () => loadKeyring(inst.keyringFile);

/** An envelope under `keyId`, stored outside every recognised secret location. Returns where, as messages name it. */
const UNRECOGNISED: Record<string, (envelope: string) => string> = {
  "a registered connector's non-password field": (envelope) => {
    const row = db.prepare("SELECT config FROM connectors WHERE id = ?").get(inst.fixture.hueId) as { config: string };
    db.prepare("UPDATE connectors SET config = ? WHERE id = ?").run(JSON.stringify({ ...JSON.parse(row.config), legacyToken: envelope }), inst.fixture.hueId);
    return `connector ${inst.fixture.hueId} field legacyToken`;
  },
  "a nested connector value": (envelope) => {
    const row = db.prepare("SELECT config FROM connectors WHERE id = ?").get(inst.fixture.hueId) as { config: string };
    db.prepare("UPDATE connectors SET config = ? WHERE id = ?").run(JSON.stringify({ ...JSON.parse(row.config), bridge: { keys: [envelope] } }), inst.fixture.hueId);
    return `connector ${inst.fixture.hueId} field bridge.keys[0]`;
  },
  "a connector of an unregistered type": (envelope) => {
    db.prepare("INSERT INTO connectors (id, connector_type, enabled, config, created_at, updated_at) VALUES ('c9', 'retired-type', 1, ?, 1, 1)").run(JSON.stringify({ token: envelope }));
    return "connector c9 field token";
  },
  "an unexpected system setting": (envelope) => {
    db.prepare("INSERT INTO system_settings (key, value) VALUES ('legacy_token', ?)").run(envelope);
    return "setting legacy_token";
  },
  "a malformed connector configuration": (envelope) => {
    db.prepare("INSERT INTO connectors (id, connector_type, enabled, config, created_at, updated_at) VALUES ('c8', 'hue', 1, ?, 1, 1)").run(`{"apiKey": "${envelope}", broken`);
    return "connector c8 (unreadable configuration)";
  },
};
function plantUnrecognised(kind: string, keyId: string): string {
  const envelope = sealSecret("stray", keyById(ring(), keyId)!, "connector-secret", connectorContext("stray", "field"));
  return UNRECOGNISED[kind]!(envelope);
}
const start = (rotationFault?: (point: RotationPoint) => void) => startSecrets(db, inst.dbPath, lookup, {}, { rotationFault });
const rotate = (fault?: (point: RotationPoint) => void, now?: number) => rotateKey(db, inst.keyringFile, { lookup, fault, now });
const expectOriginalValues = () => expect(decryptAll(db, ring())).toEqual(inst.fixture.secrets);
const allUnder = (keyId: string) => [...envelopeKeyIds(db).values()].every((id) => id === keyId);

function refused(work: () => unknown): string {
  try { work(); } catch (error) { if (error instanceof SecretsUnavailableError) return error.message; throw error; }
  throw new Error("expected a refusal");
}

describe("rotate", () => {
  it("re-encrypts every secret under a new key, keeps every value, retires the old key and binds the new one", () => {
    const before = activeKey(ring()).id;
    const report = rotate();
    expect(report).toMatchObject({ outcome: "rotated", fromKeyId: before, reencrypted: inst.fixture.secrets.size });
    expect(keyStatuses(inst.keyringFile)).toEqual({ [before]: "retired", [report.toKeyId]: "active" });
    expect(allUnder(report.toKeyId)).toBe(true);
    expectOriginalValues();
    expect(readBinding(db)!.keys.map((key) => key.id)).toEqual([before, report.toKeyId]);
    expect(readRotationMarker(db)).toBeNull();
    expect(start().rotation).toEqual({ action: "none" });
  });

  it("rotate → restart → rotate again keeps every value and every retired key", () => {
    const first = rotate();
    start();
    const second = rotate();
    expect(Object.values(keyStatuses(inst.keyringFile))).toEqual(["retired", "retired", "active"]);
    expect(second.fromKeyId).toBe(first.toKeyId);
    expect(start().rotation.action).toBe("none");
    expectOriginalValues();
  });

  it("never prints, returns or logs a value: the report holds key ids and counts only", () => {
    const report = JSON.stringify(rotate());
    for (const value of inst.fixture.secrets.values()) expect(report.includes(value)).toBe(false);
    for (const key of ring().keys) expect(report.includes(key.key)).toBe(false);
  });

  it("refuses a database that is not fully encrypted", () => {
    db.prepare("UPDATE system_settings SET value = 'plain' WHERE key = 'jwt_secret'").run();
    expect(refused(() => rotate())).toMatch(/hold plaintext/);
    expect(ring().keys).toHaveLength(1);
  });

  it.each(Object.keys(UNRECOGNISED))("refuses, changing nothing, while an encrypted value is outside the recognised locations: %s", (kind) => {
    const where = plantUnrecognised(kind, activeKey(ring()).id);
    const before = { keyring: fs.readFileSync(inst.keyringFile, "utf8"), values: decryptAll(db, ring()) };
    const message = refused(() => rotate());
    const reason = `outside the recognised secret locations (${where})`;
    expect(message).toContain(reason);
    expect(message.slice(message.indexOf(reason) + reason.length)).toContain("Nothing was changed");
    expect(fs.readFileSync(inst.keyringFile, "utf8")).toBe(before.keyring);
    expect(decryptAll(db, ring())).toEqual(before.values);
    expect(readRotationMarker(db)).toBeNull();
  });

  it("finds nothing unrecognised in valid configurations, which rotate unchanged", () => {
    expect(findUnrecognisedEnvelopes(db, lookup)).toEqual([]);
    const kasa = db.prepare("SELECT config FROM connectors WHERE id = ?").get(inst.fixture.kasaId);
    rotate();
    expect(db.prepare("SELECT config FROM connectors WHERE id = ?").get(inst.fixture.kasaId)).toEqual(kasa);
    expectOriginalValues();
  });

  it("refuses a malformed binding, a missing keyring and a database not yet bound", () => {
    db.prepare("UPDATE system_settings SET value = '{' WHERE key = 'secrets_binding'").run();
    expect(refused(() => rotate())).toMatch(/not valid JSON/);
    db.prepare("DELETE FROM system_settings WHERE key = 'secrets_binding' OR value LIKE 'aeolus-enc:%'").run();
    db.prepare("DELETE FROM connectors").run();
    const unbound = { ...ring() };
    delete unbound.boundAt;
    fs.writeFileSync(inst.keyringFile, JSON.stringify(unbound), { mode: 0o600 });
    expect(refused(() => rotate())).toMatch(/not bound to the keyring yet/);
    fs.rmSync(inst.keyringFile);
    expect(refused(() => rotate())).toMatch(/does not exist/);
  });

  it("refuses a file that is not a database", () => {
    const file = path.join(inst.root, "not-a.db");
    fs.writeFileSync(file, "this is not SQLite at all, just some text padding it out ".repeat(20));
    expect(() => openDatabaseExclusive(file)).toThrow(/not a database/);
  });
});

// What startup does after a crash at each point, and that `rotate` then finishes.
const beforeCommit: RotationPoint[] = ["after-r1", "r2-partial", "r2-before-commit"];
const afterCommit: RotationPoint[] = ["after-r2", "r3-temp-written", "r3-previous-copied"];

describe("interrupted rotation", () => {
  it.each(beforeCommit)("crash at %s: no secret uses the pending key; startup keeps the old key, and rotate resumes", (point) => {
    const old = activeKey(ring()).id;
    expect(() => rotate(crashAt(point))).toThrow(Crash);
    const pending = ring().keys.find((key) => key.status === "pending")!.id;
    expect(allUnder(old)).toBe(true);
    expect(readRotationMarker(db)).toBeNull();
    expect(start().rotation).toEqual({ action: "pending-unused", pendingKeyId: pending });
    expect(keyStatuses(inst.keyringFile)[pending]).toBe("pending");
    expectOriginalValues();
    expect(rotate()).toMatchObject({ outcome: "resumed", fromKeyId: old, toKeyId: pending, reencrypted: inst.fixture.secrets.size });
    expect(keyStatuses(inst.keyringFile)).toEqual({ [old]: "retired", [pending]: "active" });
    expectOriginalValues();
  });

  it.each(afterCommit)("crash at %s: the re-encryption committed; startup verifies every secret, then promotes the key", (point) => {
    const old = activeKey(ring()).id;
    expect(() => rotate(crashAt(point))).toThrow(Crash);
    const pending = ring().keys.find((key) => key.status === "pending")!.id;
    expect(allUnder(pending)).toBe(true);
    const result = start();
    expect(result.rotation).toEqual({ action: "completed", fromKeyId: old, toKeyId: pending });
    expect(result.keyring.keys.find((key) => key.status === "active")!.id).toBe(pending);
    expect(keyStatuses(inst.keyringFile)).toEqual({ [old]: "retired", [pending]: "active" });
    expect(readRotationMarker(db)).toBeNull();
    expect(temporaryFiles(inst.secretsDir)).toEqual([]);
    expectOriginalValues();
  });

  it("crash after R3 (keyring promoted, marker left): startup clears the marker; nothing else changes", () => {
    expect(() => rotate(crashAt("after-r3"))).toThrow(Crash);
    const statuses = keyStatuses(inst.keyringFile);
    expect(Object.values(statuses).sort()).toEqual(["active", "retired"]);
    expect(start().rotation.action).toBe("completed");
    expect(keyStatuses(inst.keyringFile)).toEqual(statuses);
    expect(readRotationMarker(db)).toBeNull();
    expectOriginalValues();
  });

  it("the same states are finished by rotate instead of startup", () => {
    expect(() => rotate(crashAt("after-r2"))).toThrow(Crash);
    expect(rotate()).toMatchObject({ outcome: "resumed", reencrypted: 0 });
    expect(Object.values(keyStatuses(inst.keyringFile)).sort()).toEqual(["active", "retired"]);
    expect(() => rotate(crashAt("after-r3"))).toThrow(Crash);
    expect(rotate()).toMatchObject({ outcome: "resumed", reencrypted: 0 });
    expect(readRotationMarker(db)).toBeNull();
    expectOriginalValues();
  });

  it("repeated crashes while startup finishes the rotation: each restart continues from where the last stopped", () => {
    expect(() => rotate(crashAt("after-r2"))).toThrow(Crash);
    const pending = ring().keys.find((key) => key.status === "pending")!.id;
    // Startup reports any failure while finishing as "secrets unavailable" (fail closed).
    expect(() => start(crashAt("r3-temp-written"))).toThrow(/could not be completed \(r3-temp-written\)/);
    expect(() => start(crashAt("r3-previous-copied"))).toThrow(/could not be completed/);
    expect(() => start(crashAt("after-r3"))).toThrow(/could not be completed/);
    expect(keyStatuses(inst.keyringFile)[pending]).toBe("active");
    expect(start().rotation.action).toBe("completed");
    expect(start().rotation.action).toBe("none");
    expect(temporaryFiles(inst.secretsDir)).toEqual([]);
    expectOriginalValues();
  });

  it("a secret written while the rotation is incomplete is sealed under the active key and re-encrypted when it resumes", () => {
    const old = activeKey(ring()).id;
    expect(() => rotate(crashAt("after-r1"))).toThrow(Crash);
    start();
    writeSecretSetting(db, "mqtt_backend_password", "written-during-rotation");
    expect(envelopeKeyIds(db).get("setting:mqtt_backend_password")).toBe(old);
    const report = rotate();
    expect(allUnder(report.toKeyId)).toBe(true);
    expect(decryptAll(db, ring()).get("setting:mqtt_backend_password")).toBe("written-during-rotation");
  });

  it("refuses to run while another connection (the backend) has the database open", () => {
    db.close();
    const backend = new Database(inst.dbPath);
    backend.prepare("SELECT 1 FROM system_settings LIMIT 1").get();
    expect(refused(() => openDatabaseExclusive(inst.dbPath))).toMatch(/in use.*Stop the backend/s);
    backend.close();
    const offline = openDatabaseExclusive(inst.dbPath);
    const late = new Database(inst.dbPath, { timeout: 0 });
    expect(() => late.prepare("SELECT 1 FROM system_settings").get()).toThrow(/locked|busy/i);
    late.close();
    offline.close();
    db = new Database(inst.dbPath);
  });
});

describe("startup fails closed instead of promoting an unverified key", () => {
  function interrupted(): { old: string; pending: string } {
    const old = activeKey(ring()).id;
    expect(() => rotate(crashAt("after-r2"))).toThrow(Crash);
    return { old, pending: ring().keys.find((key) => key.status === "pending")!.id };
  }

  it("one secret is not under the pending key", () => {
    const { old, pending } = interrupted();
    const oldKey = keyById(ring(), old)!;
    db.prepare("UPDATE system_settings SET value = ? WHERE key = 'jwt_secret'").run(sealSecret("x", oldKey, "setting-secret", settingContext("jwt_secret")));
    expect(refused(() => start())).toMatch(/not verified under key.*setting jwt_secret.*not promoted/s);
    expect(keyStatuses(inst.keyringFile)[pending]).toBe("pending");
  });

  it("one secret does not decrypt under the pending key (moved to another record)", () => {
    const { pending } = interrupted();
    const [hue] = db.prepare("SELECT config FROM connectors WHERE id = ?").all(inst.fixture.hueId) as Array<{ config: string }>;
    const config = JSON.parse(hue!.config) as Record<string, string>;
    config.apiKey = sealSecret("moved", keyById(ring(), pending)!, "connector-secret", connectorContext("someone-else", "apiKey"));
    db.prepare("UPDATE connectors SET config = ? WHERE id = ?").run(JSON.stringify(config), inst.fixture.hueId);
    expect(refused(() => start())).toMatch(/does not decrypt/);
    expect(keyStatuses(inst.keyringFile)[pending]).toBe("pending");
  });

  it("secrets are under the pending key but the database records no finished re-encryption", () => {
    interrupted();
    db.prepare("DELETE FROM system_settings WHERE key = ?").run(ROTATION_SETTING);
    expect(refused(() => start())).toMatch(/records no finished re-encryption/);
  });

  it("the database records a rotation to a different key", () => {
    interrupted();
    const marker = readRotationMarker(db)!;
    db.prepare("UPDATE system_settings SET value = ? WHERE key = ?").run(JSON.stringify({ ...marker, toKeyId: "kother" }), ROTATION_SETTING);
    expect(refused(() => start())).toMatch(/do not belong together/);
  });

  it("the binding does not hold the pending key", () => {
    const { pending } = interrupted();
    const binding = readBinding(db)!;
    db.prepare("UPDATE system_settings SET value = ? WHERE key = 'secrets_binding'")
      .run(JSON.stringify({ ...binding, keys: binding.keys.filter((key) => key.id !== pending) }));
    expect(refused(() => start())).toMatch(/binding does not hold that key/);
  });

  it("a plaintext value appears while the key is pending", () => {
    const { pending } = interrupted();
    db.prepare("UPDATE system_settings SET value = 'restored-plain' WHERE key = 'jwt_secret'").run();
    const message = refused(() => start());
    expect(message).toMatch(/setting jwt_secret \(plaintext\)/);
    expect(message.includes("restored-plain")).toBe(false);
    expect(keyStatuses(inst.keyringFile)[pending]).toBe("pending");
  });

  it("the keyring holds two pending keys", () => {
    interrupted();
    const current = ring();
    const extra = { ...current.keys.find((key) => key.status === "pending")!, id: "kextra" };
    fs.writeFileSync(inst.keyringFile, JSON.stringify({ ...current, keys: [...current.keys, extra] }), { mode: 0o600 });
    expect(refused(() => start())).toMatch(/2 pending keys/);
  });

  it("the marker is malformed or names a key that is not active", () => {
    const old = activeKey(ring()).id;
    rotate();
    db.prepare("INSERT INTO system_settings (key, value) VALUES (?, 'not json')").run(ROTATION_SETTING);
    expect(refused(() => start())).toMatch(/not valid JSON/);
    db.prepare("UPDATE system_settings SET value = '{\"version\":2}' WHERE key = ?").run(ROTATION_SETTING);
    expect(refused(() => start())).toMatch(/marker is malformed/);
    db.prepare("UPDATE system_settings SET value = ? WHERE key = ?")
      .run(JSON.stringify({ version: 1, state: "reencrypted", fromKeyId: "kx", toKeyId: old, envelopes: 1, at: 1 }), ROTATION_SETTING);
    expect(refused(() => start())).toMatch(/not the keyring's active key/);
  });

  it("an older keyring restored after a completed rotation", () => {
    const before = fs.readFileSync(inst.keyringFile);
    rotate();
    fs.writeFileSync(inst.keyringFile, before, { mode: 0o600 });
    expect(refused(() => start())).toMatch(/does not hold the key\(s\) this database needs/);
  });
});

describe("prune", () => {
  const DAY = 86_400_000;
  const later = (days: number) => Date.now() + days * DAY;
  const prune = (options: { force?: boolean; apply?: boolean; now?: number; retentionDays?: number; fault?: (point: PrunePoint) => void } = {}) =>
    pruneKeys(db, inst.keyringFile, { lookup, retentionDays: options.retentionDays ?? 400, ...options });
  const previous = () => path.join(inst.secretsDir, "keyring.prev.json");

  function twoRotations(): { first: string; second: string; active: string } {
    const first = activeKey(ring()).id;
    const second = rotate().toKeyId;
    const active = rotate().toKeyId;
    return { first, second, active };
  }

  it("only reports unless removal is confirmed", () => {
    const { first, second } = twoRotations();
    const text = fs.readFileSync(inst.keyringFile, "utf8");
    const report = prune({ now: later(401) });
    expect(report.applied).toBe(false);
    expect(report.decisions.filter((d) => d.prune).map((d) => d.id)).toEqual([first, second]);
    expect(fs.readFileSync(inst.keyringFile, "utf8")).toBe(text);
  });

  it("keeps keys inside the retention period unless forced, and never the active key", () => {
    const { first, second, active } = twoRotations();
    expect(prune({ apply: true }).pruned).toEqual([]);
    expect(prune({ apply: true, now: later(10), retentionDays: 30 }).pruned).toEqual([]);
    const forced = prune({ apply: true, force: true });
    expect(forced.pruned).toEqual([first, second]);
    expect(Object.keys(keyStatuses(inst.keyringFile))).toEqual([active]);
  });

  it("never removes a retired key a stored secret still uses, even when forced", () => {
    const { first, second } = twoRotations();
    db.prepare("UPDATE system_settings SET value = ? WHERE key = 'jwt_secret'")
      .run(sealSecret(inst.fixture.secrets.get("setting:jwt_secret")!, keyById(ring(), first)!, "setting-secret", settingContext("jwt_secret")));
    const report = prune({ apply: true, force: true });
    expect(report.pruned).toEqual([second]);
    expect(report.decisions.find((d) => d.id === first)!.reason).toMatch(/still used by 1/);
    expect(start().rotation.action).toBe("none");
    expectOriginalValues();
  });

  it.each(Object.keys(UNRECOGNISED))("never removes an old key an encrypted value outside the recognised locations depends on: %s", (kind) => {
    const { first, second, active } = twoRotations();
    const where = plantUnrecognised(kind, first);
    const report = prune({ apply: true, force: true });
    expect(report.pruned).toEqual([second]);
    expect(report.decisions.find((d) => d.id === first)!.reason).toBe(`still used by an encrypted value outside the recognised secret locations (${where})`);
    expect(Object.keys(keyStatuses(inst.keyringFile))).toEqual([first, active]);
    expect(readBinding(db)!.keys.map((key) => key.id)).toEqual([first, active]);
    // Still refused by rotation until it is resolved, and the key it names is still there.
    expect(refused(() => rotate())).toMatch(/outside the recognised secret locations/);
    expect(keyById(ring(), first)).toBeDefined();
  });

  it("refuses, removing nothing, when an unrecognised encrypted value names no readable key", () => {
    twoRotations();
    const text = fs.readFileSync(inst.keyringFile, "utf8");
    db.prepare("INSERT INTO system_settings (key, value) VALUES ('legacy_token', 'aeolus-enc:v9:???')").run();
    expect(refused(() => prune({ apply: true, force: true }))).toMatch(/do not name a readable key \(setting legacy_token\).*Nothing was removed/s);
    expect(fs.readFileSync(inst.keyringFile, "utf8")).toBe(text);
  });

  describe("the machine-access journal (H3a)", () => {
    const journal = () => journalDir(inst.secretsDir);
    /** A journal begun under `keyId`, with one intent appended under the active key (a new segment when they differ). */
    function journalUnder(keyId: string): void {
      createJournal(journal(), keyById(ring(), keyId)!, ring().installationId, { startEpoch: 0, recoveryId: null }, Date.now());
      const read = readJournal(journal(), (id) => keyById(ring(), id), ring().installationId);
      if (read.status !== "ok") throw new Error("journal did not verify");
      const writer = new JournalWriter(read.journal, activeKey(ring()), (id) => keyById(ring(), id), ring().installationId);
      writer.intent(1, "key.revoke", { credentialId: "c1", at: Date.now() }, Date.now());
      writer.mark(1, "commit", Date.now());
    }
    const unchanged = (work: () => unknown) => {
      const text = fs.readFileSync(inst.keyringFile, "utf8");
      const message = refused(work);
      expect(fs.readFileSync(inst.keyringFile, "utf8")).toBe(text);
      expect(readBinding(db)!.keys).toHaveLength(3);
      return message;
    };

    it("never removes a key that signs a retained journal segment, even when forced, across key changes", () => {
      const { first, second, active } = twoRotations();
      journalUnder(first);
      const report = prune({ apply: true, force: true });
      expect(report.pruned).toEqual([second]);
      expect(report.decisions.find((d) => d.id === first)!.reason).toBe("signs retained machine-access journal records (access journal segment 1); never pruned");
      expect(Object.keys(keyStatuses(inst.keyringFile))).toEqual([first, active]);
      expect(readJournal(journal(), (id) => keyById(ring(), id), ring().installationId).status).toBe("ok");
    });

    it("keeps every key an archived journal names", () => {
      const { first, second, active } = twoRotations();
      journalUnder(second);
      fs.renameSync(journal(), `${journal()}.untrusted-2026-01-01T00-00-00-000Z-abc123`);
      journalUnder(first);
      const report = prune({ apply: true, force: true });
      expect(report.pruned).toEqual([]);
      expect(report.decisions.find((d) => d.id === second)!.reason).toMatch(/archived access journal access-journal\.untrusted-/);
      expect(Object.keys(keyStatuses(inst.keyringFile))).toEqual([first, second, active]);
    });

    it("refuses, removing nothing, when the live journal does not verify", () => {
      const { first } = twoRotations();
      journalUnder(first);
      fs.appendFileSync(path.join(journal(), "segment-000001.jsonl"), "garbage\n");
      expect(unchanged(() => prune({ apply: true, force: true }))).toMatch(/journal cannot be verified.*Nothing was removed/s);
    });

    it("refuses, removing nothing, when the keyring records a journal that is missing", () => {
      twoRotations();
      replaceKeyringAtomic(inst.keyringFile, { ...ring(), accessJournal: { genesis: "0".repeat(64), initialisedAt: 1 } });
      expect(unchanged(() => prune({ apply: true, force: true }))).toMatch(/journal that is missing.*Nothing was removed/s);
    });

    it("refuses, removing nothing, when an archived journal cannot be read", () => {
      twoRotations();
      const archive = `${journal()}.untrusted-2026-01-01T00-00-00-000Z-abc123`;
      fs.mkdirSync(archive, { recursive: true });
      fs.writeFileSync(path.join(archive, "segment-000001.jsonl"), "{not json\n");
      expect(unchanged(() => prune({ apply: true, force: true }))).toMatch(/archived access journal .* cannot be read.*Nothing was removed/s);
    });
  });

  it("rotate → prune → restart: the binding, keyring and keyring.prev.json drop the removed keys, and every value still decrypts", () => {
    const { first, second, active } = twoRotations();
    const report = prune({ apply: true, force: true });
    expect(report).toMatchObject({ pruned: [first, second], previousCopyReplaced: true });
    expect(readBinding(db)!.keys.map((key) => key.id)).toEqual([active]);
    expect(fs.readFileSync(previous(), "utf8").includes(first)).toBe(false);
    expect(start().rotation.action).toBe("none");
    expectOriginalValues();
  });

  it.each<PrunePoint>(["p1-before-commit", "after-p1", "p2-temp-written", "p2-previous-copied", "after-p2"])("crash at %s: startup still works, and pruning again finishes", (point) => {
    const { first, second, active } = twoRotations();
    expect(() => prune({ apply: true, force: true, fault: crashAt(point) })).toThrow(Crash);
    start();
    expectOriginalValues();
    prune({ apply: true, force: true });
    expect(Object.keys(keyStatuses(inst.keyringFile))).toEqual([active]);
    expect(readBinding(db)!.keys.map((key) => key.id)).toEqual([active]);
    expect(fs.readFileSync(previous(), "utf8").includes(first) || fs.readFileSync(previous(), "utf8").includes(second)).toBe(false);
    expect(temporaryFiles(inst.secretsDir)).toEqual([]);
  });

  it("after pruning, startup accepts the remaining keyring and still refuses substituted or incompatible ones", () => {
    const { first, second, active } = twoRotations();
    const backupPath = path.join(inst.root, "backups", "aeolus.db");
    fs.mkdirSync(path.dirname(backupPath));
    db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
    prune({ apply: true, force: true });
    expect(readBinding(db)!.keys.map((key) => key.id)).toEqual([active]);
    expect(start().outcome).toBe("ready");
    const good = fs.readFileSync(inst.keyringFile, "utf8");
    const current = ring();
    const write = (value: unknown) => fs.writeFileSync(inst.keyringFile, JSON.stringify(value), { mode: 0o600 });

    // Another installation's keyring.
    write({ ...generateKeyring(), boundAt: 1 });
    expect(refused(() => start())).toMatch(/different installation/);
    // This installation's ids, but different key material under the active id.
    write({ ...current, keys: current.keys.map((key) => ({ ...key, key: Buffer.alloc(32, 7).toString("base64") })) });
    expect(refused(() => start())).toMatch(new RegExp(`does not hold the key\\(s\\) this database needs, or holds different ones: ${active}`));
    // A keyring from before the last rotation, without the active key.
    write({ ...current, keys: [{ ...current.keys[0]!, id: first, status: "active", retiredAt: null }] });
    expect(refused(() => start())).toMatch(new RegExp(active));

    // The good keyring starts again; a database backup that needs the pruned keys does not.
    fs.writeFileSync(inst.keyringFile, good, { mode: 0o600 });
    expect(start().outcome).toBe("ready");
    const backup = new Database(backupPath);
    try {
      expect(refused(() => startSecrets(backup, backupPath, lookup, { AEOLUS_SECRETS_DIR: inst.secretsDir })))
        .toMatch(new RegExp(`does not hold the key\\(s\\).*${first}, ${second}`));
    } finally {
      backup.close();
    }
  });

  it("rewrites an unreadable keyring.prev.json, which could hold removed keys", () => {
    twoRotations();
    fs.writeFileSync(previous(), "{ damaged", { mode: 0o600 });
    expect(prune({ apply: true }).previousCopyReplaced).toBe(true);
    expect(loadKeyring(previous()).keys).toEqual(ring().keys);
  });

  it("refuses while a rotation is incomplete, and is never part of rotation", () => {
    expect(() => rotate(crashAt("after-r2"))).toThrow(Crash);
    expect(refused(() => prune({ apply: true, force: true }))).toMatch(/rotation is incomplete/);
    rotate();
    expect(ring().keys.filter((key) => key.status === "retired")).toHaveLength(1);
  });
});

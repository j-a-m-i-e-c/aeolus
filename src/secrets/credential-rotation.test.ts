// src/secrets/credential-rotation.test.ts — replacing stored credentials, separately from
// key rotation (H2c), and the destructive recovery of a truly lost keyring.
import Database from "better-sqlite3";
import fs from "node:fs";
import jwt from "jsonwebtoken";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startMachineAccess } from "../access/service.js";
import { readBinding } from "./binding.js";
import { rotateCredentials, type CredentialKind } from "./credential-rotation.js";
import { SecretsUnavailableError } from "./errors.js";
import { activeKey, createKeyringExclusive, generateKeyring, loadKeyring } from "./keyring.js";
import { rotateKey, type RotationPoint } from "./key-rotation.js";
import { recoverLostKeyring, RECOVERY_SETTING, type RecoveryPoint } from "./recovery.js";
import { startSecrets } from "./startup.js";
import { verifyMosquittoPassword } from "../mqtt/mosquitto-password-hash.js";
import { createInstallation, decryptAll, lookup, removeInstallation, type Installation } from "../__test-helpers__/h2c-fixtures.js";

class Crash extends Error {}
const crashAt = <T extends string>(target: T) => (point: T) => { if (point === target) throw new Crash(point); };

let inst: Installation;
let db: Database.Database;
afterEach(() => {
  if (db?.open) db.close();
  removeInstallation(inst);
});
function install(mode: "shared_password" | "per_device" | "open" = "shared_password"): void {
  inst = createInstallation(mode);
  db = new Database(inst.dbPath);
}

const ring = () => loadKeyring(inst.keyringFile);
const start = () => startSecrets(db, inst.dbPath, lookup, {});
const rotate = (kinds: CredentialKind[], env: NodeJS.ProcessEnv = {}) => rotateCredentials(db, ring(), lookup, kinds, env);
const backendHash = () => (db.prepare("SELECT password_hash FROM mqtt_credentials WHERE username = 'aeolus-backend'").get() as { password_hash: string }).password_hash;
const sessions = () => (db.prepare("SELECT count(*) AS n FROM refresh_tokens").get() as { n: number }).n;
function refused(work: () => unknown): string {
  try { work(); } catch (error) { if (error instanceof SecretsUnavailableError) return error.message; throw error; }
  throw new Error("expected a refusal");
}

describe("rotate-credentials", () => {
  beforeEach(() => install());

  it("JWT: a new secret, so existing access tokens stop verifying, and every refresh token is revoked", () => {
    const old = inst.fixture.secrets.get("setting:jwt_secret")!;
    const token = jwt.sign({ userId: "u1" }, old, { algorithm: "HS256", expiresIn: "15m" });
    expect(rotate(["jwt"])).toEqual({
      rotated: ["jwt"],
      sessionsRevoked: 1,
      activation: [{ credential: "jwt", state: "pending-backend-start" }],
      mqttSecurityLevel: "shared_password",
    });
    const now = decryptAll(db, ring());
    const fresh = now.get("setting:jwt_secret")!;
    expect(fresh).not.toBe(old);
    expect(() => jwt.verify(token, fresh, { algorithms: ["HS256"] })).toThrow(/invalid signature/);
    expect(sessions()).toBe(0);
    // Nothing else changed.
    for (const [where, value] of inst.fixture.secrets) if (where !== "setting:jwt_secret") expect(now.get(where)).toBe(value);
  });

  it("backend MQTT: a new password whose stored broker hash matches it; the JWT secret and sessions are kept", () => {
    const old = inst.fixture.secrets.get("setting:mqtt_backend_password")!;
    rotate(["mqtt-backend"]);
    const fresh = decryptAll(db, ring()).get("setting:mqtt_backend_password")!;
    expect(fresh).not.toBe(old);
    expect(verifyMosquittoPassword(fresh, backendHash())).toBe(true);
    expect(verifyMosquittoPassword(old, backendHash())).toBe(false);
    expect(decryptAll(db, ring()).get("setting:jwt_secret")).toBe(inst.fixture.secrets.get("setting:jwt_secret"));
    expect(sessions()).toBe(1);
  });

  it("reports MQTT rotations as pending activation, never as applied: the broker keeps its password file until the backend starts", () => {
    const report = rotate(["mqtt-backend", "mqtt-shared"]);
    expect(report.activation).toEqual([
      { credential: "mqtt-backend", state: "pending-backend-start" },
      { credential: "mqtt-shared", state: "pending-backend-start" },
    ]);
    db.close();
    removeInstallation(inst);
    install("open");
    expect(rotate(["mqtt-backend"]).activation).toEqual([{ credential: "mqtt-backend", state: "not-enforced" }]);
  });

  it("shared MQTT: a new shared password; refused outside shared_password mode", () => {
    rotate(["mqtt-shared"]);
    expect(decryptAll(db, ring()).get("setting:mqtt_shared_password")).not.toBe(inst.fixture.secrets.get("setting:mqtt_shared_password"));
    db.close();
    removeInstallation(inst);
    install("per_device");
    expect(refused(() => rotate(["mqtt-shared"]))).toMatch(/not in shared_password mode/);
  });

  it("is separate from key rotation: it changes values, not the key; and key rotation keeps values", () => {
    const key = activeKey(ring()).id;
    rotate(["jwt", "mqtt-backend", "mqtt-shared"]);
    expect(activeKey(ring()).id).toBe(key);
    const values = decryptAll(db, ring());
    rotateKey(db, inst.keyringFile, { lookup });
    expect(decryptAll(db, ring())).toEqual(values);
  });

  it("refuses the JWT secret when JWT_SECRET is set (the database secret is not used), changing nothing", () => {
    expect(refused(() => rotate(["jwt", "mqtt-backend"], { JWT_SECRET: "from-the-environment" }))).toMatch(/JWT_SECRET is set/);
    expect(decryptAll(db, ring())).toEqual(inst.fixture.secrets);
  });

  it("refuses an empty list of credentials", () => {
    expect(refused(() => rotate([]))).toMatch(/at least one/);
  });

  it("refuses during an incomplete key rotation", () => {
    expect(() => rotateKey(db, inst.keyringFile, { lookup, fault: crashAt<RotationPoint>("after-r2") })).toThrow(Crash);
    expect(refused(() => rotate(["jwt"]))).toMatch(/rotation is incomplete/);
  });

  it("returns no credential, and the backend starts on the rotated values", () => {
    const report = JSON.stringify(rotate(["jwt", "mqtt-backend", "mqtt-shared"]));
    for (const value of decryptAll(db, ring()).values()) expect(report.includes(value)).toBe(false);
    expect(() => start()).not.toThrow();
  });
});

describe("lost keyring", () => {
  beforeEach(() => install());
  const previous = () => path.join(inst.secretsDir, "keyring.prev.json");
  function loseKeyring(): void {
    fs.rmSync(inst.keyringFile);
    fs.rmSync(previous(), { force: true });
  }

  it("normal startup refuses a missing keyring and never creates a replacement", () => {
    loseKeyring();
    expect(refused(() => start())).toMatch(/bound to a keyring that is missing.*never generated/s);
    expect(fs.existsSync(inst.keyringFile)).toBe(false);
  });

  it("normal startup refuses a corrupted keyring and leaves it as it is", () => {
    const text = fs.readFileSync(inst.keyringFile, "utf8");
    fs.writeFileSync(inst.keyringFile, text.slice(0, text.length / 2), { mode: 0o600 });
    expect(refused(() => start())).toMatch(/malformed/);
    expect(fs.readFileSync(inst.keyringFile, "utf8")).toBe(text.slice(0, text.length / 2));
  });

  it("recover refuses when the keyring is not lost, or when keyring.prev.json still holds the keys", () => {
    expect(refused(() => recoverLostKeyring(db, inst.keyringFile, lookup))).toMatch(/not lost/);
    fs.rmSync(inst.keyringFile);
    expect(refused(() => recoverLostKeyring(db, inst.keyringFile, lookup))).toMatch(/keyring.prev.json .* still holds every key/);
    expect(fs.existsSync(inst.keyringFile)).toBe(false);
  });

  it("checks a previous copy restored between an interrupted recovery and its retry", () => {
    const saved = path.join(inst.root, "saved.json");
    fs.renameSync(inst.keyringFile, saved);
    fs.rmSync(previous());
    expect(() => recoverLostKeyring(db, inst.keyringFile, lookup, {
      fault: crashAt<RecoveryPoint>("after-keyring-created"),
    })).toThrow(Crash);
    const pending = ring().installationId;
    fs.copyFileSync(saved, previous());
    const changes = db.prepare("SELECT total_changes()").pluck();
    const before = changes.get();
    expect(refused(() => recoverLostKeyring(db, inst.keyringFile, lookup))).toMatch(/keyring\.prev\.json .* still holds every key/);
    expect(changes.get()).toBe(before);
    expect(ring().installationId).toBe(pending);
    expect(ring().boundAt).toBeUndefined();
    expect(fs.readFileSync(previous()).equals(fs.readFileSync(saved))).toBe(true);

    // Follow the non-destructive path and check the retained session and secrets.
    fs.rmSync(inst.keyringFile);
    fs.copyFileSync(previous(), inst.keyringFile);
    expect(start().outcome).toBe("ready");
    expect(sessions()).toBe(1);
    expect(decryptAll(db, ring())).toEqual(inst.fixture.secrets);
  });

  it.each(["unreadable", "unrelated", "unknown binding"])("preserves a previous copy when its status is uncertain (%s)", kind => {
    fs.rmSync(inst.keyringFile);
    if (kind === "unreadable") fs.writeFileSync(previous(), "{ incomplete");
    if (kind === "unrelated") {
      fs.rmSync(previous());
      createKeyringExclusive(previous(), generateKeyring());
    }
    if (kind === "unknown binding") db.prepare("DELETE FROM system_settings WHERE key = 'secrets_binding'").run();
    const saved = fs.readFileSync(previous());
    const changes = db.prepare("SELECT total_changes()").pluck();
    const before = changes.get();
    expect(refused(() => recoverLostKeyring(db, inst.keyringFile, lookup))).toMatch(/keyring\.prev\.json .*preserve/i);
    expect(changes.get()).toBe(before);
    expect(fs.existsSync(inst.keyringFile)).toBe(false);
    expect(fs.readFileSync(previous()).equals(saved)).toBe(true);
  });

  it("rolls back if a previous copy is put back during recovery", () => {
    const saved = path.join(inst.root, "saved.json");
    fs.renameSync(inst.keyringFile, saved);
    fs.rmSync(previous());
    const binding = readBinding(db);
    const error = refused(() => recoverLostKeyring(db, inst.keyringFile, lookup, {
      fault(point) {
        if (point === "in-transaction") fs.copyFileSync(saved, previous());
      },
    }));
    expect(error).toMatch(/keyring\.prev\.json .* still holds every key/);
    expect(fs.existsSync(inst.keyringFile)).toBe(false);
    expect(fs.readFileSync(previous()).equals(fs.readFileSync(saved))).toBe(true);
    expect(readBinding(db)).toEqual(binding);
    expect(sessions()).toBe(1);
    expect(decryptAll(db, loadKeyring(previous()))).toEqual(inst.fixture.secrets);
  });

  it("recover refuses an unreadable keyring file and leaves it in place", () => {
    fs.writeFileSync(inst.keyringFile, "{ damaged", { mode: 0o600 });
    expect(refused(() => recoverLostKeyring(db, inst.keyringFile, lookup))).toMatch(/cannot be read.*move it aside/s);
    expect(fs.readFileSync(inst.keyringFile, "utf8")).toBe("{ damaged");
  });

  it("recover proceeds on a malformed binding, and skips a connector whose config is unreadable", () => {
    db.prepare("UPDATE system_settings SET value = '{' WHERE key = 'secrets_binding'").run();
    db.prepare("INSERT INTO connectors (id, connector_type, enabled, config, created_at, updated_at) VALUES ('bad', 'hue', 1, 'not json', 1, 1)").run();
    db.prepare("INSERT INTO connectors (id, connector_type, enabled, config, created_at, updated_at) VALUES ('arr', 'hue', 1, '[]', 1, 1)").run();
    loseKeyring();
    const report = recoverLostKeyring(db, inst.keyringFile, lookup);
    expect(report.previousInstallationId).toBe("unknown");
    expect(report.disabledConnectors.map((item) => item.id)).not.toContain("bad");
    expect(db.prepare("SELECT config FROM connectors WHERE id = 'bad'").get()).toEqual({ config: "not json" });
  });

  it("recover refuses another installation's bound keyring", () => {
    loseKeyring();
    createKeyringExclusive(inst.keyringFile, { ...generateKeyring(), boundAt: 1 });
    expect(refused(() => recoverLostKeyring(db, inst.keyringFile, lookup))).toMatch(/never replaces a keyring/);
  });

  it("recover: new keyring and binding, new generated credentials, connectors with lost keys disabled, an audit record; then startup works", () => {
    const before = readBinding(db)!.installationId;
    loseKeyring();
    const oldToken = jwt.sign({ userId: "u1" }, inst.fixture.secrets.get("setting:jwt_secret")!, { algorithm: "HS256", expiresIn: "15m" });
    const report = recoverLostKeyring(db, inst.keyringFile, lookup, { env: {} });
    expect(report.previousInstallationId).toBe(before);
    expect(loadKeyring(previous()).boundAt).toEqual(expect.any(Number));
    expect(loadKeyring(previous()).installationId).toBe(report.installationId);
    // Destroyed and replaced are separate lists; nothing is ever reported as recovered.
    expect([...report.destroyed].sort()).toEqual([...inst.fixture.secrets.keys()].sort());
    expect(report.replaced).toEqual(["jwt_secret", "mqtt_backend_password", "mqtt_shared_password"]);
    expect(report.recovered).toEqual([]);
    expect(report.externalJwtSecret).toBe(false);
    expect(report.unaffected).toEqual({ users: 1, perDeviceMqttCredentials: 0 });
    expect(report.machineAccessSuspended).toEqual({ credentials: 0, grants: 0 });
    expect(db.prepare("SELECT suspended, suspended_reason FROM machine_access_state").get()).toEqual({ suspended: 1, suspended_reason: "keyring-recovered" });
    expect(JSON.parse(db.prepare("SELECT value FROM system_settings WHERE key = 'dashboard_accounts_unverified'").pluck().get() as string)).toMatchObject({ reason: "keyring-recovered" });
    expect(report.sessionsRevoked).toBe(1);
    expect(sessions()).toBe(0);
    expect(report.disabledConnectors.map((item) => item.id).sort()).toEqual([inst.fixture.hueId, ...inst.fixture.remoteIds].sort());

    const recovered = ring();
    expect(recovered.installationId).not.toBe(before);
    expect(recovered.boundAt).toEqual(expect.any(Number));
    expect(readBinding(db)!.installationId).toBe(recovered.installationId);

    const values = decryptAll(db, recovered);
    for (const where of ["setting:jwt_secret", "setting:mqtt_backend_password", "setting:mqtt_shared_password"]) {
      expect(values.get(where)).toBeTruthy();
      expect(values.get(where)).not.toBe(inst.fixture.secrets.get(where));
    }
    // No dashboard signing or refresh authority from before survives.
    expect(() => jwt.verify(oldToken, values.get("setting:jwt_secret")!, { algorithms: ["HS256"] })).toThrow(/invalid signature/);
    expect(verifyMosquittoPassword(values.get("setting:mqtt_backend_password")!, backendHash())).toBe(true);
    const connectors = db.prepare("SELECT id, enabled, config FROM connectors").all() as Array<{ id: string; enabled: number; config: string }>;
    for (const row of connectors) {
      if (row.id === inst.fixture.kasaId) {
        expect(row).toMatchObject({ enabled: 1, config: inst.fixture.kasaConfig });
      } else {
        expect(row.enabled).toBe(0);
        expect((JSON.parse(row.config) as { apiKey: string }).apiKey).toBe("");
      }
    }
    const audit = JSON.parse((db.prepare("SELECT value FROM system_settings WHERE key = ?").get(RECOVERY_SETTING) as { value: string }).value) as Record<string, unknown>;
    expect(audit).toMatchObject({
      version: 3,
      outcome: "destroyed-and-replaced",
      previousInstallationId: before,
      installationId: recovered.installationId,
      destroyed: report.destroyed,
      replaced: ["jwt_secret", "mqtt_backend_password", "mqtt_shared_password"],
      recovered: [],
      sessionsRevoked: 1,
    });
    for (const value of [...values.values(), ...inst.fixture.secrets.values()]) expect(JSON.stringify(audit).includes(value)).toBe(false);
    expect(start().outcome).toBe("ready");
  });

  it("recover reports that JWT_SECRET, which it cannot change, still signs access tokens", () => {
    loseKeyring();
    expect(recoverLostKeyring(db, inst.keyringFile, lookup, { env: { JWT_SECRET: "external" } }).externalJwtSecret).toBe(true);
  });

  it("recover clears an encrypted value in any connector field, not only the schema's password fields", () => {
    const [hue] = db.prepare("SELECT config FROM connectors WHERE id = ?").all(inst.fixture.hueId) as Array<{ config: string }>;
    const config = JSON.parse(hue!.config) as Record<string, string>;
    const extra = config.apiKey!.replace(/^aeolus-enc:v1:[^:]+/, `aeolus-enc:v1:${loadKeyring(inst.keyringFile).keys[0]!.id}`);
    db.prepare("UPDATE connectors SET config = ? WHERE id = ?").run(JSON.stringify({ ...config, legacyToken: extra }), inst.fixture.hueId);
    loseKeyring();
    const report = recoverLostKeyring(db, inst.keyringFile, lookup);
    expect(report.disabledConnectors.find((item) => item.id === inst.fixture.hueId)!.fields.sort()).toEqual(["apiKey", "legacyToken"]);
    const row = db.prepare("SELECT enabled, config FROM connectors WHERE id = ?").get(inst.fixture.hueId) as { enabled: number; config: string };
    expect(row.enabled).toBe(0);
    expect(row.config.includes("aeolus-enc:")).toBe(false);
  });

  it("recover refuses, changing nothing, when an encrypted value it cannot identify would remain", () => {
    db.prepare("INSERT INTO connectors (id, connector_type, enabled, config, created_at, updated_at) VALUES ('nested', 'hue', 1, ?, 1, 1)")
      .run(JSON.stringify({ bridge: { apiKey: "aeolus-enc:v1:kx:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA" } }));
    loseKeyring();
    const binding = readBinding(db);
    expect(refused(() => recoverLostKeyring(db, inst.keyringFile, lookup))).toMatch(/Connector nested still holds an encrypted value/);
    expect(readBinding(db)).toEqual(binding);
    expect(sessions()).toBe(1);
    expect(fs.existsSync(inst.keyringFile)).toBe(false);
  });

  it.each<RecoveryPoint>(["after-keyring-created", "in-transaction"])("crash at %s: startup refuses; recover again reuses the unbound keyring and finishes", (point) => {
    loseKeyring();
    expect(() => recoverLostKeyring(db, inst.keyringFile, lookup, { fault: crashAt(point) })).toThrow(Crash);
    const created = ring();
    expect(created.boundAt).toBeUndefined();
    expect(refused(() => start())).toMatch(/different installation/);
    const report = recoverLostKeyring(db, inst.keyringFile, lookup);
    expect(report).toMatchObject({ resumed: true, installationId: created.installationId });
    expect(start().outcome).toBe("ready");
  });

  it.each([false, true])("keeps a copy restored after commit through startup and machine access recovery (crash=%s)", crash => {
    const access = () => startMachineAccess(db, {
      keyring: ring(), keyringFile: inst.keyringFile, secretsDir: inst.secretsDir,
    });
    expect(access().suspended()).toBe(false);
    const saved = path.join(inst.root, "saved.json");
    fs.renameSync(inst.keyringFile, saved);
    fs.rmSync(previous());
    const run = () => recoverLostKeyring(db, inst.keyringFile, lookup, {
      fault(point) {
        if (point !== "after-commit") return;
        fs.copyFileSync(saved, previous());
        if (crash) throw new Crash(point);
      },
    });
    if (crash) expect(run).toThrow(Crash);
    else run();
    expect(start().outcome).toBe("ready");
    expect(ring().boundAt).toEqual(expect.any(Number));
    expect(fs.readFileSync(previous()).equals(fs.readFileSync(saved))).toBe(true);
    const service = access();
    expect(service.status().reason).toBe("keyring-recovered");
    service.recover({ discardUntrustedJournal: true });
    expect(access().suspended()).toBe(false);
    expect(ring().accessJournal).toBeDefined();
    expect(fs.readFileSync(previous()).equals(fs.readFileSync(saved))).toBe(true);
  });

  it("crash after the database committed: the next startup finishes the binding", () => {
    loseKeyring();
    expect(() => recoverLostKeyring(db, inst.keyringFile, lookup, { fault: crashAt<RecoveryPoint>("after-commit") })).toThrow(Crash);
    expect(ring().boundAt).toBeUndefined();
    expect(start().outcome).toBe("ready");
    expect(ring().boundAt).toEqual(expect.any(Number));
  });

  it("a database with nothing encrypted and no binding has nothing to recover", () => {
    db.prepare("DELETE FROM system_settings WHERE key = 'secrets_binding' OR value LIKE 'aeolus-enc:%'").run();
    db.prepare("DELETE FROM connectors").run();
    loseKeyring();
    expect(refused(() => recoverLostKeyring(db, inst.keyringFile, lookup))).toMatch(/nothing to recover/);
    expect(fs.existsSync(inst.keyringFile)).toBe(false);
  });
});

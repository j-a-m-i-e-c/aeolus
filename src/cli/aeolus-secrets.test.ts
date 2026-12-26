// src/cli/aeolus-secrets.test.ts — the keyring CLI: init, verify (read-only), backup,
// restore and failed recovery. Output must never carry a key or a passphrase.
import Database from "better-sqlite3";
import bcrypt from "bcrypt";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dashboardLock, lockDashboard } from "../auth/dashboard-lock.js";
import { initSchema } from "../db/database.js";
import { bindingFor, writeBinding } from "../secrets/binding.js";
import { connectorContext, sealSecret, settingContext } from "../secrets/envelope.js";
import { activeKey, createKeyringExclusive, generateKeyring, loadKeyring } from "../secrets/keyring.js";
import { buildSyntheticDatabase } from "../__test-helpers__/secrets-fixtures.js";
import { createInstallation, decryptAll, removeInstallation, type Installation } from "../__test-helpers__/h2c-fixtures.js";
import { runCli, terminalPrompt, type CliIo } from "./aeolus-secrets.js";

const PASS = "a long enough backup passphrase";
let root = "";
let lines: string[] = [];
let errors: string[] = [];

const io = (prompts: string[] = []): CliIo => ({
  out: (line) => lines.push(line),
  err: (line) => errors.push(line),
  prompt: prompts.length ? async () => prompts.shift()! : undefined,
  env: { DB_PATH: path.join(root, "data", "aeolus.db") },
});
const keyring = () => path.join(root, "secrets", "keyring.json");
const passFile = () => {
  const file = path.join(root, "pass.txt");
  fs.writeFileSync(file, `${PASS}\n`);
  return file;
};
const sha = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-cli-"));
  lines = [];
  errors = [];
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function everything(): string {
  return [...lines, ...errors].join("\n");
}

describe("aeolus-secrets", () => {
  it("writes a restorable backup through a linked CLI directory and reports duplicate output", async () => {
    expect(await runCli(["init"], io())).toBe(0);
    const linked = path.join(root, "current release");
    fs.symlinkSync(import.meta.dirname, linked, "junction");
    const out = path.join(root, "backup.json");
    const pass = passFile();
    const backup = () => spawnSync(process.execPath, [
      "--no-node-snapshot", "--import", "tsx", path.join(linked, "aeolus-secrets.ts"),
      "backup", "--out", out, "--passphrase-file", pass, "--keyring", keyring(),
    ], {
      cwd: path.resolve(import.meta.dirname, "../.."),
      encoding: "utf8", timeout: 15_000, env: { ...process.env, LOG_LEVEL: "silent" },
    });

    const first = backup();
    expect(first.status).toBe(0);
    expect(first.stdout.includes("Wrote keyring backup")).toBe(true);
    const original = sha(out);
    expect(backup().status).toBe(1);
    expect(sha(out)).toBe(original);
    const restored = path.join(root, "restored", "keyring.json");
    expect(await runCli(["restore", "--in", out, "--passphrase-file", pass, "--keyring", restored], io())).toBe(0);
    expect(sha(restored)).toBe(sha(keyring()));
  }, 40_000);

  it("init creates a keyring once and never replaces it", async () => {
    expect(await runCli(["init"], io())).toBe(0);
    const ring = loadKeyring(keyring());
    expect(everything()).toContain(ring.installationId);
    expect(everything().includes(ring.keys[0]!.key)).toBe(false);
    expect(await runCli(["init"], io())).toBe(1);
    expect(errors.join()).toMatch(/already exists/);
    expect(loadKeyring(keyring()).keys[0]!.key).toBe(ring.keys[0]!.key);
  });

  it("refuses a passphrase on the command line, and unknown options", async () => {
    expect(await runCli(["backup", "--out", "x", "--passphrase", PASS], io())).toBe(2);
    expect(await runCli(["backup", "--out", "x", `--passphrase=${PASS}`], io())).toBe(2);
    expect(errors.join()).toMatch(/never accepted on the command line/);
    expect(await runCli(["verify", "--bogus", "1"], io())).toBe(2);
    expect(await runCli([], io())).toBe(2);
    expect(await runCli(["explode"], io())).toBe(2);
    expect(await runCli(["verify", "--db"], io())).toBe(2);
  });

  it("backs up and restores a keyring, with no key or passphrase in the output", async () => {
    await runCli(["init"], io());
    const ring = loadKeyring(keyring());
    const out = path.join(root, "keyring-backup.json");
    expect(await runCli(["backup", "--out", out, "--passphrase-file", passFile()], io())).toBe(0);
    if (process.platform !== "win32") expect(fs.statSync(out).mode & 0o777).toBe(0o600);
    // Never overwrites an existing backup.
    expect(await runCli(["backup", "--out", out, "--passphrase-file", passFile()], io())).toBe(1);
    fs.rmSync(keyring());
    expect(await runCli(["restore", "--in", out, "--passphrase-file", passFile()], io())).toBe(0);
    expect(loadKeyring(keyring())).toEqual(ring);
    expect(await runCli(["restore", "--in", out, "--passphrase-file", passFile()], io())).toBe(2);
    expect(errors.join()).toMatch(/restore never replaces one/);
    expect(everything().includes(ring.keys[0]!.key) || everything().includes(PASS)).toBe(false);
  });

  it("prompts twice for a backup passphrase on a terminal and refuses a mismatch", async () => {
    await runCli(["init"], io());
    expect(await runCli(["backup", "--out", path.join(root, "b1.json")], io([PASS, "something else entirely"]))).toBe(2);
    expect(errors.join()).toMatch(/do not match/);
    expect(await runCli(["backup", "--out", path.join(root, "b2.json")], io([PASS, PASS]))).toBe(0);
    expect(await runCli(["backup", "--out", path.join(root, "b3.json")], io())).toBe(2);
    expect(errors.join()).toMatch(/--passphrase-file/);
  });

  function fakeTerminal() {
    return Object.assign(new PassThrough(), {
      isRaw: false,
      setRawMode(enabled: boolean) { this.isRaw = enabled; },
    });
  }

  it("submits the edited value without echo and releases input after Enter", async () => {
    const stdin = fakeTerminal();
    const output: string[] = [];
    try {
      const answer = terminalPrompt("Password: ", stdin, text => output.push(text));
      expect(stdin.isRaw).toBe(true);
      expect(stdin.listenerCount("data")).toBe(1);
      stdin.write("samplex\u007f9\b08\nignored");
      await expect(answer).resolves.toBe("sample08");
      expect(output).toEqual(["Password: ", "\n"]);
      expect(stdin.isRaw).toBe(false);
      expect(stdin.isPaused()).toBe(true);
      expect(stdin.listenerCount("data")).toBe(0);
    } finally {
      stdin.destroy();
    }
  });

  it.each([1, 2])("releases the terminal on Ctrl+C at dashboard password prompt %i", async cancelAt => {
    const stdin = fakeTerminal();
    const output: string[] = [];
    const file = path.join(root, "unused.db");
    let promptCount = 0;
    try {
      const code = await runCli(["dashboard-recovery", "--db", file, "--admin", "admin"], {
        ...io(),
        prompt: question => {
          const answer = terminalPrompt(question, stdin, text => output.push(text));
          stdin.write(++promptCount === cancelAt ? "partial\u0003ignored\n" : "sample08\r");
          return answer;
        },
      });
      expect(code).toBe(2);
      expect(errors).toEqual(["Cancelled"]);
      expect(promptCount).toBe(cancelAt);
      expect(stdin.isRaw).toBe(false);
      expect(stdin.isPaused()).toBe(true);
      expect(stdin.listenerCount("data")).toBe(0);
      expect(stdin.emit("data", "later\n")).toBe(false);
      expect([...output, everything()].join("")).not.toMatch(/sample08|partial|ignored|later/);
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      stdin.destroy();
    }
  });

  it("failed recovery leaves no keyring behind", async () => {
    await runCli(["init"], io());
    const out = path.join(root, "kb.json");
    await runCli(["backup", "--out", out, "--passphrase-file", passFile()], io());
    fs.rmSync(keyring());
    fs.writeFileSync(path.join(root, "wrong.txt"), "not the passphrase at all");
    expect(await runCli(["restore", "--in", out, "--passphrase-file", path.join(root, "wrong.txt")], io())).toBe(1);
    expect(fs.existsSync(keyring())).toBe(false);
    const corrupt = path.join(root, "corrupt.json");
    fs.writeFileSync(corrupt, fs.readFileSync(out, "utf8").slice(0, 100));
    expect(await runCli(["restore", "--in", corrupt, "--passphrase-file", passFile()], io())).toBe(1);
    expect(fs.existsSync(keyring())).toBe(false);
    expect(fs.readdirSync(path.join(root, "secrets")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  describe("verify", () => {
    function database(withEnvelopes: boolean): string {
      const file = path.join(root, "verify.db");
      const db = new Database(file);
      initSchema(db);
      db.pragma("journal_mode = WAL");
      if (withEnvelopes) {
        const ring = loadKeyring(keyring());
        const key = activeKey(ring);
        db.prepare("INSERT INTO connectors (id, connector_type, enabled, config, created_at, updated_at) VALUES ('c1', 'aeolus-remote', 1, ?, 1, 1)")
          .run(JSON.stringify({ apiKey: sealSecret("remote-key", key, "connector-secret", connectorContext("c1", "apiKey")) }));
        db.prepare("INSERT INTO system_settings (key, value) VALUES ('jwt_secret', ?)").run(sealSecret("jwt", key, "setting-secret", settingContext("jwt_secret")));
        writeBinding(db, bindingFor(ring));
      }
      db.pragma("wal_checkpoint(TRUNCATE)");
      db.close();
      return file;
    }

    it("confirms every envelope decrypts at its own location, without changing the database", async () => {
      await runCli(["init"], io());
      const file = database(true);
      const before = sha(file);
      expect(await runCli(["verify", "--db", file], io())).toBe(0);
      expect(lines).toContain("decrypted: 2, failed: 0");
      expect(lines.at(-1)).toBe("result: OK");
      expect(sha(file)).toBe(before);
      expect(everything().includes("remote-key")).toBe(false);
    });

    it("fails for a database and keyring that do not belong together", async () => {
      await runCli(["init"], io());
      const file = database(true);
      fs.rmSync(keyring());
      createKeyringExclusive(keyring(), generateKeyring());
      expect(await runCli(["verify", "--db", file], io())).toBe(1);
      expect(lines.at(-1)).toMatch(/^result: FAIL/);
      expect(lines.filter((line) => line.startsWith("cannot decrypt"))).toHaveLength(2);
    });

    it("reports a missing keyring, and a pre-H2 database as fine", async () => {
      const file = database(false);
      expect(await runCli(["verify", "--db", file], io())).toBe(0);
      expect(lines[0]).toMatch(/is missing/);
      expect(lines).toContain("binding: none (pre-H2 or fresh database)");
    });

    it("refuses a database file that does not exist", async () => {
      expect(await runCli(["verify", "--db", path.join(root, "absent.db")], io())).toBe(1);
    });

    it("fails a database that holds plaintext after encryption, naming the location only", async () => {
      await runCli(["init"], io());
      const file = database(true);
      const db = new Database(file);
      db.prepare("INSERT INTO system_settings (key, value) VALUES ('secrets_migration', ?)").run(JSON.stringify({ version: 1, state: "encrypted", keyId: "k", updatedAt: 1, cleanedAt: 1 }));
      db.prepare("INSERT INTO system_settings (key, value) VALUES ('mqtt_shared_password', 'plain-shared')").run();
      db.close();
      expect(await runCli(["verify", "--db", file], io())).toBe(1);
      expect(lines).toContain("plaintext secrets: 1 (setting mqtt_shared_password)");
      expect(everything().includes("plain-shared")).toBe(false);
    });
  });

  describe("migrate and adopt", () => {
    const dbFile = () => path.join(root, "data", "aeolus.db");
    function legacyDatabase(): Map<string, string> {
      fs.mkdirSync(path.dirname(dbFile()), { recursive: true });
      const { db, fixture } = buildSyntheticDatabase(dbFile());
      db.close();
      return fixture.secrets;
    }

    it("migrates a pre-H2 database offline: creates and binds the keyring, encrypts, and prints no value", async () => {
      const secrets = legacyDatabase();
      expect(await runCli(["migrate", "--db", dbFile()], io())).toBe(0);
      expect(lines).toContain("outcome: migrated");
      expect(lines).toContain(`encrypted now: 3 setting(s), 3 connector field(s); envelopes verified: ${secrets.size}`);
      expect(lines.some((line) => /Back the new keyring up now/.test(line))).toBe(true);
      for (const value of secrets.values()) expect(everything().includes(value)).toBe(false);
      lines = [];
      expect(await runCli(["verify", "--db", dbFile()], io())).toBe(0);
      expect(lines).toContain(`decrypted: ${secrets.size}, failed: 0`);
      expect(lines).toContain("plaintext secrets: 0");
      lines = [];
      expect(await runCli(["migrate", "--db", dbFile()], io())).toBe(0);
      expect(lines).toContain("outcome: already-encrypted");
    });

    it("uses an explicit --keyring, with the checkpoint beside it", async () => {
      legacyDatabase();
      const ring = path.join(root, "elsewhere", "ring.json");
      expect(await runCli(["migrate", "--db", dbFile(), "--keyring", ring], io())).toBe(0);
      expect(loadKeyring(ring).boundAt).toEqual(expect.any(Number));
      expect(fs.existsSync(keyring())).toBe(false);
      expect(fs.readdirSync(path.dirname(ring)).filter((name) => name.startsWith("pre-secrets-"))).toEqual([]);
    });

    it("refuses plaintext found after encryption unless --reencrypt-plaintext is given", async () => {
      legacyDatabase();
      await runCli(["migrate", "--db", dbFile()], io());
      const db = new Database(dbFile());
      db.prepare("UPDATE system_settings SET value = 'restored-plain' WHERE key = 'mqtt_backend_password'").run();
      db.close();
      expect(await runCli(["migrate", "--db", dbFile()], io())).toBe(1);
      expect(errors.join()).toMatch(/--reencrypt-plaintext/);
      expect(everything().includes("restored-plain")).toBe(false);
      expect(await runCli(["migrate", "--db", dbFile(), "--reencrypt-plaintext"], io())).toBe(0);
      expect(lines).toContain("encrypted now: 1 setting(s), 0 connector field(s); envelopes verified: 6");
    });

    it("adopt binds a restored database without a binding, which startup and migrate otherwise refuse", async () => {
      legacyDatabase();
      await runCli(["migrate", "--db", dbFile()], io());
      // A restored backup from before H2: plaintext, no binding.
      fs.rmSync(dbFile());
      for (const suffix of ["-wal", "-shm"]) fs.rmSync(`${dbFile()}${suffix}`, { force: true });
      legacyDatabase();
      expect(await runCli(["migrate", "--db", dbFile()], io())).toBe(1);
      expect(errors.join()).toMatch(/records no binding.*aeolus-secrets adopt/s);
      expect(await runCli(["adopt", "--db", dbFile()], io())).toBe(0);
      expect(await runCli(["migrate", "--db", dbFile()], io())).toBe(0);
      expect(lines).toContain("outcome: migrated");
      expect(await runCli(["adopt", "--db", dbFile()], io())).toBe(1);
      expect(await runCli(["adopt"], io())).toBe(2);
      expect(await runCli(["migrate"], io())).toBe(2);
    });
  });

  describe("rotate, prune, rotate-credentials, recover", () => {
    let inst: Installation;
    beforeEach(() => { inst = createInstallation(); });
    afterEach(() => removeInstallation(inst));

    /** Every secret value and key that exists now: none may appear in any output. */
    function noSecretInOutput(): void {
      const text = everything();
      const ring = loadKeyring(inst.keyringFile);
      const db = new Database(inst.dbPath, { readonly: true });
      try {
        for (const value of [...inst.fixture.secrets.values(), ...decryptAll(db, ring).values()]) expect(text.includes(value)).toBe(false);
      } finally {
        db.close();
      }
      for (const key of ring.keys) expect(text.includes(key.key)).toBe(false);
    }

    it("rotate re-encrypts and reports key ids only; it refuses while the backend has the database open", async () => {
      const held = new Database(inst.dbPath);
      held.prepare("SELECT 1 FROM system_settings").get();
      expect(await runCli(["rotate", "--db", inst.dbPath], io())).toBe(1);
      expect(errors.join()).toMatch(/in use.*Stop the backend/s);
      held.close();
      expect(await runCli(["rotate", "--db", inst.dbPath], io())).toBe(0);
      expect(lines.join("\n")).toMatch(/Rotated the root key: .* → .*; 6 secret\(s\) re-encrypted and verified/);
      noSecretInOutput();
      expect(await runCli(["rotate"], io())).toBe(2);
    });

    it("prune reports without changing anything, and removes only with explicit acknowledgement", async () => {
      await runCli(["rotate", "--db", inst.dbPath], io());
      const before = fs.readFileSync(inst.keyringFile, "utf8");
      lines = [];
      expect(await runCli(["prune", "--db", inst.dbPath, "--force"], io())).toBe(0);
      expect(lines.join("\n")).toMatch(/can be removed[\s\S]*Nothing was changed[\s\S]*--confirm-unrecoverable-backups/);
      expect(fs.readFileSync(inst.keyringFile, "utf8")).toBe(before);
      expect(await runCli(["prune", "--db", inst.dbPath, "--confirm-unrecoverable-backups"], io())).toBe(0);
      expect(loadKeyring(inst.keyringFile).keys).toHaveLength(2);
      expect(await runCli(["prune", "--db", inst.dbPath, "--force", "--confirm-unrecoverable-backups"], io())).toBe(0);
      expect(loadKeyring(inst.keyringFile).keys).toHaveLength(1);
      expect(lines.join("\n")).toMatch(/Removed 1 key\(s\)[\s\S]*can no longer be restored/);
      expect(await runCli(["prune", "--db", inst.dbPath, "--retention-days", "soon"], io())).toBe(2);
      noSecretInOutput();
    });

    it("rotate-credentials replaces each named credential and prints none of them", async () => {
      expect(await runCli(["rotate-credentials", "--db", inst.dbPath], io())).toBe(2);
      expect(await runCli(["rotate-credentials", "--db", inst.dbPath, "--jwt", "--mqtt-backend", "--mqtt-shared"], io())).toBe(0);
      const text = lines.join("\n");
      expect(text).toMatch(/Status: PENDING ACTIVATION — the old credentials stay valid until the backend starts \(refresh tokens excepted, below\)/);
      expect(text).toMatch(/jwt: 1 refresh token\(s\) deleted now/);
      expect(text).toMatch(/mqtt-backend: pending\. The broker still accepts the OLD password/);
      expect(text).toMatch(/mqtt-shared: pending\. The broker still accepts the OLD shared password/);
      expect(text).not.toMatch(/revoked\.|replaced\./);
      noSecretInOutput();
      expect(await runCli(["rotate-credentials", "--db", inst.dbPath, "--jwt"], { ...io(), env: { ...io().env, JWT_SECRET: "x" } })).toBe(1);
      expect(errors.join()).toMatch(/JWT_SECRET is set/);
    });

    it("leaves the whole installation intact when one selected credential cannot be rotated", async () => {
      const external = "fixture-external-jwt";
      const output = io();
      output.env.JWT_SECRET = external;
      const files = [inst.dbPath, inst.keyringFile, path.join(inst.secretsDir, "keyring.prev.json")];
      const before = files.map(sha);
      expect(await runCli(["rotate-credentials", "--db", inst.dbPath, "--mqtt-backend", "--jwt"], output)).toBe(1);
      expect(errors.join()).toMatch(/JWT_SECRET is set/);
      expect(lines).toEqual([]);
      expect(files.map(sha)).toEqual(before);
      expect(everything()).not.toContain(external);
      noSecretInOutput();
    });

    it("refuses destructive recovery after init when the previous keyring still opens this database", async () => {
      const previous = path.join(inst.secretsDir, "keyring.prev.json");
      const verifyPrevious = ["verify", "--db", inst.dbPath, "--keyring", previous];
      fs.rmSync(inst.keyringFile);
      expect(await runCli(["init", "--keyring", inst.keyringFile], io())).toBe(0);
      expect(loadKeyring(inst.keyringFile).boundAt).toBeUndefined();
      expect(await runCli(verifyPrevious, io())).toBe(0);
      expect(lines).toContain(`decrypted: ${inst.fixture.secrets.size}, failed: 0`);

      function snapshot() {
        const db = new Database(inst.dbPath, { readonly: true });
        try {
          return {
            database: sha(inst.dbPath),
            current: sha(inst.keyringFile),
            previous: sha(previous),
            sessions: db.prepare("SELECT count(*) FROM refresh_tokens").pluck().get(),
            enabled: db.prepare("SELECT count(*) FROM connectors WHERE enabled = 1").pluck().get(),
            locked: dashboardLock(db) !== null,
          };
        } finally {
          db.close();
        }
      }

      const before = snapshot();
      expect(before).toMatchObject({ sessions: 1, enabled: 4, locked: false });
      lines = [];
      const code = await runCli(["recover", "--db", inst.dbPath, "--discard-undecryptable"], io());
      expect({ code, ...snapshot() }).toEqual({ code: 1, ...before });
      expect(errors.at(-1)).toContain("keyring.prev.json");
      expect(lines).toEqual([]);
      expect(await runCli(verifyPrevious, io())).toBe(0);
      expect(lines).toContain(`decrypted: ${inst.fixture.secrets.size}, failed: 0`);
    });

    it("requires confirmation before resuming recovery and binds the pending keyring only once", async () => {
      fs.rmSync(inst.keyringFile);
      fs.rmSync(path.join(inst.secretsDir, "keyring.prev.json"));
      const output = io();
      output.env.JWT_SECRET = "fixture-external-jwt";
      expect(await runCli(["init", "--keyring", inst.keyringFile], output)).toBe(0);
      const pending = loadKeyring(inst.keyringFile);
      expect(pending.boundAt).toBeUndefined();
      const before = [sha(inst.dbPath), sha(inst.keyringFile)];
      const args = ["recover", "--db", inst.dbPath];
      expect(await runCli(args, output)).toBe(2);
      expect([sha(inst.dbPath), sha(inst.keyringFile)]).toEqual(before);

      const confirmed = [...args, "--discard-undecryptable"];
      expect(await runCli(confirmed, output)).toBe(0);
      expect(lines.join("\n")).toMatch(/continuing an interrupted recovery/);
      expect(lines.join("\n")).toMatch(/JWT_SECRET is set.*stay valid/);
      expect(everything()).not.toContain(output.env.JWT_SECRET);
      const bound = loadKeyring(inst.keyringFile);
      expect(bound.installationId).toBe(pending.installationId);
      expect(bound.boundAt).toEqual(expect.any(Number));
      const after = [sha(inst.dbPath), sha(inst.keyringFile)];
      expect(await runCli(confirmed, output)).toBe(1);
      expect(errors.at(-1)).toMatch(/not lost/);
      expect([sha(inst.dbPath), sha(inst.keyringFile)]).toEqual(after);
      expect(await runCli(["verify", "--db", inst.dbPath, "--keyring", inst.keyringFile], output)).toBe(0);
      noSecretInOutput();
    });

    it("recover needs explicit acknowledgement, refuses a keyring that is not lost, and prints no credential", async () => {
      expect(await runCli(["recover", "--db", inst.dbPath], io())).toBe(2);
      expect(errors.join()).toMatch(/aeolus-secrets restore --in/);
      expect(await runCli(["recover", "--db", inst.dbPath, "--discard-undecryptable"], io())).toBe(1);
      expect(errors.join()).toMatch(/not lost/);
      fs.rmSync(inst.keyringFile);
      fs.rmSync(path.join(inst.secretsDir, "keyring.prev.json"), { force: true });
      expect(await runCli(["recover", "--db", inst.dbPath, "--discard-undecryptable"], io())).toBe(0);
      expect(lines.join("\n")).toMatch(/connector .* disabled, apiKey cleared; add it again in the dashboard/);
      noSecretInOutput();
      lines = [];
      expect(await runCli(["verify", "--db", inst.dbPath, "--keyring", inst.keyringFile], io())).toBe(0);
    });
  });

  describe("machine access (H3a)", () => {
    let inst: Installation;
    beforeEach(() => { inst = createInstallation(); });
    afterEach(() => removeInstallation(inst));
    const text = () => lines.join("\n");
    /** A live Project API key, as if issued before revocations were recorded. */
    function liveKey(): void {
      const db = new Database(inst.dbPath);
      try {
        db.prepare("INSERT INTO api_clients (id, name, status, created_by, created_at, updated_at) VALUES ('c1', 'Farm', 'active', 'u1', 1, 1)").run();
        db.prepare("INSERT INTO api_credentials (id, client_id, key_id, secret_hash, last4, created_by, created_at) VALUES ('k1', 'c1', 'kid1', 'h', 'abcd', 'u1', 1)").run();
      } finally {
        db.close();
      }
    }
    const revoked = () => {
      const db = new Database(inst.dbPath, { readonly: true });
      try {
        return (db.prepare("SELECT revoked_at FROM api_credentials WHERE id = 'k1'").pluck().get() as number | null) !== null;
      } finally {
        db.close();
      }
    };

    it("status starts the journal on a new installation and reports it working; recovery needs a suspension or --force", async () => {
      expect(await runCli(["access-status", "--db", inst.dbPath], io())).toBe(0);
      expect(text()).toMatch(/Machine access: working\. 0 Project API key\(s\) and 0 grant\(s\) are live/);
      expect(fs.existsSync(path.join(inst.secretsDir, "access-journal", "segment-000001.jsonl"))).toBe(true);
      expect(await runCli(["access-recovery", "--db", inst.dbPath], io())).toBe(1);
      expect(errors.join()).toMatch(/not suspended.*--force/s);
      expect(await runCli(["access-status"], io())).toBe(2);
    });

    it("restores a snapshot and protected keyring after both volumes are lost and requires separate access recovery", async () => {
      const status = ["access-status", "--db", inst.dbPath];
      expect(await runCli(status, io())).toBe(0); // Start journalling before taking either backup.
      const snapshot = path.join(root, "snapshot.db");
      const backup = path.join(root, "protected.json");
      const ring = ["--keyring", inst.keyringFile];
      const writer = new Database(inst.dbPath);
      try {
        writer.pragma("journal_mode = WAL");
        liveKey(); // Commit on another connection while the WAL is open.
        await writer.backup(snapshot);
      } finally {
        writer.close();
      }
      expect(await runCli(["backup", "--out", backup, ...ring], io([PASS, PASS]))).toBe(0);

      // The only surviving inputs are the snapshot and protected keyring, not the journal.
      removeInstallation(inst);
      fs.mkdirSync(path.dirname(inst.dbPath), { recursive: true });
      fs.copyFileSync(snapshot, inst.dbPath, fs.constants.COPYFILE_EXCL);
      expect(await runCli(["restore", "--in", backup, ...ring], io([PASS]))).toBe(0);
      expect(await runCli(["verify", "--db", inst.dbPath, ...ring], io())).toBe(0);
      expect(text()).toMatch(/decrypted: [1-9]\d*, failed: 0/);
      expect(everything().includes(PASS)).toBe(false);

      lines = [];
      expect(await runCli(status, io())).toBe(0);
      expect(text()).toContain("SUSPENDED (journal-missing)");
      expect(text()).toContain("Dashboard sign-in: LOCKED (journal-missing)");
      expect(text()).not.toContain("--trust-current-state");
      expect(revoked()).toBe(false);
      expect(await runCli(["access-recovery", "--db", inst.dbPath, "--discard-untrusted-journal"], io())).toBe(0);
      expect(revoked()).toBe(true);

      lines = [];
      expect(await runCli(status, io())).toBe(0);
      expect(text()).toContain("Machine access: working. 0 Project API key");
      expect(text()).toContain("Dashboard sign-in: LOCKED");
      const reset = "new-dashboard-passphrase";
      expect(await runCli(["dashboard-recovery", "--db", inst.dbPath, "--admin", "admin"], io([reset, reset]))).toBe(0);
      expect(everything().includes(reset)).toBe(false);
      lines = [];
      expect(await runCli(status, io())).toBe(0);
      expect(text()).not.toContain("Dashboard sign-in: LOCKED");
      expect(text()).toContain("Machine access: working. 0 Project API key");
      const restored = new Database(inst.dbPath, { readonly: true });
      try {
        expect(restored.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(restored.prepare("SELECT COUNT(*) FROM refresh_tokens").pluck().get()).toBe(0);
      } finally {
        restored.close();
      }
    });

    it("does not trust keys from before the journal without an explicit decision", async () => {
      liveKey();
      expect(await runCli(["access-status", "--db", inst.dbPath], io())).toBe(0);
      expect(text()).toMatch(/SUSPENDED \(initialisation-required\)[\s\S]*Recovery revokes 1 Project API key\(s\)[\s\S]*--trust-current-state/);
      expect(await runCli(["access-init", "--db", inst.dbPath], io())).toBe(2);
      expect(await runCli(["access-init", "--db", inst.dbPath, "--trust-current-state"], io())).toBe(0);
      lines = [];
      expect(await runCli(["access-status", "--db", inst.dbPath], io())).toBe(0);
      expect(text()).toMatch(/working\. 1 Project API key/);
      expect(revoked()).toBe(false);
      // Forced recovery revokes it anyway.
      expect(await runCli(["access-recovery", "--db", inst.dbPath, "--force"], io())).toBe(0);
      expect(text()).toMatch(/Revoked 1 Project API key\(s\)[\s\S]*Issue new keys and grants/);
      expect(revoked()).toBe(true);
    });

    it("replaces first-time trust guidance when an incomplete journal appears and honours offline dashboard recovery", async () => {
      liveKey();
      const status = ["access-status", "--db", inst.dbPath];
      expect(await runCli(status, io())).toBe(0);
      expect(text()).toContain("--trust-current-state");

      const dir = path.join(inst.secretsDir, "access-journal");
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "segment-000001.jsonl"), "");
      lines = [];
      expect(await runCli(status, io())).toBe(0);
      expect(text()).toContain("SUSPENDED (journal-untrusted)");
      expect(text()).toContain("--discard-untrusted-journal");
      expect(text()).not.toContain("--trust-current-state");
      expect(text()).toContain("Dashboard sign-in: LOCKED (journal-untrusted)");

      // Dashboard recovery can precede machine recovery. Another status check
      // must neither relock the dashboard nor silently revoke the old key.
      expect(await runCli(["dashboard-recovery", "--db", inst.dbPath, "--admin", "admin"], io(["new-passphrase", "new-passphrase"]))).toBe(0);
      lines = [];
      expect(await runCli(status, io())).toBe(0);
      expect(text()).toContain("SUSPENDED (journal-untrusted)");
      expect(text()).not.toContain("Dashboard sign-in: LOCKED");
      expect(revoked()).toBe(false);
    });

    it("an unverifiable journal locks dashboard sign-in; only dashboard-recovery lifts it, and prints no password (H3b)", async () => {
      expect(await runCli(["access-status", "--db", inst.dbPath], io())).toBe(0);
      fs.appendFileSync(path.join(inst.secretsDir, "access-journal", "segment-000001.jsonl"), "garbage\n");
      lines = [];
      expect(await runCli(["access-status", "--db", inst.dbPath], io())).toBe(0);
      expect(text()).toMatch(/Dashboard sign-in: LOCKED \(journal-untrusted\)[\s\S]*dashboard-recovery --db <path> --admin <username>/);
      expect(await runCli(["access-recovery", "--db", inst.dbPath, "--discard-untrusted-journal"], io())).toBe(0);
      lines = [];
      expect(await runCli(["access-status", "--db", inst.dbPath], io())).toBe(0);
      expect(text()).toMatch(/Dashboard sign-in: LOCKED/);

      const passwordFile = path.join(root, "new-admin-password.txt");
      fs.writeFileSync(passwordFile, "a-new-admin-password\n");
      expect(await runCli(["dashboard-recovery", "--db", inst.dbPath, "--password-file", passwordFile], io())).toBe(2);
      fs.writeFileSync(path.join(root, "short.txt"), "short\n");
      expect(await runCli(["dashboard-recovery", "--db", inst.dbPath, "--admin", "admin", "--password-file", path.join(root, "short.txt")], io())).toBe(2);
      lines = [];
      expect(await runCli(["dashboard-recovery", "--db", inst.dbPath, "--admin", "admin", "--password-file", passwordFile], io())).toBe(0);
      expect(text()).toMatch(/Kept admin as the only administrator/);
      expect(everything()).not.toContain("a-new-admin-password");
      expect(everything()).not.toMatch(/\$2[aby]\$/);
      const db = new Database(inst.dbPath, { readonly: true });
      try {
        const hash = db.prepare("SELECT password_hash FROM users WHERE username = 'admin'").pluck().get() as string;
        expect(await bcrypt.compare("a-new-admin-password", hash)).toBe(true);
      } finally {
        db.close();
      }
      lines = [];
      expect(await runCli(["access-status", "--db", inst.dbPath], io())).toBe(0);
      expect(text()).not.toMatch(/Dashboard sign-in/);
      expect(await runCli(["dashboard-recovery", "--db", inst.dbPath, "--admin", "admin", "--password-file", passwordFile], io())).toBe(1);
      expect(errors.join()).toMatch(/not locked/);
    });

    it("only unlocks the dashboard after matching password entries of at least eight characters", async () => {
      const db = new Database(inst.dbPath);
      try {
        db.transaction(() => lockDashboard(db, "journal-untrusted", 1))();
      } finally {
        db.close();
      }
      const argv = ["dashboard-recovery", "--db", inst.dbPath, "--admin", "admin"];
      const before = sha(inst.dbPath);
      const password = "sample08";
      async function prompted(first: string, repeat: string) {
        const questions: string[] = [];
        const code = await runCli(argv, {
          ...io(),
          prompt: async question => {
            questions.push(question);
            return questions.length === 1 ? first : repeat;
          },
        });
        expect(questions).toHaveLength(2);
        const output = [everything(), ...questions].join("\n");
        expect(output.includes(first) || output.includes(repeat)).toBe(false);
        return code;
      }

      expect(await runCli(argv, io())).toBe(2);
      expect(errors.at(-1)).toMatch(/No terminal.*--password-file/);
      expect(sha(inst.dbPath)).toBe(before);
      expect(await prompted(password, "other-08")).toBe(2);
      expect(errors.at(-1)).toMatch(/passwords do not match/);
      expect(sha(inst.dbPath)).toBe(before);
      expect(await prompted("short07", "short07")).toBe(2);
      expect(errors.at(-1)).toMatch(/at least 8 characters/);
      expect(sha(inst.dbPath)).toBe(before);
      expect(lines).toHaveLength(0);

      expect(await prompted(password, password)).toBe(0);
      expect(text()).toMatch(/Kept admin as the only administrator/);
      expect(everything()).not.toMatch(/\$2[aby]\$/);
      const recovered = new Database(inst.dbPath, { readonly: true });
      try {
        expect(dashboardLock(recovered)).toBeNull();
        const hash = recovered.prepare("SELECT password_hash FROM users WHERE username = 'admin'").pluck().get() as string;
        expect(await bcrypt.compare(password, hash)).toBe(true);
      } finally {
        recovered.close();
      }
    });

    it("refuses while the backend has the database open", async () => {
      const held = new Database(inst.dbPath);
      held.prepare("SELECT 1 FROM system_settings").get();
      try {
        expect(await runCli(["access-status", "--db", inst.dbPath], io())).toBe(1);
        expect(errors.join()).toMatch(/in use.*Stop the backend/s);
      } finally {
        held.close();
      }
    });

    it("after recover, access stays suspended and recover says access-recovery is required; access-recovery revokes the old keys", async () => {
      liveKey();
      expect(await runCli(["access-init", "--db", inst.dbPath, "--trust-current-state"], io())).toBe(0);
      fs.rmSync(inst.keyringFile);
      fs.rmSync(path.join(inst.secretsDir, "keyring.prev.json"), { force: true });
      lines = [];
      expect(await runCli(["recover", "--db", inst.dbPath, "--discard-undecryptable"], io())).toBe(0);
      expect(text()).toMatch(/Project API \(machine\) access is SUSPENDED: callers get 503[\s\S]*1 key\(s\) and 0 grant\(s\) are not trusted/);
      expect(text()).toMatch(/Required next: aeolus-secrets access-recovery --db .* --discard-untrusted-journal/);
      expect(text()).toMatch(/Dashboard sign-in is LOCKED as well[\s\S]*dashboard-recovery/);
      expect(text()).not.toMatch(/Unaffected[^\n]*Project API/);

      lines = [];
      expect(await runCli(["access-status", "--db", inst.dbPath], io())).toBe(0);
      expect(text()).toMatch(/SUSPENDED \(keyring-recovered\)[\s\S]*secrets keyring was lost[\s\S]*--discard-untrusted-journal/);
      expect(await runCli(["access-init", "--db", inst.dbPath, "--trust-current-state"], io())).toBe(1);
      expect(await runCli(["access-recovery", "--db", inst.dbPath], io())).toBe(1);
      expect(errors.join()).toMatch(/cannot be trusted/);
      expect(revoked()).toBe(false);
      lines = [];
      expect(await runCli(["access-recovery", "--db", inst.dbPath, "--discard-untrusted-journal"], io())).toBe(0);
      expect(text()).toMatch(/Revoked 1 Project API key\(s\)[\s\S]*moved to .*access-journal\.untrusted-/);
      expect(revoked()).toBe(true);
      lines = [];
      expect(await runCli(["access-status", "--db", inst.dbPath], io())).toBe(0);
      expect(text()).toMatch(/Machine access: working/);
    });
  });
});

// src/__integration__/secrets-rotation-crash.integration.test.ts — H2c: rotation, pruning
// and recovery killed with SIGKILL at each stage boundary in a real child process, then
// restarted by a fresh process against whatever is on disk. Complements the
// injected-exception tests in secrets/key-rotation.test.ts: here no finally block,
// rollback handler or file close runs in the killed process.
import Database from "better-sqlite3";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../cli/aeolus-secrets.js";
import { readBinding } from "../secrets/binding.js";
import { activeKey, loadKeyring } from "../secrets/keyring.js";
import { readRotationMarker, type PrunePoint, type RotationPoint } from "../secrets/key-rotation.js";
import type { RecoveryPoint } from "../secrets/recovery.js";
import { startSecrets } from "../secrets/startup.js";
import { createInstallation, decryptAll, envelopeKeyIds, keyStatuses, lookup, removeInstallation, temporaryFiles, type Installation } from "../__test-helpers__/h2c-fixtures.js";

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "__test-helpers__", "h2c-crash-child.ts");
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TIMEOUT = 120_000;

let inst: Installation;
beforeEach(() => { inst = createInstallation(); });
afterEach(() => removeInstallation(inst));

function child(operation: string, point?: string): { killed: boolean; stdout: string; stderr: string; status: number | null } {
  const result = spawnSync(process.execPath, ["--no-node-snapshot", "--import", "tsx", CHILD, operation, inst.dbPath, ...(point ? [point] : [])], {
    cwd: REPO, encoding: "utf8", timeout: 60_000, env: { ...process.env, LOG_LEVEL: "silent" },
  });
  return { killed: result.signal === "SIGKILL" || (process.platform === "win32" && result.stderr.includes("killed at")), stdout: result.stdout, stderr: result.stderr, status: result.status };
}

function killAt(operation: string, point: string): void {
  const result = child(operation, point);
  expect(result.stderr).toContain(`killed at ${point}`);
  expect(result.killed).toBe(true);
  expect(result.stdout).not.toContain("completed");
}

function completes(operation: string): void {
  const result = child(operation);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain("completed");
}

/** A restart: a fresh connection and the real startup sequence. */
function restart(): ReturnType<typeof startSecrets> {
  const db = new Database(inst.dbPath);
  try {
    const result = startSecrets(db, inst.dbPath, lookup, {});
    expect(decryptAll(db, result.keyring)).toEqual(inst.fixture.secrets);
    return result;
  } finally {
    db.close();
  }
}

function inspect<T>(read: (db: Database.Database) => T): T {
  const db = new Database(inst.dbPath, { readonly: true });
  try { return read(db); } finally { db.close(); }
}

const isLinux = process.platform === "linux";

describe("rotation killed at each boundary", () => {
  const unused: RotationPoint[] = ["after-r1", "r2-partial", "r2-before-commit"];
  const committed: RotationPoint[] = ["after-r2", "r3-temp-written", "r3-previous-copied"];

  it.each(unused)("killed at %s: the transaction never committed; startup keeps the old key; rotate resumes", (point) => {
    const old = activeKey(loadKeyring(inst.keyringFile)).id;
    killAt("rotate", point);
    const pending = loadKeyring(inst.keyringFile).keys.find((key) => key.status === "pending")!.id;
    expect(inspect((db) => [...envelopeKeyIds(db).values()].every((id) => id === old))).toBe(true);
    expect(inspect(readRotationMarker)).toBeNull();
    expect(restart().rotation).toEqual({ action: "pending-unused", pendingKeyId: pending });
    completes("rotate");
    expect(keyStatuses(inst.keyringFile)).toEqual({ [old]: "retired", [pending]: "active" });
    expect(restart().rotation.action).toBe("none");
  }, TIMEOUT);

  it.each(committed)("killed at %s: the re-encryption committed; startup verifies and promotes the new key", (point) => {
    const old = activeKey(loadKeyring(inst.keyringFile)).id;
    killAt("rotate", point);
    const pending = loadKeyring(inst.keyringFile).keys.find((key) => key.status === "pending")!.id;
    expect(inspect((db) => [...envelopeKeyIds(db).values()].every((id) => id === pending))).toBe(true);
    expect(restart().rotation).toEqual({ action: "completed", fromKeyId: old, toKeyId: pending });
    expect(keyStatuses(inst.keyringFile)).toEqual({ [old]: "retired", [pending]: "active" });
    expect(temporaryFiles(inst.secretsDir)).toEqual([]);
    expect(restart().rotation.action).toBe("none");
  }, TIMEOUT);

  it("killed after R3, before the marker is cleared: startup clears it", () => {
    killAt("rotate", "after-r3");
    expect(inspect(readRotationMarker)).not.toBeNull();
    expect(Object.values(keyStatuses(inst.keyringFile)).sort()).toEqual(["active", "retired"]);
    expect(restart().rotation.action).toBe("completed");
    expect(inspect(readRotationMarker)).toBeNull();
  }, TIMEOUT);

  it("killed again and again while startup finishes the rotation, then a clean start", () => {
    killAt("rotate", "after-r2");
    for (const point of ["r3-temp-written", "r3-previous-copied", "after-r3"] as const) killAt("startup", point);
    expect(Object.values(keyStatuses(inst.keyringFile)).sort()).toEqual(["active", "retired"]);
    expect(restart().rotation.action).toBe("completed");
    expect(restart().rotation.action).toBe("none");
    expect(temporaryFiles(inst.secretsDir)).toEqual([]);
  }, TIMEOUT);

  it("rotate → restart → rotate again across processes", () => {
    completes("rotate");
    restart();
    completes("rotate");
    expect(Object.values(keyStatuses(inst.keyringFile))).toEqual(["retired", "retired", "active"]);
    restart();
  }, TIMEOUT);

  it("refuses to start while another process (the backend) holds the database, then works once it is gone", async () => {
    const holder = spawn(process.execPath, ["--no-node-snapshot", "--import", "tsx", CHILD, "hold", inst.dbPath], { cwd: REPO, env: { ...process.env, LOG_LEVEL: "silent" } });
    await new Promise<void>((resolve, reject) => {
      holder.stdout.on("data", (chunk: Buffer) => { if (chunk.toString().includes("holding")) resolve(); });
      holder.on("exit", () => reject(new Error("holder exited early")));
    });
    const blocked = child("rotate");
    expect(blocked.stderr).toMatch(/in use.*Stop the backend/s);
    expect(blocked.status).toBe(3);
    expect(loadKeyring(inst.keyringFile).keys).toHaveLength(1);
    holder.kill("SIGKILL");
    await new Promise((resolve) => holder.on("exit", resolve));
    completes("rotate");
  }, TIMEOUT);
});

describe("pruning killed at each boundary", () => {
  it.each<PrunePoint>(["p1-before-commit", "after-p1", "p2-temp-written", "p2-previous-copied", "after-p2"])("killed at %s: startup works; pruning again finishes", (point) => {
    completes("rotate");
    completes("rotate");
    const active = activeKey(loadKeyring(inst.keyringFile)).id;
    killAt("prune", point);
    restart();
    completes("prune");
    expect(Object.keys(keyStatuses(inst.keyringFile))).toEqual([active]);
    expect(inspect((db) => readBinding(db)!.keys.map((key) => key.id))).toEqual([active]);
    restart();
  }, TIMEOUT);
});

describe("recovery killed at each boundary", () => {
  const lose = () => {
    fs.rmSync(inst.keyringFile);
    fs.rmSync(path.join(inst.secretsDir, "keyring.prev.json"), { force: true });
  };
  const restartAfterRecovery = () => {
    const db = new Database(inst.dbPath);
    try { return startSecrets(db, inst.dbPath, lookup, {}); } finally { db.close(); }
  };

  it.each<RecoveryPoint>(["after-keyring-created", "in-transaction"])("killed at %s: startup refuses; recover again finishes", (point) => {
    lose();
    killAt("recover", point);
    expect(() => restartAfterRecovery()).toThrow(/different installation/);
    completes("recover");
    expect(restartAfterRecovery().outcome).toBe("ready");
  }, TIMEOUT);

  it("never leaves an unbound fallback if access recovery precedes restart", async () => {
    lose();
    killAt("recover", "after-commit");
    expect(loadKeyring(inst.keyringFile).boundAt).toBeUndefined();
    const result = await runCli(["access-recovery", "--db", inst.dbPath, "--discard-untrusted-journal"], {
      env: {}, out: () => {}, err: () => {},
    });
    expect(result).toBe(0);
    expect(restartAfterRecovery().outcome).toBe("ready");
    const current = loadKeyring(inst.keyringFile);
    const previous = loadKeyring(path.join(inst.secretsDir, "keyring.prev.json"));
    expect(current.accessJournal).toBeDefined();
    expect(current.boundAt).toEqual(expect.any(Number));
    expect(previous.boundAt).toBe(current.boundAt);
    expect(previous.installationId).toBe(current.installationId);
  }, TIMEOUT);

  it("killed after the database committed: the next startup finishes the binding", () => {
    lose();
    killAt("recover", "after-commit");
    expect(loadKeyring(inst.keyringFile).boundAt).toBeUndefined();
    expect(restartAfterRecovery().outcome).toBe("ready");
    expect(loadKeyring(inst.keyringFile).boundAt).toEqual(expect.any(Number));
  }, TIMEOUT);
});

it.runIf(isLinux)("on Linux the child is ended by the SIGKILL signal itself", () => {
  const result = spawnSync(process.execPath, ["--no-node-snapshot", "--import", "tsx", CHILD, "rotate", inst.dbPath, "after-r2"], {
    cwd: REPO, encoding: "utf8", timeout: 60_000, env: { ...process.env, LOG_LEVEL: "silent" },
  });
  expect(result.signal).toBe("SIGKILL");
  expect(result.status).toBeNull();
}, TIMEOUT);

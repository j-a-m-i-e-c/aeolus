import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-h5-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const from = path.join(cwd, "from");
  const to = path.join(cwd, "to");
  fs.mkdirSync(from);
  fs.mkdirSync(to);
  const script = fileURLToPath(new URL("./restore-fixture.mjs", import.meta.url));
  const run = (action) => execFileSync(process.execPath, [script, action], { cwd, stdio: "pipe" });
  return { cwd, from, to, run };
}

it("captures a committed WAL row online and restores only the snapshot into fresh storage", (t) => {
  const { cwd, from, to, run } = fixture(t);
  const db = new DatabaseSync(path.join(from, "aeolus.db"));
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE users(username TEXT); PRAGMA wal_checkpoint(TRUNCATE)");
    db.exec("INSERT INTO users VALUES ('h5-other-admin')");
    assert.ok(fs.statSync(path.join(from, "aeolus.db-wal")).size > 0);
    run("snapshot");
    db.exec("DELETE FROM users");
  } finally {
    db.close();
  }
  const retained = path.join(cwd, "retained");
  fs.renameSync(from, retained);
  fs.renameSync(to, from);
  fs.mkdirSync(to);
  fs.writeFileSync(path.join(from, "unrelated"), "ignored");
  run("restore");
  assert.deepEqual(fs.readdirSync(to), ["aeolus.db"]);
  for (const [folder, count] of [[retained, 0], [to, 1]]) {
    const db = new DatabaseSync(path.join(folder, "aeolus.db"), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT count(*) AS n FROM users").get().n, count);
    } finally {
      db.close();
    }
  }
});

it("refuses a stale WAL or an existing database without touching either", (t) => {
  const { to, run } = fixture(t);
  for (const file of ["aeolus.db-wal", "aeolus.db-shm", "aeolus.db"]) {
    const item = path.join(to, file);
    fs.writeFileSync(item, "preserve");
    for (const action of ["snapshot", "restore"]) assert.throws(() => run(action), /non-empty destination/);
    assert.equal(fs.readFileSync(item, "utf8"), "preserve");
    fs.unlinkSync(item);
  }
});

it("rejects a damaged snapshot before the backend can use it", (t) => {
  const { from, run } = fixture(t);
  fs.writeFileSync(path.join(from, "aeolus.db"), Buffer.alloc(1000, 1));
  assert.throws(() => run("restore"), /not a database|integrity check failed/);
});

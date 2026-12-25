// Run only inside the H5 fixture. "from" and "to" are separate disposable
// mounts. The source is read-only and the secrets volume is never mounted.
import { constants, copyFileSync, readdirSync } from "node:fs";
import { backup, DatabaseSync } from "node:sqlite";

const action = process.argv[2];
const source = "from/aeolus.db";
const target = "to/aeolus.db";
if (readdirSync("to").length) throw new Error("Refusing a non-empty destination, including SQLite sidecars");

if (action === "snapshot") {
  // The same SQLite online backup API as .backup, while the backend is writing.
  const live = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(live, target);
  } finally {
    live.close();
  }
} else if (action === "restore") {
  copyFileSync(source, target, constants.COPYFILE_EXCL);
} else {
  throw new Error("Expected snapshot or restore");
}

const staged = new DatabaseSync(target);
try {
  if (staged.prepare("PRAGMA integrity_check").get().integrity_check !== "ok") throw new Error("SQLite integrity check failed");
  // The drill commits this account just before backup and deletes it afterwards.
  if (!staged.prepare("SELECT 1 FROM users WHERE username = ?").get("h5-other-admin")) throw new Error("Missing committed administrator");
} finally {
  staged.close();
}

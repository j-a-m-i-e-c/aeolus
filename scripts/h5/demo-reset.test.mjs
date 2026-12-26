import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

const reset = fileURLToPath(new URL("../../demo/operations/reset.sh", import.meta.url));

function runReset(t, { corrupt = false, refuseRestart = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-demo-reset-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const golden = path.join(root, "golden.db");
  const data = path.join(root, "data");
  fs.mkdirSync(data);
  const hash = createHash("sha256").update("snapshot").digest("hex");
  fs.writeFileSync(golden, corrupt ? "damaged" : "snapshot");
  fs.writeFileSync(golden + ".sha256", hash + "  golden.db\n");
  const files = ["aeolus.db", "aeolus.db-wal", "aeolus.db-shm"];
  for (const file of files) fs.writeFileSync(path.join(data, file), "keep " + file);

  // Source the real host script with Compose stubbed before the first check.
  // Even on a regression, the staging copy cannot succeed or reach the health gate.
  const script = String.raw`
docker() {
  printf '%s\n' "$*" >> "$AEOLUS_REPO_ROOT/calls"
  if [[ "$*" == *" up -d "* && "$REFUSE_RESTART" == 1 ]]; then return 71; fi
}
cp() { return 73; }
chown() { :; }
source "$1"
`;
  fs.writeFileSync(path.join(root, "calls"), "");
  const result = spawnSync("bash", ["-c", script, "demo-reset-test", reset], {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: "/usr/bin:/bin",
      DOCKER_HOST: "unix://" + path.join(root, "no-daemon.sock"),
      AEOLUS_REPO_ROOT: root,
      AEOLUS_DEMO_DATA_DIR: data,
      AEOLUS_DEMO_GOLDEN_DB: golden,
      REFUSE_RESTART: refuseRestart ? "1" : "0",
    },
    timeout: 5000,
  });
  if (result.error) throw result.error;
  for (const file of files) assert.equal(fs.readFileSync(path.join(data, file), "utf8"), "keep " + file);
  const calls = fs.readFileSync(path.join(root, "calls"), "utf8").trim().split("\n").filter(Boolean);
  return { ...result, calls };
}

const linuxOnly = { skip: process.platform !== "linux" && "The demo host uses Linux, Bash and sha256sum" };

it("refuses a damaged golden before calling Compose or changing any active SQLite file", linuxOnly, (t) => {
  const { status, stderr, calls } = runReset(t, { corrupt: true });
  assert.equal(status, 1);
  assert.match(stderr, /golden database checksum verification failed/);
  assert.deepEqual(calls, []);
});

for (const refuseRestart of [false, true]) {
  const outcome = refuseRestart ? "reports a failed restart" : "reports a successful restart";
  it("preserves the active database and sidecars on staging failure and " + outcome, linuxOnly, (t) => {
    const { status, stderr, calls } = runReset(t, { refuseRestart });
    assert.equal(status, 73);
    assert.equal(calls.length, 2);
    assert.match(calls[0], / stop backend simulator$/);
    assert.match(calls[1], / up -d backend simulator$/);
    assert.match(stderr, /RESET FAILED/);
    assert.match(stderr, refuseRestart ? /RESTART FAILED/ : /Services restarted/);
  });
}

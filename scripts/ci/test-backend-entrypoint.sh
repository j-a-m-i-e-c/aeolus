#!/bin/sh
# Run in the backend build with /tmp mounted as tmpfs. Exercise the actual
# command after exec, including arguments a wrapper could split or consume.
set -eu

check_startup() {
  uid=$1
  gid=$2
  shift 2
  "$@" node -e '
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    const [uid, gid] = process.argv.slice(1, 3).map(Number);
    assert.notEqual(uid, 0);
    assert.notEqual(gid, 0);
    assert.deepEqual([process.getuid(), process.geteuid()], [uid, uid]);
    assert.deepEqual([process.getgid(), process.getegid()], [gid, gid]);
    assert.deepEqual(process.getgroups(), [gid]);
    assert.deepEqual(process.argv.slice(3), ["two words", "", "--flag"]);
    assert.equal(process.env.ENTRYPOINT_PROBE, "value with spaces");
    const { DB_PATH, AEOLUS_SECRETS_DIR, MQTT_CONFIG_FILE } = process.env;
    for (const path of [DB_PATH, AEOLUS_SECRETS_DIR, MQTT_CONFIG_FILE]) {
      const stat = fs.statSync(path);
      assert.deepEqual([stat.uid, stat.gid], [uid, gid]);
    }
    assert.equal(fs.statSync(AEOLUS_SECRETS_DIR).mode & 0o777, 0o700);
    fs.writeFileSync(AEOLUS_SECRETS_DIR + "/probe", "test");
    fs.writeFileSync(MQTT_CONFIG_FILE, "test");
    const db = new (require("better-sqlite3"))(DB_PATH);
    assert.equal(db.pragma("journal_mode = WAL", { simple: true }), "wal");
    db.exec("CREATE TABLE IF NOT EXISTS probe (value INTEGER); INSERT INTO probe VALUES (1)");
    db.close();
  ' -- "$uid" "$gid" "two words" "" "--flag"
}

test "$(id -u)" = 0
work=$(mktemp -d /tmp/entrypoint.XXXXXXXX)
trap 'rm -rf "$work"' EXIT
export ENTRYPOINT_PROBE="value with spaces"
export DB_PATH="$work/data/test.db"
export AEOLUS_SECRETS_DIR="$work/keys"
export MQTT_CONFIG_FILE="$work/broker/mosquitto.conf"
mkdir "$work/data" "$work/keys" "$work/broker"
chmod 755 "$work" "$work/keys"
touch "$DB_PATH" "$MQTT_CONFIG_FILE"
chmod 600 "$DB_PATH" "$MQTT_CONFIG_FILE"
check_startup "$(id -u aeolus)" "$(id -g aeolus)" docker-entrypoint.sh

# An explicit numeric user brings its own writable storage and keeps its IDs.
chown -R 1000:1001 "$work"
check_startup 1000 1001 setpriv --reuid=1000 --regid=1001 --clear-groups -- docker-entrypoint.sh

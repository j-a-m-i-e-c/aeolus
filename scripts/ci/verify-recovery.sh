#!/usr/bin/env bash
# Reuse the disposable E2E build. H5 creates its own network and volumes.
# Docker exceptions and the raw report can contain generated credentials.
set -euo pipefail
cd "$(dirname "$0")/../.."
image=$(docker image inspect --format '{{.Id}}' aeolus-e2e-app:local)
[[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]] || exit 1
# Also exercise Docker's numeric identity handling with the hosted settings.
docker run --rm --network none --read-only --cap-drop ALL --user 1000:1000 \
  "$image" node -e '
    const assert = require("node:assert/strict");
    assert.deepEqual([process.getuid(), process.getgid()], [1000, 1000]);
    assert.deepEqual(process.getgroups(), [1000]);
    require("bcrypt");
    new (require("better-sqlite3"))(":memory:").close();
  '
umask 077
log=$(mktemp "${RUNNER_TEMP:?}/aeolus-recovery.XXXXXXXX")
trap 'rm -f "$log"' EXIT
if ! H5_DRILL_IMAGE="$image" node scripts/h5/adverse-drill.mjs --no-build --recovery-only >"$log" 2>&1; then
  passed=$(grep -c '^PASS  ' "$log" || true)
  echo "::error::Disposable recovery rehearsal failed after $passed successful checks. Reproduce locally with npm run test:h5-drill -- --recovery-only. Raw output withheld."
  exit 1
fi
echo "Disposable database recovery and restart passed."

#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

# Report both graphs on failure. Offline npm can claim zero findings without
# contacting the registry, so override offline mode and local omit settings.
failed=0
for project in . frontend; do
  echo "Auditing $project/package-lock.json"
  if [[ ! -f "$project/package-lock.json" ]]; then
    echo "Missing $project/package-lock.json" >&2
    failed=1
  elif ! (cd "$project" && npm audit --package-lock-only --offline=false \
      --include=dev --include=optional --include=peer --audit-level=high); then
    echo "Audit failed for $project/package-lock.json" >&2
    failed=1
  fi
done
exit "$failed"

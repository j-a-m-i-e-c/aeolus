#!/usr/bin/env bash
# The caller owns the disposable stack. Keep one login and first-attempt
# results in both pull request and tag validation. Daily E2E runs every spec.
set -euo pipefail
cd "$(dirname "$0")/../.."

specs=(
  e2e/automation-project.spec.ts
  e2e/automation-networking.spec.ts
  e2e/sandbox-boundary.spec.ts
  e2e/session-drafts.spec.ts
  e2e/storage-settings.spec.ts
  e2e/storage-creation.spec.ts
  e2e/library-install.spec.ts
  e2e/reader-navigation.spec.ts
  e2e/device-history.spec.ts
)
# Playwright treats paths as filters and silently ignores a missing one.
for spec in "${specs[@]}"; do
  test -f "$spec" || { echo "::error::Missing browser spec $spec"; exit 1; }
done
npx playwright test --project=chromium --retries=0 "${specs[@]}" "$@"

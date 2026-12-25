#!/usr/bin/env bash
# Offline contract for the summary. No scanner, Docker, images or network.
set -euo pipefail
cd "$(dirname "$0")"
summary() {
  jq -r --arg component backend --arg arch arm64 -f image-fix-counts.jq
}
empty=$(echo '{"matches":[]}' | summary)
[[ -z "$empty" ]]
actual=$(jq -n '
  def matchrow($pkg; $severity; $state; $versions):
    {artifact: {type: $pkg, name: "private-example"},
     vulnerability: {severity: $severity, fix: {state: $state, versions: $versions}}};
  {matches: [
    matchrow("deb"; "Critical"; "fixed"; ["example", "also-private"]),
    matchrow("deb"; "critical"; "not-fixed"; []),
    matchrow("deb"; "critical"; "wont-fix"; []),
    matchrow("deb"; "critical"; "fixed"; []),
    matchrow("apk"; "HIGH"; "fixed"; [" "]),
    matchrow("apk"; "high"; "fixed"; ["example"]),
    matchrow("npm"; "High"; "future"; null),
    matchrow("private-example"; "high"; "fixed"; null),
    {vulnerability: {severity: "High"}},
    matchrow("npm"; "Medium"; "fixed"; ["example"])
  ]}' | summary)
expected='| backend | linux/arm64 | critical | deb | 1 | 1 | 1 | 1 |
| backend | linux/arm64 | high | apk | 1 | 0 | 0 | 1 |
| backend | linux/arm64 | high | npm | 0 | 0 | 0 | 1 |
| backend | linux/arm64 | high | other | 0 | 0 | 0 | 2 |'
if [[ "$actual" != "$expected" ]]; then
  echo "Unexpected image summary. Raw output withheld." >&2
  exit 1
fi

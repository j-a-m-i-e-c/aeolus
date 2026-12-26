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
  def go($locations):
    matchrow("go-module"; "High"; "fixed"; ["private-version"]) |
    .artifact.locations = $locations | .vulnerability.id = "private-advisory";
  {path: "/app/node_modules/private/bin/tool"} as $app |
  {path: "/usr/sbin/private"} as $system |
  {matches: [
    matchrow("deb"; "Critical"; "fixed"; ["example", "also-private"]),
    matchrow("deb"; "critical"; "not-fixed"; []),
    matchrow("deb"; "critical"; "wont-fix"; []),
    matchrow("deb"; "critical"; "fixed"; []),
    matchrow("apk"; "HIGH"; "fixed"; [" "]),
    matchrow("apk"; "high"; "fixed"; ["example"]),
    go([$app, $app, {path: "/app/node_modules/another/tool"}]),
    go([$system, {path: "/bin/private"}, {path: "/usr/local/bin/private"}]),
    go([$app, $system]),
    go([$app, null]),
    go([$system, {path: 42}]),
    go([{path: "/app/node_modules-extra/tool"}]),
    go([{path: "/usr/bin/../private"}]),
    go([{path: "/opt/private"}]),
    go([]),
    go($app),
    (go(null) | del(.artifact.locations)),
    (go([$app]) | .vulnerability.severity = "critical" | .vulnerability.fix = "malformed"),
    (go([$system]) | .vulnerability.fix = {state: "not-fixed"}),
    matchrow("npm"; "High"; "future"; null),
    matchrow("private-example"; "high"; "fixed"; null),
    (go([$app]) | .artifact = "malformed"),
    {vulnerability: {severity: "High"}},
    matchrow("npm"; "Medium"; "fixed"; ["example"])
  ]}' | summary)
expected='| backend | linux/arm64 | critical | deb | 1 | 1 | 1 | 1 |
| backend | linux/arm64 | critical | go-module (app dependency) | 0 | 0 | 0 | 1 |
| backend | linux/arm64 | high | apk | 1 | 0 | 0 | 1 |
| backend | linux/arm64 | high | go-module (app dependency) | 1 | 0 | 0 | 0 |
| backend | linux/arm64 | high | go-module (system binary) | 1 | 1 | 0 | 0 |
| backend | linux/arm64 | high | go-module (unknown location) | 9 | 0 | 0 | 0 |
| backend | linux/arm64 | high | npm | 0 | 0 | 0 | 1 |
| backend | linux/arm64 | high | other | 1 | 0 | 0 | 2 |'
if [[ "$actual" != "$expected" ]]; then
  echo "Unexpected image summary. Raw output withheld." >&2
  exit 1
fi

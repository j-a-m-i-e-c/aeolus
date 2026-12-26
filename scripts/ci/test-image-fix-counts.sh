#!/usr/bin/env bash
# Offline contract for the summary. No scanner, Docker, images or network.
set -euo pipefail
cd "$(dirname "$0")"
summary() {
  jq -ser --arg component backend --arg arch arm64 -f image-fix-counts.jq 2>/dev/null
}
reject() {
  local output
  if output=$(summary <<<"$1") || [[ -n "$output" ]]; then
    echo "Invalid image report accepted or partially emitted. Raw output withheld." >&2
    exit 1
  fi
}
empty='{"descriptor":{"name":"grype"},"source":{"type":"image","target":{"os":"linux","architecture":"arm64"}},"matches":[]}'
totals='| backend | linux/arm64 | 0 | 0 | 0 | 0 | 0 | 0 |'
zero="$totals
| backend | linux/arm64 | unavailable | unavailable |"
for input in "$empty" "$(jq '.ignoredMatches = null' <<<"$empty")" "$(jq '.ignoredMatches = []' <<<"$empty")"; do
  [[ "$(summary <<<"$input")" == "$zero" ]]
done

digest="sha256:$(printf 'ab%.0s' {1..32})"
for built in 2026-12-26T03:04:05Z 2024-02-29T13:14:15+11:00; do
  sample=$(jq --arg digest "$digest" --arg built "$built" '
    .source.target.manifestDigest = $digest |
    .source.target.imageID = "private-config" |
    .descriptor.db.status = {built:$built, valid:true, path:"private-path"}
  ' <<<"$empty")
  [[ "$(summary <<<"$sample")" == "$totals
| backend | linux/arm64 | $digest | $built |" ]]
done
for invalid in '.descriptor.db.status.valid = false' '.descriptor.db = "private"' \
    '.descriptor.db.status.built = "2026-02-29T12:34:56Z"' '.descriptor.db.status.built += "\nprivate"' \
    '.descriptor.db.status.built = "2026-02-28T04:03:00+26:00"'; do
  [[ "$(jq "$invalid" <<<"$sample" | summary)" == "$totals
| backend | linux/arm64 | $digest | unavailable |" ]]
done
for invalid in '.source.target.manifestDigest += "\n"' '.source.target.manifestDigest = {}' \
    '.source.target.manifestDigest = "sha256:private"' '.source.target.manifestDigest += "a"'; do
  [[ "$(jq "$invalid" <<<"$sample" | summary)" == "$totals
| backend | linux/arm64 | unavailable | $built |" ]]
done
reject ""
reject "$empty$empty"
reject "$empty private-invalid-json"
other=$(jq '.source.target.architecture = "amd64" | .matches = [{vulnerability:{severity:"High"}}]' <<<"$empty")
reject "$other"
reject "$empty$other"
for invalid in '.descriptor.name = "other"' '.source.type = "other"' '.source.target.os = "other"' \
    'del(.matches)' '.matches = {}' '.matches = [{vulnerability:{severity:" "}}]' \
    '.ignoredMatches = false' '.ignoredMatches = {}' '.ignoredMatches = [null]'; do
  reject "$(jq "$invalid" <<<"$empty")"
done

actual=$(jq '
  def matchrow($pkg; $severity; $state; $versions):
    {artifact: {type: $pkg, name: "private-example"},
     vulnerability: {severity: $severity, fix: {state: $state, versions: $versions}}};
  def go($locations):
    matchrow("go-module"; "High"; "fixed"; ["private-version"]) |
    .artifact.locations = $locations | .vulnerability.id = "private-advisory";
  {path: "/app/node_modules/private/bin/tool"} as $app |
  {path: "/usr/sbin/private"} as $system |
  .ignoredMatches = [go([$app]), matchrow("npm"; "Critical"; "fixed"; ["private"])] |
  .matches = [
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
    matchrow("npm"; "Medium"; "fixed"; ["example"]),
    matchrow("npm"; "Low"; "fixed"; ["example"]),
    matchrow("npm"; "Unknown"; "fixed"; ["example"])
  ]' <<<"$empty" | summary)
expected='| backend | linux/arm64 | 5 | 18 | 1 | 1 | 1 | 2 |
| backend | linux/arm64 | unavailable | unavailable |
| backend | linux/arm64 | critical | deb | 1 | 1 | 1 | 1 |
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

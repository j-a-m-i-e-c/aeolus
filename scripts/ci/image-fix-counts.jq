# Emit only fixed labels, counts, a validated manifest digest and a database timestamp.
def go_location:
  (.path? // null) |
  if type != "string" or test("[[:cntrl:]]|//|/$|/\\.\\.?(/|$)") then "unknown location"
  elif startswith("/app/node_modules/") then "app dependency"
  elif test("^/(usr/(local/)?)?s?bin/[^/]+$") then "system binary"
  else "unknown location" end;

def ecosystem:
  (.artifact.type? // null) as $type |
  if $type == "deb" or $type == "apk" or $type == "npm" then $type
  elif $type == "go-module" then
    # One label per match, even when a binary appears at multiple locations.
    .artifact.locations |
    if type == "array" then map(go_location) | unique else [] end |
    if length == 1 then .[0] else "unknown location" end |
    "go-module (" + . + ")"
  else "other" end;

def disposition:
  (.vulnerability.fix | if type == "object" then . else {} end) as $fix |
  if $fix.state == "fixed" and ($fix.versions | type) == "array"
      and any($fix.versions[]; type == "string" and test("\\S")) then "reported"
  elif $fix.state == "not-fixed" then "not-fixed"
  elif $fix.state == "wont-fix" then "wont-fix"
  else "unknown" end;

def row:
  [$component, ("linux/" + $arch)] + . | "| " + join(" | ") + " |";

def totals:
  [.matches[].vulnerability.severity | ascii_downcase] as $levels |
  (.ignoredMatches | length) as $ignored |
  ["critical", "high", "medium", "low"] |
  map(. as $level | [$levels[] | select(. == $level)] | length) |
  . + [(($levels | length) - add), $ignored] | row;

# The image ID identifies the config, not the selected platform's manifest.
# Optional metadata must never suppress an otherwise valid match count.
def manifest:
  (.source.target.manifestDigest | select(type == "string") |
    select(test("\\Asha256:[0-9a-f]{64}\\z"))) // "unavailable";

def database_built:
  (try (.descriptor.db.status | select(.valid == true) | .built |
    select(type == "string") |
    select(test("\\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])\\z")) |
    # Round-trip the local date and time to reject impossible calendar dates.
    (.[0:19] + "Z") as $clock |
    select(($clock | fromdateiso8601 | todateiso8601) == $clock))) // "unavailable";

def details:
  [.matches[] | (.vulnerability.severity | ascii_downcase) as $severity |
    select($severity == "high" or $severity == "critical") |
    {severity: $severity, type: ecosystem, fix: disposition}]
  | group_by(.severity, .type)[]
  | . as $group
  | ["reported", "not-fixed", "wont-fix", "unknown"]
  | map(. as $state | [$group[] | select(.fix == $state)] | length)
  | [$group[0].severity, $group[0].type] + . | row;

# Run with jq --slurp --exit-status. Validate the entire input before producing
# any table. An absent or null ignoredMatches has length zero.
select(length == 1) | .[0] |
select(.descriptor.name == "grype" and .source.type == "image" and
       .source.target.os == "linux" and .source.target.architecture == $arch and
       (.matches | type == "array") and
       all(.matches[]; .vulnerability.severity | type == "string" and test("\\S")) and
       (.ignoredMatches == null or
        ((.ignoredMatches | type == "array") and all(.ignoredMatches[]; type == "object")))) |
[totals, ([manifest, database_built] | row), details][]

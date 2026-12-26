# Emit only fixed labels and counts, never package names, versions, paths or advisory IDs.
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

[.matches[] | (.vulnerability.severity | ascii_downcase) as $severity |
  select($severity == "high" or $severity == "critical") |
  {severity: $severity, type: ecosystem, fix: disposition}]
| group_by(.severity, .type)[]
| . as $group
| ["reported", "not-fixed", "wont-fix", "unknown"]
| map(. as $state | [$group[] | select(.fix == $state)] | length)
| [$component, ("linux/" + $arch), $group[0].severity, $group[0].type] + .
| "| " + join(" | ") + " |"

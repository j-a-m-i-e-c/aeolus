# Emit only fixed labels and counts, never package names, versions or advisory IDs.
def ecosystem:
  .artifact.type as $type |
  if $type == "deb" or $type == "apk" or $type == "npm"
  then $type else "other" end;

def disposition:
  .vulnerability.fix as $fix |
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

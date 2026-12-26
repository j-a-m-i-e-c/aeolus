#!/usr/bin/env bash
# GitHub-hosted Linux x64 runners. Inspect local images only, never push them.
set -euo pipefail
umask 077
script_dir=$(cd "$(dirname "$0")" && pwd)
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
say() { printf '%s\n' "$1" | tee -a "$summary"; }
warn() { echo "::warning::$1"; printf '%s\n\n' "**$1**" >> "$summary"; }
if ! bash "$script_dir/test-image-fix-counts.sh"; then
  warn "Image reports unavailable. Offline summary check failed."
  exit 1
fi
dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/aeolus-image-report.XXXXXXXX")
trap 'rm -rf "$dir"' EXIT
say "### Finished image advisory matches"
say ""
say "Counts are package and advisory matches. Severity totals exclude ignored matches. These reports are advisory only."
say ""

# Verify the upstream release archive before extracting the executable.
version=0.124.0
sha=eac3d7bfde660dcf286c32da3e470e1dd957fe5fe31bf4b32967587b35fb28fe
cd "$dir"
export GRYPE_CHECK_FOR_APP_UPDATE=false GRYPE_DB_CACHE_DIR="$dir/db"
if ! timeout -k 5 180 curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 --retry-max-time 120 --max-time 60 \
     "https://github.com/anchore/grype/releases/download/v$version/grype_${version}_linux_amd64.tar.gz" -o scanner.tgz ||
   ! echo "$sha  scanner.tgz" | sha256sum -c - ||
   ! tar -xzf scanner.tgz grype; then
  warn "Image reports unavailable. Scanner download or verification failed."
  exit 1
fi
if ! timeout -k 5 180 ./grype db update >db.log 2>&1; then
  warn "Image reports unavailable. Advisory database update failed."
  exit 1
fi
export GRYPE_DB_AUTO_UPDATE=false
say "Grype $version · fresh database check · $GITHUB_SHA"
say ""
say "| Image | Platform | Critical | High | Medium | Low | Other | Ignored |"
say "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |"
failed=0
: >fixes.md
: >inputs.md
for component in backend frontend reloader; do
  source="oci-archive:${RUNNER_TEMP:?}/$component.tar"
  for arch in amd64 arm64; do
    if [[ -s "$RUNNER_TEMP/$component.tar" ]] &&
      timeout -k 5 120 ./grype "$source" --platform "linux/$arch" -o json >matches.json 2>scan.log &&
      jq -ser --arg component "$component" --arg arch "$arch" \
        -f "$script_dir/image-fix-counts.jq" matches.json >rows.md 2>summary.log; then
      # The first two rows identify the totals and scan inputs. Detail rows
      # follow only when a critical or high match exists.
      head -n 1 rows.md | tee -a "$summary"
      sed -n '2p' rows.md >>inputs.md
      tail -n +3 rows.md >>fixes.md
    else
      failed=1
      say "| $component | linux/$arch | unavailable | — | — | — | — | — |"
    fi
  done
done
if [[ -s fixes.md ]]; then
  say ""
  say "#### Critical and high matches by package type and fix status"
  say ""
  say "Reported means the scanner lists a fix version. Check availability and compatibility separately."
  say ""
  say "| Image | Platform | Severity | Package type | Reported | Not fixed | Won’t fix | Unknown |"
  say "| --- | --- | --- | --- | ---: | ---: | ---: | ---: |"
  tee -a "$summary" <fixes.md
fi
if [[ -s inputs.md ]]; then
  say ""
  say "#### Scanned images and advisory database"
  say ""
  say "| Image | Platform | Manifest digest | Database built |"
  say "| --- | --- | --- | --- |"
  tee -a "$summary" <inputs.md
fi
if [[ $failed = 1 ]]; then
  warn "One or more image reports are unavailable. See the job summary."
  exit 1
fi

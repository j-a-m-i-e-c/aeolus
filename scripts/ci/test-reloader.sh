#!/usr/bin/env bash
# Exercise the production command without starting the Compose project.
set -euo pipefail
cd "$(dirname "$0")/../.."

# Compose can retain the YAML dollar escapes when rendering the model.
command=$(docker compose -f docker-compose.yml config --format json |
  jq -er '.services["mosquitto-reloader"] |
    select(.entrypoint == ["/bin/sh", "-c"] and (.command | length) == 1) |
    .command[0] | gsub("\\$\\$"; "$")')

# The multi-platform OCI export is not loaded into Docker. Reuse BuildKit's
# cache and load one architecture at a time under a temporary local tag.
tag="aeolus-reloader-test:$(cat /proc/sys/kernel/random/uuid)"
trap 'docker image rm "$tag" >/dev/null 2>&1 || true' EXIT
for arch in amd64 arm64; do
  docker buildx build --platform "linux/$arch" --file mosquitto/reloader.Dockerfile \
    --load --tag "$tag" .
  docker run --rm -i --pull=never --platform "linux/$arch" --network none --read-only \
    --tmpfs /watch:size=1m --cap-drop ALL --init=false --entrypoint /bin/sh \
    "$tag" -eu -s -- "$command" <<'CHECK'
# Only run the watcher under our own stand-in PID 1. It sends HUP to PID 1.
[ "$$" = 1 ] || exit 1
signals=0
trap 'signals=$((signals + 1))' HUP
mkdir /watch/staging
/bin/sh -c "$1" &
watcher=$!
expect_signal() {
  for attempt in $(seq 1 100); do
    kill -0 "$watcher"
    if [ "$signals" -eq "$1" ]; then return; fi
    sleep 0.1
  done
  echo "Expected $1 reload signals, received $signals" >&2
  exit 1
}

expect_signal 1
# Only the rename into the watched directory should be visible. Check the
# watcher stays alive across a second replacement of the same file.
for count in 2 3; do
  echo "$count" > /watch/staging/next
  mv -f /watch/staging/next /watch/password_file
  expect_signal "$count"
done
CHECK
  echo "Reloader startup and two atomic file changes passed on linux/$arch."
  docker image rm "$tag" >/dev/null
done

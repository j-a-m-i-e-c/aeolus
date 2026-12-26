#!/bin/sh
# Docker skips the entrypoint for health checks. Drop root without touching volumes.
set -eu
set -- /usr/local/bin/node /usr/local/libexec/aeolus-health.mjs
uid=$(id -u)
if [ "$uid" = 0 ]; then
  exec setpriv --reuid=aeolus --regid=aeolus --init-groups -- "$@"
fi
exec "$@"

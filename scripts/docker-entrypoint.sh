#!/bin/sh
# docker-entrypoint.sh — start-up wrapper for the Aeolus backend container.
#
# Purpose: self-heal the data-directory ownership before the app runs.
#
# The backend runs as the unprivileged "aeolus" user and stores its SQLite
# database (WAL mode) under a Docker volume mounted at the data directory.
# SQLite must create -wal/-shm sidecar files *in that directory*, so the
# directory has to be writable by the app user. A volume that was created
# root-owned by an earlier image or run makes the directory unwritable and the
# backend crash-loops with SQLITE_READONLY_DIRECTORY. Docker never re-applies
# image ownership to an existing volume, so we fix it here on every boot.
#
# If the container is started as root (the default), we ensure the data dir
# exists, chown it to the app user, then drop privileges via setpriv. If it is
# already started as a non-root user (e.g. `docker run --user 1000`), we assume
# the operator has arranged writable storage and simply exec the command.
set -e

DB_PATH="${DB_PATH:-/app/data/aeolus.db}"
DATA_DIR="$(dirname "$DB_PATH")"
APP_USER="aeolus"

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  # Only chown when needed — avoids a slow recursive chown on large volumes
  # when ownership is already correct.
  if [ "$(stat -c '%U' "$DATA_DIR")" != "$APP_USER" ]; then
    echo "aeolus-entrypoint: fixing ownership of $DATA_DIR -> $APP_USER" >&2
    chown -R "$APP_USER:$APP_USER" "$DATA_DIR"
  fi

  # The keyring directory (H2): a separate volume from the data directory so a
  # database backup never contains it. Private to the app user.
  SECRETS_DIR="${AEOLUS_SECRETS_DIR:-$(dirname "$DATA_DIR")/secrets}"
  mkdir -p "$SECRETS_DIR"
  if [ "$(stat -c '%U' "$SECRETS_DIR")" != "$APP_USER" ]; then
    echo "aeolus-entrypoint: fixing ownership of $SECRETS_DIR -> $APP_USER" >&2
    chown -R "$APP_USER:$APP_USER" "$SECRETS_DIR"
  fi
  chmod 0700 "$SECRETS_DIR"

  # Fix the shared Mosquitto runtime-config volume if it exists and is mounted.
  # The backend writes password_file and mosquitto.conf here for provisioning.
  # This must be runtime storage, never the tracked source directory.
  MQTT_CONFIG_DIR="$(dirname "${MQTT_CONFIG_FILE:-/mosquitto/config/mosquitto.conf}")"
  if [ -d "$MQTT_CONFIG_DIR" ] && [ "$(stat -c '%U' "$MQTT_CONFIG_DIR")" != "$APP_USER" ]; then
    echo "aeolus-entrypoint: fixing ownership of $MQTT_CONFIG_DIR -> $APP_USER" >&2
    chown -R "$APP_USER:$APP_USER" "$MQTT_CONFIG_DIR"
  fi

  exec setpriv --reuid="$APP_USER" --regid="$APP_USER" --init-groups -- "$@"
fi

exec "$@"

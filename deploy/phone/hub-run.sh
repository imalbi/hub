#!/bin/sh
# Supervises Hub on the server: starts it again on exit code 75 (settings/restore restart) and after a crash or a kill,
# and stays off after a clean exit (0). Keeps node's pid in PID_FILE so deploy stops the running node process directly;
# deploy first writes that pid to PID_FILE.stop, because its own `kill -9` would look like a crash.
set -eu

if [ "$#" -lt 2 ]; then
  echo "Usage: hub-run.sh PID_FILE CMD..." >&2
  exit 2
fi

PID_FILE="$1"
shift

export HUB_SUPERVISED=1

STOP_FILE="$PID_FILE.stop"
# Seconds before the first start after a crash; doubles up to 5 minutes while Hub keeps dying within a minute.
FIRST_PAUSE="${HUB_RUN_PAUSE:-5}"
PAUSE="$FIRST_PAUSE"
# A pid left by an earlier stop could be given to a new process.
rm -f "$STOP_FILE"

while true; do
  STARTED="$(date +%s)"
  "$@" &
  CHILD_PID=$!
  printf '%s\n' "$CHILD_PID" > "$PID_FILE"
  CODE=0
  wait "$CHILD_PID" || CODE=$?
  if [ "$CODE" -eq 0 ] || [ "$(cat "$STOP_FILE" 2>/dev/null || true)" = "$CHILD_PID" ]; then
    exit "$CODE"
  fi
  if [ "$CODE" -eq 75 ]; then
    sleep 1
  else
    if [ "$(($(date +%s) - STARTED))" -ge 60 ]; then PAUSE="$FIRST_PAUSE"; fi
    echo "hub-run: Hub exited with code $CODE, starting it again in $PAUSE s" >&2
    sleep "$PAUSE"
    PAUSE=$((PAUSE * 2))
    if [ "$PAUSE" -gt 300 ]; then PAUSE=300; fi
  fi
  # During the pause a deploy may have started another supervisor, which owns the pid file now.
  if [ "$(cat "$PID_FILE" 2>/dev/null || true)" != "$CHILD_PID" ]; then
    exit "$CODE"
  fi
done

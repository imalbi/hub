#!/bin/sh
# Supervises Hub on the server and restarts it only on exit code 75 (settings/restore restart).
# Keeps node's pid in PID_FILE so deploy and migrate stop the running node process directly.
set -eu

if [ "$#" -lt 2 ]; then
  echo "Usage: hub-run.sh PID_FILE CMD..." >&2
  exit 2
fi

PID_FILE="$1"
shift

export HUB_SUPERVISED=1

while true; do
  "$@" &
  CHILD_PID=$!
  printf '%s\n' "$CHILD_PID" > "$PID_FILE"
  CODE=0
  wait "$CHILD_PID" || CODE=$?
  if [ "$CODE" -ne 75 ]; then
    exit "$CODE"
  fi
  sleep 1
done

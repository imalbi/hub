#!/data/data/com.termux/files/usr/bin/sh
set -eu

termux-wake-lock

PREFIX_DIR="${PREFIX:-/data/data/com.termux/files/usr}"
SSHD_PID="$PREFIX_DIR/var/run/sshd.pid"
if [ ! -f "$SSHD_PID" ] || ! kill -0 "$(cat "$SSHD_PID" 2>/dev/null)" 2>/dev/null; then
  sshd
fi

STATE_DIR="$HOME/.local/state/hub"
PID_FILE="$STATE_DIR/hub.pid"
LOG_FILE="$STATE_DIR/hub.log"
mkdir -p "$STATE_DIR"

if [ -f "$PID_FILE" ]; then
  OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    kill "$OLD_PID" 2>/dev/null || true
    sleep 1
  fi
fi

if command -v setsid >/dev/null 2>&1; then
  setsid sh -c 'echo "$$" > "$1"; shift; exec "$@"' _ "$PID_FILE" node "$HOME/@REMOTE_DIR@/apps/server/src/index.ts" < /dev/null >> "$LOG_FILE" 2>&1 &
else
  nohup sh -c 'echo "$$" > "$1"; shift; exec "$@"' _ "$PID_FILE" node "$HOME/@REMOTE_DIR@/apps/server/src/index.ts" < /dev/null >> "$LOG_FILE" 2>&1 &
fi

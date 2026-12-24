#!/data/data/com.termux/files/usr/bin/sh
set -eu

termux-wake-lock

PREFIX_DIR="${PREFIX:-/data/data/com.termux/files/usr}"
SSHD_PID="$PREFIX_DIR/var/run/sshd.pid"
if [ ! -f "$SSHD_PID" ] || ! kill -0 "$(cat "$SSHD_PID" 2>/dev/null)" 2>/dev/null; then
  sshd
fi

# Tailscale (plan 185 B): the official static build is not PIE, so it must start without termux-exec's preload.
# `tailscale serve` settings live in its state dir and come back with the daemon.
# Android's app seccomp kills Go binaries on faccessat2 (SIGSYS), which `exec.LookPath` calls on any file it finds.
# The daemon hits it in its auto-update probe unless `tailscale set --auto-update=false` was run once (stored in
# its state); the CLI hits it at init, so run the CLI with this empty PATH too.
TS_STATE="$HOME/.local/state/tailscale"
if [ -x "$PREFIX_DIR/bin/tailscaled" ] && ! pgrep -f "$PREFIX_DIR/bin/tailscaled --" >/dev/null 2>&1; then
  mkdir -p "$TS_STATE/no-path" "$PREFIX_DIR/var/run"
  nohup env -u LD_PRELOAD PATH="$TS_STATE/no-path" "$PREFIX_DIR/bin/tailscaled" --tun=userspace-networking --socket="$PREFIX_DIR/var/run/tailscaled.sock" --statedir="$TS_STATE" < /dev/null >> "$TS_STATE/tailscaled.log" 2>&1 &
fi

# Syncthing (plan 194 decision 5): receives the PC's folders; started only when the owner installed it.
if command -v syncthing >/dev/null 2>&1 && ! pgrep -x syncthing >/dev/null 2>&1; then
  mkdir -p "$HOME/.local/state/syncthing"
  nohup syncthing serve --no-browser --no-restart < /dev/null >> "$HOME/.local/state/syncthing/syncthing.log" 2>&1 &
fi

STATE_DIR="$HOME/.local/state/hub"
PID_FILE="$STATE_DIR/hub.pid"
LOG_FILE="$STATE_DIR/hub.log"
mkdir -p "$STATE_DIR"

# The phone restarted between the two renames of a deploy: put the previous version back.
if [ ! -d "$HOME/@REMOTE_DIR@" ] && [ -d "$HOME/@REMOTE_DIR@.prev" ]; then
  mv "$HOME/@REMOTE_DIR@.prev" "$HOME/@REMOTE_DIR@"
fi

if [ -f "$PID_FILE" ]; then
  OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  # Tells a running hub-run.sh that this stop is wanted, or it would start Hub again.
  printf '%s\n' "$OLD_PID" > "$PID_FILE.stop"
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    kill "$OLD_PID" 2>/dev/null || true
    sleep 1
  fi
fi

SUPERVISOR="$STATE_DIR/hub-run.sh"
if [ -f "$SUPERVISOR" ]; then
  if command -v setsid >/dev/null 2>&1; then
    setsid sh "$SUPERVISOR" "$PID_FILE" node "$HOME/@REMOTE_DIR@/apps/server/src/index.ts" < /dev/null >> "$LOG_FILE" 2>&1 &
  else
    nohup sh "$SUPERVISOR" "$PID_FILE" node "$HOME/@REMOTE_DIR@/apps/server/src/index.ts" < /dev/null >> "$LOG_FILE" 2>&1 &
  fi
else
  if command -v setsid >/dev/null 2>&1; then
    setsid sh -c 'echo "$$" > "$1"; shift; exec "$@"' _ "$PID_FILE" node "$HOME/@REMOTE_DIR@/apps/server/src/index.ts" < /dev/null >> "$LOG_FILE" 2>&1 &
  else
    nohup sh -c 'echo "$$" > "$1"; shift; exec "$@"' _ "$PID_FILE" node "$HOME/@REMOTE_DIR@/apps/server/src/index.ts" < /dev/null >> "$LOG_FILE" 2>&1 &
  fi
fi

# Optional local battery guard: started only when the owner placed it on the server.
BG_PID_FILE="$STATE_DIR/battery-guard.pid"
BG_LOG_FILE="$STATE_DIR/battery-guard.log"
if [ -f "$HOME/battery-guard.mjs" ]; then
  if [ -f "$BG_PID_FILE" ]; then
    OLD_BG_PID="$(cat "$BG_PID_FILE" 2>/dev/null || true)"
    if [ -n "$OLD_BG_PID" ] && kill -0 "$OLD_BG_PID" 2>/dev/null; then
      kill "$OLD_BG_PID" 2>/dev/null || true
      sleep 1
    fi
  fi
  if command -v setsid >/dev/null 2>&1; then
    setsid sh -c 'echo "$$" > "$1"; shift; exec "$@"' _ "$BG_PID_FILE" node "$HOME/battery-guard.mjs" < /dev/null >> "$BG_LOG_FILE" 2>&1 &
  else
    nohup sh -c 'echo "$$" > "$1"; shift; exec "$@"' _ "$BG_PID_FILE" node "$HOME/battery-guard.mjs" < /dev/null >> "$BG_LOG_FILE" 2>&1 &
  fi
fi

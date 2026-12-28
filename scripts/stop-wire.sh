#!/usr/bin/env bash
# EmberCode — stop the OpenCodeWire egress engine.
set -euo pipefail

CONFIG_DIR="${EMBERCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/embercode}"
WIRE_DIR="${WIRE_CONFIG_DIR:-$CONFIG_DIR/wire}"
PID_FILE="$WIRE_DIR/wire.pid"

if [ -f "$PID_FILE" ]; then
  PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
    kill "$PID" 2>/dev/null || true
    sleep 0.5
    kill -9 "$PID" 2>/dev/null || true
  fi
  rm -f "$PID_FILE" "$WIRE_DIR/wire.port"
  echo "[embercode] wire stopped"
else
  echo "[embercode] wire not running"
fi

#!/usr/bin/env bash
# EmberCode — start the OpenCodeWire egress engine on Linux.
set -euo pipefail

EMBERCODE_HOME="${EMBERCODE_HOME:-$HOME/.local/share/embercode}"
CONFIG_DIR="${EMBERCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/embercode}"
WIRE_DIR="${WIRE_CONFIG_DIR:-$CONFIG_DIR/wire}"
WIRE_PORT="${WIRE_PORT:-8128}"

mkdir -p "$WIRE_DIR"

if [ ! -f "$WIRE_DIR/wire.ini" ] && [ -f "$EMBERCODE_HOME/wire/wire.ini.default" ]; then
  cp "$EMBERCODE_HOME/wire/wire.ini.default" "$WIRE_DIR/wire.ini"
fi
if [ ! -f "$WIRE_DIR/proxies.txt" ]; then
  if [ -f "$EMBERCODE_HOME/wire/proxies.txt.default" ]; then
    cp "$EMBERCODE_HOME/wire/proxies.txt.default" "$WIRE_DIR/proxies.txt"
  else
    : > "$WIRE_DIR/proxies.txt"
  fi
fi

export WIRE_DATA_DIR="$WIRE_DIR"
export WIRE_PORT="$WIRE_PORT"

health() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 2 "http://127.0.0.1:${WIRE_PORT}/__wire_health" >/dev/null 2>&1
  elif command -v python3 >/dev/null 2>&1; then
    python3 - "$WIRE_PORT" <<'PY'
import sys, urllib.request
try:
    urllib.request.urlopen(f"http://127.0.0.1:{sys.argv[1]}/__wire_health", timeout=2).read()
except Exception:
    sys.exit(1)
PY
  else
    (exec 3<>/dev/tcp/127.0.0.1/"$WIRE_PORT") 2>/dev/null
  fi
}

if health; then
  echo "[embercode] wire already healthy on 127.0.0.1:${WIRE_PORT}"
  exit 0
fi

RUNNER=""
if [ -x "$HOME/.bun/bin/bun" ]; then
  RUNNER="$HOME/.bun/bin/bun"
elif command -v bun >/dev/null 2>&1; then
  RUNNER="$(command -v bun)"
elif command -v node >/dev/null 2>&1; then
  RUNNER="$(command -v node)"
else
  echo "[embercode] no JavaScript runtime (bun/node) found for wire" >&2
  exit 1
fi

if [ -f "$WIRE_DIR/wire.pid" ]; then
  OLD_PID="$(cat "$WIRE_DIR/wire.pid" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "[embercode] wire process already running (pid $OLD_PID)"
    exit 0
  fi
  rm -f "$WIRE_DIR/wire.pid" "$WIRE_DIR/wire.port"
fi

nohup "$RUNNER" "$EMBERCODE_HOME/wire/wire.js" >>"$WIRE_DIR/wire.log" 2>&1 &
LAUNCH_PID=$!

for _ in $(seq 1 60); do
  sleep 0.25
  if health; then
    echo "[embercode] wire started on 127.0.0.1:${WIRE_PORT} (pid $LAUNCH_PID)"
    exit 0
  fi
  if ! kill -0 "$LAUNCH_PID" 2>/dev/null; then
    break
  fi
done

echo "[embercode] wire did not become healthy; see $WIRE_DIR/wire.log" >&2
exit 1

#!/usr/bin/env bash
# Disinstalla EmberCode CLI. Per default tiene la configurazione in ~/.embercode.
set -euo pipefail
DEST="${EMBERCODE_INSTALL_DIR:-$HOME/.local/share/embercode}"
BIN="${EMBERCODE_BIN_DIR:-$HOME/.local/bin}"
rm -f "$BIN/embercode"
rm -rf "$DEST"
if [ "${1:-}" = "--purge" ]; then
  rm -rf "${EMBERCODE_HOME:-$HOME/.embercode}"
  echo "Rimosso anche ~/.embercode (configurazione e cache)."
fi
echo "EmberCode CLI rimosso."

#!/usr/bin/env bash
# Uninstalls EmberCode CLI. By default it keeps the configuration in ~/.embercode.
set -euo pipefail
DEST="${EMBERCODE_INSTALL_DIR:-$HOME/.local/share/embercode}"
BIN="${EMBERCODE_BIN_DIR:-$HOME/.local/bin}"
rm -f "$BIN/embercode"
rm -rf "$DEST"
if [ "${1:-}" = "--purge" ]; then
  rm -rf "${EMBERCODE_HOME:-$HOME/.embercode}"
  echo "Removed ~/.embercode too (configuration and cache)."
fi
echo "EmberCode CLI removed."

#!/usr/bin/env bash
# Uninstalls EmberCode CLI. By default it keeps the configuration in ~/.embercode.
# The privileged helper in /usr/local/libexec/embercode is separate and needs sudo.
set -euo pipefail
DEST="${EMBERCODE_INSTALL_DIR:-$HOME/.local/share/embercode}"
BIN="${EMBERCODE_BIN_DIR:-$HOME/.local/bin}"
if [ "${1:-}" = "--root-helper" ]; then
  if [ "$(id -u)" -ne 0 ]; then
    echo "Error: run this with sudo: sudo $0 --root-helper" >&2
    exit 1
  fi
  HELPER="${EMBERCODE_HELPER_DIR:-/usr/local/libexec/embercode}"
  rm -rf "$HELPER"
  echo "Removed EmberCode root helper from $HELPER."
  exit 0
fi
echo "Note: the privileged root helper is not removed by this script."
echo "To remove it too, run before this uninstall:"
echo "  sudo $DEST/scripts/uninstall-root-helper.sh"
rm -f "$BIN/embercode"
rm -rf "$DEST"
if [ "${1:-}" = "--purge" ]; then
  rm -rf "${EMBERCODE_HOME:-$HOME/.embercode}"
  echo "Removed ~/.embercode too (configuration and cache)."
fi
echo "EmberCode CLI removed."

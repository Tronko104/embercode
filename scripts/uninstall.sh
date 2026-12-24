#!/usr/bin/env bash
# Uninstalls EmberCode CLI. By default it keeps the configuration in ~/.embercode.
# The privileged helper in /usr/local/libexec/embercode is separate and needs sudo.
set -euo pipefail
DEST_RAW="${EMBERCODE_INSTALL_DIR:-$HOME/.local/share/embercode}"
BIN="${EMBERCODE_BIN_DIR:-$HOME/.local/bin}"
reject_path() {
  echo "Error: refusing unsafe path '$1': $2" >&2
  exit 1
}
check_dest() {
  [ -n "$1" ] || reject_path "$1" "empty path"
  local resolved
  resolved="$(realpath -m -- "$1" 2>/dev/null || true)"
  [ -n "$resolved" ] || reject_path "$1" "cannot resolve path"
  case "$resolved" in
    /|/usr|/bin|/etc|/home|/root|/var|/opt) reject_path "$1" "system folder" ;;
  esac
  [ "$(basename "$resolved")" = "embercode" ] || reject_path "$1" "the path must end with embercode"
  printf '%s' "$resolved"
}
check_helper() {
  [ -n "$1" ] || reject_path "$1" "empty path"
  local resolved
  resolved="$(realpath -m -- "$1" 2>/dev/null || true)"
  [ -n "$resolved" ] || reject_path "$1" "cannot resolve path"
  case "$resolved" in
    /|/usr|/usr/local|/bin|/etc|/home|/root|/var|/opt|/tmp) reject_path "$1" "system folder" ;;
  esac
  [ "$(basename "$resolved")" = "embercode" ] || reject_path "$1" "the path must end with embercode"
  printf '%s' "$resolved"
}
if [ "${1:-}" = "--root-helper" ]; then
  if [ "$(id -u)" -ne 0 ]; then
    echo "Error: run this with sudo: sudo $0 --root-helper" >&2
    exit 1
  fi
  HELPER="${EMBERCODE_HELPER_DIR:-/usr/local/libexec/embercode}"
  HELPER="$(check_helper "$HELPER")"
  rm -rf -- "$HELPER"
  echo "Removed EmberCode root helper from $HELPER."
  exit 0
fi
[ -z "${HOME:-}" ] && reject_path "$DEST_RAW" "missing HOME"
DEST="$(check_dest "$DEST_RAW")"
DEST_HOME="$(realpath -m -- "$HOME" 2>/dev/null || true)"
case "$DEST" in
  "$DEST_HOME"/*) ;;
  *) reject_path "$DEST_RAW" "the path must be under \$HOME" ;;
esac
[ -n "$BIN" ] || reject_path "$BIN" "empty path"
case "$(realpath -m -- "$BIN" 2>/dev/null || true)" in
  /|/usr|/bin|/etc|/home|/root|/var|/opt) reject_path "$BIN" "system folder" ;;
esac
echo "Note: the privileged root helper is not removed by this script."
echo "To remove it too, run before this uninstall:"
echo "  sudo $DEST/scripts/uninstall-root-helper.sh"
rm -f -- "$BIN/embercode"
rm -rf -- "$DEST"
if [ "${1:-}" = "--purge" ]; then
  PURGE_HOME="${EMBERCODE_HOME:-$HOME/.embercode}"
  if [ -d "$PURGE_HOME" ]; then
    # Remove only files and folders created by EmberCode. Other files in the
    # folder (for example EmberGate data) are left untouched.
    rm -f -- "$PURGE_HOME/config.json" "$PURGE_HOME"/config.json.* \
      "$PURGE_HOME/last-egress.json" "$PURGE_HOME/fingerprint.json" "$PURGE_HOME/models-cache.json"
    rm -rf -- "$PURGE_HOME/logs" "$PURGE_HOME/tui"
    for d in "$PURGE_HOME"/wgcf-download-*; do
      [ -e "$d" ] && rm -rf -- "$d"
    done
    if rmdir -- "$PURGE_HOME" 2>/dev/null; then
      echo "Removed $PURGE_HOME too (configuration and cache)."
    else
      echo "Cleaned EmberCode files in $PURGE_HOME (other files kept)."
    fi
  fi
fi
echo "EmberCode CLI removed."

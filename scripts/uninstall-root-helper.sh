#!/usr/bin/env bash
# Removes the privileged guard helper from /usr/local/libexec/embercode.
# Must be run with sudo. Keeps the CLI and ~/.embercode untouched.
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  exec sudo "$0" "$@"
fi
DEST_RAW="${EMBERCODE_HELPER_DIR:-/usr/local/libexec/embercode}"
[ -n "$DEST_RAW" ] || { echo "Error: empty EMBERCODE_HELPER_DIR" >&2; exit 1; }
DEST="$(realpath -m -- "$DEST_RAW" 2>/dev/null || true)"
[ -n "$DEST" ] || { echo "Error: cannot resolve EMBERCODE_HELPER_DIR '$DEST_RAW'" >&2; exit 1; }
case "$DEST" in
  /|/usr|/usr/local|/bin|/etc|/home|/root|/var|/opt|/tmp)
    echo "Error: refusing unsafe EMBERCODE_HELPER_DIR '$DEST_RAW'" >&2; exit 1 ;;
esac
[ "$(basename "$DEST")" = "embercode" ] || { echo "Error: refusing EMBERCODE_HELPER_DIR '$DEST_RAW': the path must end with embercode" >&2; exit 1; }
if [ -d "$DEST" ]; then
  rm -rf -- "$DEST"
  echo "Removed EmberCode root helper from $DEST."
else
  echo "No EmberCode root helper found in $DEST."
fi

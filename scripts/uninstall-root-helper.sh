#!/usr/bin/env bash
# Removes the privileged guard helper from /usr/local/libexec/embercode.
# Must be run with sudo. Keeps the CLI and ~/.embercode untouched.
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  exec sudo "$0" "$@"
fi
DEST="${EMBERCODE_HELPER_DIR:-/usr/local/libexec/embercode}"
if [ -d "$DEST" ]; then
  rm -rf "$DEST"
  echo "Removed EmberCode root helper from $DEST."
else
  echo "No EmberCode root helper found in $DEST."
fi

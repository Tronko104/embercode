#!/usr/bin/env bash
# Installs the privileged guard helper into /usr/local/libexec/embercode.
# Must be run with sudo. The files are copied root-owned and read-only, so the
# user (and the agent it runs) can no longer change code that sudo executes.
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  echo "Error: run this script with sudo: sudo $0" >&2
  exit 1
fi
DIR="$(cd "$(dirname "$0")/.." && pwd)"
DEST="${EMBERCODE_HELPER_DIR:-/usr/local/libexec/embercode}"
FILES="root-helper.mjs root-net.mjs root-control.mjs oauth-forward.mjs oauth-relay.mjs guard-sec.mjs warp.mjs vpngate.mjs riseup.mjs burned-cache.mjs last-egress.mjs egress-check.mjs wgcf.mjs"

mkdir -p "$DEST"
chown root:root "$DEST"
chmod 0755 "$DEST"
for f in $FILES; do
  src="$DIR/lib/$f"
  if [ ! -f "$src" ]; then
    echo "Error: missing $src" >&2
    exit 1
  fi
  tmp="$DEST/.$f.tmp.$$"
  install -o root -g root -m 0644 "$src" "$tmp"
  mv -f "$tmp" "$DEST/$f"
done
# Remove stale helper modules from older versions so the folder matches FILES.
for f in "$DEST"/*.mjs; do
  [ -e "$f" ] || continue
  base="$(basename "$f")"
  case " $FILES " in
    *" $base "*) ;;
    *) rm -f "$f" ;;
  esac
done
chmod 0755 "$DEST"
chmod 0644 "$DEST"/*.mjs
chown -R root:root "$DEST"
echo "Installed EmberCode root helper in $DEST (root-owned, read-only)."

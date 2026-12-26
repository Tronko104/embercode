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
DEST_RAW="${EMBERCODE_HELPER_DIR:-/usr/local/libexec/embercode}"
FILES="root-helper.mjs root-net.mjs root-control.mjs guard-update.mjs oauth-forward.mjs oauth-relay.mjs guard-sec.mjs guard-log.mjs warp.mjs vpngate.mjs riseup.mjs burned-cache.mjs last-egress.mjs quota-search.mjs load-budget.mjs exit-pool.mjs egress-check.mjs wgcf.mjs"
[ -n "$DEST_RAW" ] || { echo "Error: empty EMBERCODE_HELPER_DIR" >&2; exit 1; }
DEST="$(realpath -m -- "$DEST_RAW" 2>/dev/null || true)"
[ -n "$DEST" ] || { echo "Error: cannot resolve EMBERCODE_HELPER_DIR '$DEST_RAW'" >&2; exit 1; }
case "$DEST" in
  /|/usr|/usr/local|/bin|/etc|/home|/root|/var|/opt|/tmp)
    echo "Error: refusing unsafe EMBERCODE_HELPER_DIR '$DEST_RAW'" >&2; exit 1 ;;
esac
[ "$(basename "$DEST")" = "embercode" ] || { echo "Error: refusing EMBERCODE_HELPER_DIR '$DEST_RAW': the path must end with embercode" >&2; exit 1; }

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
VERSION="$(tr -d '[:space:]' < "$DIR/VERSION")"
if [ -n "$VERSION" ]; then
  tmp="$DEST/.version.tmp.$$"
  printf '%s\n' "$VERSION" > "$tmp"
  chown root:root "$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$DEST/.version"
fi
chmod 0755 "$DEST"
chmod 0644 "$DEST"/*.mjs
if [ -f "$DEST/.version" ]; then chmod 0644 "$DEST/.version"; fi
chown -R root:root "$DEST"
echo "Installed EmberCode root helper in $DEST (root-owned, read-only)."

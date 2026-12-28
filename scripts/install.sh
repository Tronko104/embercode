#!/usr/bin/env bash
# EmberCode — Arch Linux user-level installer.
# Installs the EmberCode runtime (CLI plugin, desktop plugin, wire engine,
# launcher and default configs) under the current user's home directory.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PREFIX="${EMBERCODE_HOME:-$HOME/.local/share/embercode}"
CONFIG="${EMBERCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/embercode}"
OPENCODE_CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
BIN_DIR="${EMBERCODE_BIN_DIR:-$HOME/.local/bin}"

say() { printf '[embercode] %s\n' "$*"; }

# 1. Copy the runtime tree (skip when installing from the tree itself).
if [ "$ROOT" != "$PREFIX" ]; then
  mkdir -p "$PREFIX"
  for item in bin plugin wire desktop-plugins scripts config README.md LICENSE; do
    [ -e "$ROOT/$item" ] || continue
    rm -rf "${PREFIX:?}/$item"
    cp -a "$ROOT/$item" "$PREFIX/$item"
  done
fi
chmod +x "$PREFIX/scripts/"*.sh "$PREFIX/bin/embercode" 2>/dev/null || true

# 2. Seed user config files only when absent, never clobber existing state.
mkdir -p "$CONFIG/wire"
if [ ! -f "$CONFIG/wire/wire.ini" ]; then
  cp "$PREFIX/wire/wire.ini.default" "$CONFIG/wire/wire.ini"
  say "created $CONFIG/wire/wire.ini"
fi
if [ ! -f "$CONFIG/wire/proxies.txt" ]; then
  cp "$PREFIX/wire/proxies.txt.default" "$CONFIG/wire/proxies.txt"
  say "created $CONFIG/wire/proxies.txt"
fi
if [ ! -f "$CONFIG/olliecode-abliterated.json" ]; then
  cp "$PREFIX/config/olliecode-abliterated.json" "$CONFIG/olliecode-abliterated.json"
  say "created $CONFIG/olliecode-abliterated.json (Auto JB on, built-in default prompt)"
fi
if [ ! -f "$CONFIG/olliecode-egress.json" ]; then
  cp "$PREFIX/config/olliecode-egress.json" "$CONFIG/olliecode-egress.json"
  say "created $CONFIG/olliecode-egress.json"
fi

# 3. Expose the CLI plugin through OpenCode's auto-discovered plugins folder.
#    Existing opencode.jsonc files that already list this plugin are left alone.
mkdir -p "$OPENCODE_CONFIG/plugins"
PLUGIN_LINK="$OPENCODE_CONFIG/plugins/embercode"
if ! grep -qs "embercode/plugin" "$OPENCODE_CONFIG/opencode.jsonc" 2>/dev/null; then
  ln -sfn "$PREFIX/plugin" "$PLUGIN_LINK"
  say "linked CLI plugin -> $PLUGIN_LINK"
fi

# 4. Launcher on PATH.
mkdir -p "$BIN_DIR"
ln -sfn "$PREFIX/bin/embercode" "$BIN_DIR/embercode"
say "launcher installed at $BIN_DIR/embercode"

cat <<EOF

EmberCode installed.

  1. Sign in to your providers or copy auth state:
       $CONFIG/freepi-auth.json       (FreePi)
       $CONFIG/freecode-auth.json     (FreeCode, optional)
       $CONFIG/freebuff-auth.json     (Freebuff, optional)
     EmberCode also reads the same files from ~/.local/share/opencode/.

  2. Start the desktop app (wire starts automatically):
       embercode

  3. CLI plugin check:
       opencode-cli --standalone models | grep -E 'freepi/|freecode/|freebuff/'

  Wire engine data/logs: $CONFIG/wire/
EOF

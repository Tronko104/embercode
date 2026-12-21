#!/usr/bin/env bash
# EmberCode CLI installer for Arch Linux (no sudo).
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
DEST="${EMBERCODE_INSTALL_DIR:-$HOME/.local/share/embercode}"
BIN="${EMBERCODE_BIN_DIR:-$HOME/.local/bin}"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js is not installed. On Arch: sudo pacman -S nodejs npm" >&2
  exit 1
fi
MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$MAJOR" -lt 20 ]; then
  echo "Error: Node.js 20 or newer is required (found $(node -v))." >&2
  exit 1
fi

mkdir -p "$DEST" "$BIN"
echo "-> installing EmberCode into $DEST ..."
rm -rf "$DEST/lib" "$DEST/scripts" "$DEST/bin" "$DEST/docs"
mkdir -p "$DEST/bin"
cp -r "$DIR/lib" "$DIR/scripts" "$DIR/docs" "$DIR/VERSION" "$DIR/package.json" "$DIR/README.md" "$DIR/LICENSE" "$DEST/"
cp "$DIR/bin/embercode" "$DEST/bin/embercode"
chmod +x "$DEST/bin/embercode" "$DEST/scripts/install.sh" "$DEST/scripts/uninstall.sh" "$DEST/scripts/install-root-helper.sh" "$DEST/scripts/uninstall-root-helper.sh"
ln -sf "$DEST/bin/embercode" "$BIN/embercode"
echo "Installed: $BIN/embercode"
echo "Version: $(cat "$DEST/VERSION")"
echo ""
echo "One-time privileged step: install the root-owned guard helper:"
echo "  sudo $DEST/scripts/install-root-helper.sh"

echo ""
echo "System dependencies for the network guard (one time):"
echo "  sudo pacman -S nodejs iproute2 wireguard-tools sudo util-linux curl"
echo "  (curl is only used to download wgcf on first run; the binary is checked against a pinned SHA-256)"
echo ""
case ":$PATH:" in
  *":$BIN:"*) ;;
  *) echo "Warning: $BIN is not in PATH. Add:  export PATH=\"$BIN:\$PATH\"  to your ~/.bashrc" ;;
esac
echo "Check everything with: embercode doctor"
echo "Then start with:      embercode   (asks for the sudo password for the tunnel)"

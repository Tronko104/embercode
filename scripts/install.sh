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

BUN_VERSION="bun-v1.5.0"
BUN_URL_X64="https://github.com/oven-sh/bun/releases/download/bun-v1.5.0/bun-linux-x64.zip"
BUN_SHA256_X64="a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e"

install_bun() {
  if [ -x "$DEST/vendor/bun" ]; then
    echo "-> bun già installato in $DEST/vendor/bun"
    return 0
  fi
  local arch
  arch="$(uname -m)"
  if [ "$arch" != "x86_64" ]; then
    echo "!! bun: architettura $arch non supportata dall'installer automatico; installa bun manualmente e imposta EMBERCODE_BUN." >&2
    return 1
  fi
  echo "-> scarico bun ($BUN_VERSION) per il trasporto verso opencode.ai..."
  local tmp
  tmp="$(mktemp -d /tmp/embercode-bun.XXXXXX)"
  if ! curl -fsSL "$BUN_URL_X64" -o "$tmp/bun.zip"; then
    rm -rf "$tmp"
    echo "!! download di bun fallito: controlla la connessione e riprova." >&2
    return 1
  fi
  echo "$BUN_SHA256_X64  $tmp/bun.zip" | sha256sum -c - >/dev/null
  if command -v unzip >/dev/null 2>&1; then
    unzip -q "$tmp/bun.zip" -d "$tmp"
  elif command -v bsdtar >/dev/null 2>&1; then
    bsdtar -xf "$tmp/bun.zip" -C "$tmp"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -m zipfile -e "$tmp/bun.zip" "$tmp"
  else
    rm -rf "$tmp"
    echo "!! serve unzip (o bsdtar o python3) per estrarre bun." >&2
    return 1
  fi
  mkdir -p "$DEST/vendor"
  cp "$tmp/bun-linux-x64/bun" "$DEST/vendor/bun"
  chmod +x "$DEST/vendor/bun"
  rm -rf "$tmp"
  "$DEST/vendor/bun" --version >/dev/null
  echo "-> bun installato in $DEST/vendor/bun"
}

mkdir -p "$DEST" "$BIN"
echo "-> installing EmberCode into $DEST ..."
rm -rf "$DEST/lib" "$DEST/scripts" "$DEST/bin" "$DEST/docs" "$DEST/fork"
mkdir -p "$DEST/bin"
cp -r "$DIR/lib" "$DIR/scripts" "$DIR/docs" "$DIR/VERSION" "$DIR/package.json" "$DIR/README.md" "$DIR/LICENSE" "$DEST/"
if [ -d "$DIR/fork" ]; then cp -r "$DIR/fork" "$DEST/"; fi
cp "$DIR/bin/embercode" "$DEST/bin/embercode"
chmod +x "$DEST/bin/embercode" "$DEST/scripts/install.sh" "$DEST/scripts/uninstall.sh" "$DEST/scripts/install-root-helper.sh" "$DEST/scripts/uninstall-root-helper.sh" "$DEST/scripts/build-fork.sh"
ln -sf "$DEST/bin/embercode" "$BIN/embercode"

# TUI: official OpenCode v2.6.4 fork built from our patch.
mkdir -p "$DEST/fork/bin"
FORK_BIN="$DEST/fork/bin/embercode"
if [ -n "${EMBERCODE_FORK_BIN:-}" ] && [ -x "$EMBERCODE_FORK_BIN" ]; then
  echo "-> installo la TUI EmberCode da $EMBERCODE_FORK_BIN ..."
  cp "$EMBERCODE_FORK_BIN" "$FORK_BIN"
elif [ -x "$DIR/fork/bin/embercode" ] && [ "${EMBERCODE_REBUILD_TUI:-0}" != "1" ]; then
  echo "-> installo la TUI EmberCode..."
  cp "$DIR/fork/bin/embercode" "$FORK_BIN"
else
  echo "-> compilo la TUI EmberCode dal sorgente ufficiale OpenCode v2.6.4 (la prima volta scarica circa 2,6 GB e richiede qualche minuto)..."
  bash "$DIR/scripts/build-fork.sh" "$FORK_BIN"
fi
chmod +x "$FORK_BIN" "$DEST/scripts/build-fork.sh"
install_bun
echo "Installed: $BIN/embercode"
echo "Version: $(cat "$DEST/VERSION")"
echo ""
echo "One-time privileged step: install the root-owned guard helper:"
echo "  sudo $DEST/scripts/install-root-helper.sh"

echo ""
echo "System dependencies for the network guard (one time):"
echo "  sudo pacman -S nodejs iproute2 wireguard-tools sudo util-linux curl openvpn"
echo "  (curl is only used to download wgcf on first run; the binary is checked against a pinned SHA-256)"
echo ""
case ":$PATH:" in
  *":$BIN:"*) ;;
  *) echo "Warning: $BIN is not in PATH. Add:  export PATH=\"$BIN:\$PATH\"  to your ~/.bashrc" ;;
esac
echo "Check everything with: embercode doctor"
echo "Then start with:      embercode   (asks for the sudo password for the tunnel)"

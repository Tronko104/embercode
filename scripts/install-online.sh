#!/usr/bin/env bash
# One-command install for Arch Linux:
#   curl -fsSL https://raw.githubusercontent.com/Tronko104/embercode/main/scripts/install-online.sh | bash
# Installs system packages, downloads EmberCode, installs the CLI and the root helper.
set -euo pipefail
REPO="${EMBERCODE_REPO:-Tronko104/embercode}"
REF="${EMBERCODE_REF:-main}"
TMP="$(mktemp -d /tmp/embercode-boot.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT

if command -v pacman >/dev/null 2>&1; then
  echo "-> installo le dipendenze di sistema (chiede la password di sudo)..."
  sudo pacman -S --needed --noconfirm nodejs iproute2 wireguard-tools sudo util-linux curl
else
  echo "!! pacman non trovato: salto le dipendenze di sistema."
  echo "   Servono comunque: node (>=20), ip, wg, sudo, setpriv, curl."
fi

echo "-> scarico EmberCode..."
mkdir -p "$TMP/src"
curl -fsSL "https://github.com/$REPO/archive/refs/heads/$REF.tar.gz" | tar -xz -C "$TMP/src" --strip-components=1

echo "-> installo EmberCode..."
bash "$TMP/src/scripts/install.sh"
DEST="${EMBERCODE_INSTALL_DIR:-$HOME/.local/share/embercode}"

echo "-> installo l'helper di root (ancora sudo)..."
sudo "$DEST/scripts/install-root-helper.sh"

if ! echo ":$PATH:" | grep -q ":$HOME/.local/bin:"; then
  echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$HOME/.bashrc"
  echo "-> aggiunto ~/.local/bin al PATH in ~/.bashrc (riapri il terminale)"
fi

echo
echo "Fatto. Versione: $(cat "$DEST/VERSION")"
echo "Controlla con: embercode doctor"
echo "Avvia con:     embercode   (chiede la password di sudo per il tunnel)"

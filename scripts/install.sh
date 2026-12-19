#!/usr/bin/env bash
# EmberCode CLI installer per Arch Linux (senza sudo).
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
DEST="${EMBERCODE_INSTALL_DIR:-$HOME/.local/share/embercode}"
BIN="${EMBERCODE_BIN_DIR:-$HOME/.local/bin}"

if ! command -v node >/dev/null 2>&1; then
  echo "Errore: Node.js non e installato. Su Arch: sudo pacman -S nodejs npm" >&2
  exit 1
fi
MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$MAJOR" -lt 20 ]; then
  echo "Errore: serve Node.js 20 o piu recente (trovato $(node -v))." >&2
  exit 1
fi

mkdir -p "$DEST" "$BIN"
echo "-> installo EmberCode in $DEST ..."
rm -rf "$DEST/lib" "$DEST/scripts" "$DEST/bin" "$DEST/docs"
mkdir -p "$DEST/bin"
cp -r "$DIR/lib" "$DIR/scripts" "$DIR/docs" "$DIR/VERSION" "$DIR/package.json" "$DIR/README.md" "$DIR/LICENSE" "$DEST/"
cp "$DIR/bin/embercode" "$DEST/bin/embercode"
chmod +x "$DEST/bin/embercode" "$DEST/scripts/install.sh" "$DEST/scripts/uninstall.sh"
ln -sf "$DEST/bin/embercode" "$BIN/embercode"
echo "Installato: $BIN/embercode"
echo "Versione: $(cat "$DEST/VERSION")"

echo ""
echo "Dipendenze di sistema per la guardia di rete (una volta sola):"
echo "  sudo pacman -S nodejs iproute2 wireguard-tools sudo util-linux curl"
echo "  (curl serve solo per scaricare wgcf al primo avvio)"
echo ""
case ":$PATH:" in
  *":$BIN:"*) ;;
  *) echo "Attenzione: $BIN non e nel PATH. Aggiungi:  export PATH=\"$BIN:\$PATH\"  nel tuo ~/.bashrc" ;;
esac
echo "Controlla tutto con:  embercode doctor"
echo "Poi avvia con:        embercode   (chiede la password di sudo per il tunnel)"

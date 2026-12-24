#!/usr/bin/env bash
# One-command install for Linux:
#   curl -fsSL https://raw.githubusercontent.com/Tronko104/embercode/main/scripts/install-online.sh | bash
# Detects the distribution, installs the system packages, downloads EmberCode,
# installs the CLI and the root helper.
set -euo pipefail
REPO="${EMBERCODE_REPO:-Tronko104/embercode}"
REF="${EMBERCODE_REF:-main}"
TMP="$(mktemp -d /tmp/embercode-boot.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  else
    echo "!! sudo non trovato: salto l'installazione dei pacchetti di sistema." >&2
  fi
fi

if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  echo "-> distribuzione: ${PRETTY_NAME:-${ID:-sconosciuta}}"
fi

install_pkgs() {
  if [ -z "$SUDO" ] && [ "$(id -u)" -ne 0 ]; then
    echo "!! niente sudo: salto i pacchetti di sistema."
    return 0
  fi
  if command -v pacman >/dev/null 2>&1; then
    echo "-> uso pacman..."
    $SUDO pacman -S --needed --noconfirm nodejs iproute2 wireguard-tools openvpn nftables sudo util-linux curl unzip wl-clipboard xclip
  elif command -v apt-get >/dev/null 2>&1; then
    echo "-> uso apt..."
    $SUDO apt-get update -y
    $SUDO apt-get install -y nodejs npm iproute2 wireguard-tools openvpn nftables sudo util-linux curl unzip ca-certificates wl-clipboard xclip
  elif command -v dnf >/dev/null 2>&1; then
    echo "-> uso dnf..."
    $SUDO dnf install -y nodejs iproute wireguard-tools openvpn nftables sudo util-linux curl unzip ca-certificates wl-clipboard xclip
  elif command -v yum >/dev/null 2>&1; then
    echo "-> uso yum..."
    $SUDO yum install -y nodejs iproute wireguard-tools openvpn nftables sudo util-linux curl unzip ca-certificates wl-clipboard xclip
  elif command -v zypper >/dev/null 2>&1; then
    echo "-> uso zypper..."
    $SUDO zypper --non-interactive install nodejs iproute2 wireguard-tools openvpn nftables sudo util-linux curl unzip ca-certificates wl-clipboard xclip
  elif command -v apk >/dev/null 2>&1; then
    echo "-> uso apk..."
    $SUDO apk add nodejs npm iproute2 wireguard-tools openvpn nftables sudo util-linux curl unzip ca-certificates
  else
    echo "!! gestore di pacchetti non riconosciuto: salto i pacchetti di sistema." >&2
    echo "   Servono comunque: node (>=20), ip, wg, sudo, setpriv, curl." >&2
    return 0
  fi
}

echo "-> installo le dipendenze di sistema (può chiedere la password di sudo)..."
install_pkgs

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js non installato. Installalo (>=20) e riprova." >&2
  exit 1
fi
MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$MAJOR" -lt 20 ]; then
  echo "Error: serve Node.js 20 o superiore (trovato $(node -v))." >&2
  exit 1
fi

echo "-> scarico EmberCode..."
mkdir -p "$TMP/src"
curl -fsSL "https://github.com/$REPO/archive/refs/heads/$REF.tar.gz" | tar -xz -C "$TMP/src" --strip-components=1

echo "-> installo EmberCode..."
bash "$TMP/src/scripts/install.sh"
DEST="${EMBERCODE_INSTALL_DIR:-$HOME/.local/share/embercode}"

echo "-> installo l'helper di root (può chiedere ancora la password di sudo)..."
$SUDO "$DEST/scripts/install-root-helper.sh"

BIN="${EMBERCODE_BIN_DIR:-$HOME/.local/bin}"
if ! echo ":$PATH:" | grep -q ":$BIN:"; then
  SHELLRC="$HOME/.bashrc"
  case "${SHELL:-}" in
    *zsh) SHELLRC="$HOME/.zshrc" ;;
  esac
  echo "export PATH=\"$BIN:\$PATH\"" >> "$SHELLRC"
  echo "-> aggiunto $BIN al PATH in $SHELLRC (riapri il terminale)"
fi

echo
echo "Fatto. Versione: $(cat "$DEST/VERSION")"
echo "Controlla con: embercode doctor"
echo "Avvia con:     embercode   (chiede la password di sudo per il tunnel)"

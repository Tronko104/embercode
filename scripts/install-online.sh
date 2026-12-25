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
    echo "!! sudo not found: skipping system package installation." >&2
  fi
fi

if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  echo "-> distribution: ${PRETTY_NAME:-${ID:-unknown}}"
fi

install_pkgs() {
  if [ -z "$SUDO" ] && [ "$(id -u)" -ne 0 ]; then
    echo "!! no sudo: skipping system packages."
    return 0
  fi
  if command -v pacman >/dev/null 2>&1; then
    echo "-> using pacman..."
    $SUDO pacman -S --needed --noconfirm nodejs iproute2 wireguard-tools openvpn nftables sudo util-linux curl unzip wl-clipboard xclip
  elif command -v apt-get >/dev/null 2>&1; then
    echo "-> using apt..."
    $SUDO apt-get update -y
    $SUDO apt-get install -y nodejs npm iproute2 wireguard-tools openvpn nftables sudo util-linux curl unzip ca-certificates wl-clipboard xclip
  elif command -v dnf >/dev/null 2>&1; then
    echo "-> using dnf..."
    $SUDO dnf install -y nodejs iproute wireguard-tools openvpn nftables sudo util-linux curl unzip ca-certificates wl-clipboard xclip
  elif command -v yum >/dev/null 2>&1; then
    echo "-> using yum..."
    $SUDO yum install -y nodejs iproute wireguard-tools openvpn nftables sudo util-linux curl unzip ca-certificates wl-clipboard xclip
  elif command -v zypper >/dev/null 2>&1; then
    echo "-> using zypper..."
    $SUDO zypper --non-interactive install nodejs iproute2 wireguard-tools openvpn nftables sudo util-linux curl unzip ca-certificates wl-clipboard xclip
  elif command -v apk >/dev/null 2>&1; then
    echo "-> using apk..."
    $SUDO apk add nodejs npm iproute2 wireguard-tools openvpn nftables sudo util-linux curl unzip ca-certificates
  else
    echo "!! package manager not recognized: skipping system packages." >&2
    echo "   Required anyway: node (>=20), ip, wg, sudo, setpriv, curl." >&2
    return 0
  fi
}

echo "-> installing system dependencies (sudo may ask for the password)..."
install_pkgs

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js is not installed. Install Node.js 20 or newer and try again." >&2
  exit 1
fi
MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$MAJOR" -lt 20 ]; then
  echo "Error: Node.js 20 or newer is required (found $(node -v))." >&2
  exit 1
fi

curl_reason() {
  local log="$1" reason=""
  reason="$(sed -n 's/^curl: ([0-9]*) //p' "$log" 2>/dev/null | tail -1)"
  case "$reason" in
    *"Could not resolve host"*|*"resolve host"*) echo "DNS lookup failed (cannot resolve GitHub)" ;;
    *"Could not connect"*|*"Failed to connect"*|*"Failed to initialize"*) echo "cannot connect to GitHub" ;;
    *"timed out"*|*"Operation too slow"*) echo "the connection timed out" ;;
    *"HTTP"*) echo "$reason" ;;
    "") echo "unknown network error" ;;
    *) echo "$reason" ;;
  esac
}

echo "-> downloading EmberCode..."
mkdir -p "$TMP/src"
archive="$TMP/main.tar.gz"
downloaded=0
for url in \
  "https://github.com/$REPO/archive/refs/heads/$REF.tar.gz" \
  "https://codeload.github.com/$REPO/tar.gz/refs/heads/$REF"; do
  for attempt in 1 2 3; do
    if curl -fsSL --connect-timeout 15 --max-time 300 --retry 2 --retry-delay 2 --retry-all-errors -o "$archive" "$url" 2>"$TMP/curl.err"; then
      downloaded=1
      break 2
    fi
    sleep 1
  done
done
if [ "$downloaded" != 1 ]; then
  rm -f "$archive"
  echo "Error: could not download EmberCode from GitHub: $(curl_reason "$TMP/curl.err"). Check your internet connection and try again." >&2
  exit 1
fi
if [ ! -s "$archive" ] || [ "$(od -An -tx1 -N2 "$archive" | tr -d ' ')" != "1f8b" ]; then
  rm -f "$archive"
  echo "Error: GitHub returned an invalid EmberCode archive. Nothing was installed. Try again." >&2
  exit 1
fi
if ! tar -xzf "$archive" -C "$TMP/src" --strip-components=1; then
  echo "Error: the downloaded EmberCode archive could not be extracted. Nothing was installed." >&2
  exit 1
fi

echo "-> installing EmberCode..."
bash "$TMP/src/scripts/install.sh"
DEST="${EMBERCODE_INSTALL_DIR:-$HOME/.local/share/embercode}"

echo "-> installing the root helper (sudo may ask for the password again)..."
$SUDO "$DEST/scripts/install-root-helper.sh"

BIN="${EMBERCODE_BIN_DIR:-$HOME/.local/bin}"
if ! echo ":$PATH:" | grep -q ":$BIN:"; then
  SHELLRC="$HOME/.bashrc"
  case "${SHELL:-}" in
    *zsh) SHELLRC="$HOME/.zshrc" ;;
  esac
  echo "export PATH=\"$BIN:\$PATH\"" >> "$SHELLRC"
  echo "-> added $BIN to PATH in $SHELLRC (reopen the terminal)"
fi

echo
echo "Done. Version: $(cat "$DEST/VERSION")"
echo "Check with:  embercode doctor"
echo "Start with:  embercode   (asks for the sudo password for the tunnel)"

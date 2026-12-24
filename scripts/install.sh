#!/usr/bin/env bash
# EmberCode CLI installer for Arch Linux (no sudo).
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
DEST_RAW="${EMBERCODE_INSTALL_DIR-$HOME/.local/share/embercode}"
BIN="${EMBERCODE_BIN_DIR:-$HOME/.local/bin}"

# Validate the install folder before anything is deleted. DEST must be an
# "embercode" folder under $HOME, and must not contain the repo or $HOME.
reject_dest() {
  echo "Error: refusing EMBERCODE_INSTALL_DIR '$DEST_RAW': $1" >&2
  exit 1
}
if [ -z "$DEST_RAW" ] || [ -z "${HOME:-}" ]; then
  reject_dest "empty path or missing HOME"
fi
DEST="$(realpath -m -- "$DEST_RAW" 2>/dev/null || true)"
HOME_REAL="$(realpath -m -- "$HOME" 2>/dev/null || true)"
DIR_REAL="$(realpath -m -- "$DIR" 2>/dev/null || true)"
[ -n "$DEST" ] || reject_dest "cannot resolve path"
case "$DEST" in
  /|/usr|/bin|/etc|/home|/root|/var|/opt) reject_dest "system folder" ;;
esac
[ "$(basename "$DEST")" = "embercode" ] || reject_dest "the path must end with embercode"
case "$DEST" in
  "$HOME_REAL"/*) ;;
  *) reject_dest "the path must be under \$HOME" ;;
esac
ancestor_or_equal() {
  [ "$1" = "$2" ] && return 0
  case "$2" in "$1"/*) return 0 ;; esac
  return 1
}
if ancestor_or_equal "$DEST" "$DIR_REAL"; then reject_dest "the path contains the EmberCode repo folder"; fi
if ancestor_or_equal "$DEST" "$HOME_REAL"; then reject_dest "the path contains \$HOME"; fi

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js is not installed. On Arch: sudo pacman -S nodejs npm" >&2
  exit 1
fi
MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$MAJOR" -lt 20 ]; then
  echo "Error: Node.js 20 or newer is required (found $(node -v))." >&2
  exit 1
fi

BUN_VERSION="1.4.4"
BUN_SHA256_ZIP_X64="bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c"
BUN_SHA256_BIN_X64="10702245766b225e70bbf6235fd6b47214fd94b4760d00ffaed8ab0df57ac235"
BUN_SHA256_ZIP_ARM64="baa6bb36f51d6e58561e02bbea825038a9df454f673d6d776e8bbf86f8c7850e"
BUN_SHA256_BIN_ARM64="354c2b049c716aca07b2e5cddb887928ac58950675d1258bb6312083917793b6"

bun_arch() {
  case "$(uname -m)" in
    x86_64) echo "x64" ;;
    aarch64|arm64) echo "arm64" ;;
    *) return 1 ;;
  esac
}

bun_bin_sha() {
  case "$1" in
    x64) echo "$BUN_SHA256_BIN_X64" ;;
    arm64) echo "$BUN_SHA256_BIN_ARM64" ;;
  esac
}

bun_zip_sha() {
  case "$1" in
    x64) echo "$BUN_SHA256_ZIP_X64" ;;
    arm64) echo "$BUN_SHA256_ZIP_ARM64" ;;
  esac
}

bun_extract_dir() {
  case "$1" in
    x64) echo "bun-linux-x64" ;;
    arm64) echo "bun-linux-aarch64" ;;
  esac
}

# The installed copy must be exactly Bun 1.4.4 with the pinned SHA-256.
bun_ok() {
  local file="$1" arch="$2"
  [ -x "$file" ] || return 1
  [ "$("$file" --version 2>/dev/null)" = "$BUN_VERSION" ] || return 1
  [ "$(sha256sum "$file" 2>/dev/null | awk '{print $1}')" = "$(bun_bin_sha "$arch")" ] || return 1
  return 0
}

install_bun() {
  local arch
  arch="$(bun_arch || true)"
  if [ -z "$arch" ]; then
    echo "!! bun: architettura $(uname -m) non supportata dall'installer automatico; installa bun manualmente e imposta EMBERCODE_BUN." >&2
    return 1
  fi
  if bun_ok "$DEST/vendor/bun" "$arch"; then
    echo "-> bun già installato e verificato in $DEST/vendor/bun"
    return 0
  fi
  rm -f "$DEST/vendor/bun"
  echo "-> scarico bun ($BUN_VERSION, $arch) per il trasporto verso opencode.ai..."
  local tmp url
  tmp="$(mktemp -d /tmp/embercode-bun.XXXXXX)"
  url="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-$(bun_extract_dir "$arch" | sed 's/^bun-linux-//').zip"
  if ! curl -fsSL "$url" -o "$tmp/bun.zip"; then
    rm -rf "$tmp"
    echo "!! download di bun fallito: controlla la connessione e riprova." >&2
    return 1
  fi
  if ! printf '%s  %s\n' "$(bun_zip_sha "$arch")" "$tmp/bun.zip" | sha256sum -c - >/dev/null 2>&1; then
    rm -rf "$tmp"
    echo "!! SHA-256 di bun non valido: download rifiutato." >&2
    return 1
  fi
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
  if ! bun_ok "$tmp/$(bun_extract_dir "$arch")/bun" "$arch"; then
    rm -rf "$tmp"
    echo "!! bun scaricato non valido (versione o SHA-256 non corrispondono): download rifiutato." >&2
    return 1
  fi
  mkdir -p "$DEST/vendor"
  cp "$tmp/$(bun_extract_dir "$arch")/bun" "$DEST/vendor/bun.new"
  chmod +x "$DEST/vendor/bun.new"
  mv -f "$DEST/vendor/bun.new" "$DEST/vendor/bun"
  rm -rf "$tmp"
  echo "-> bun installato in $DEST/vendor/bun"
}

# Bundled addons: pinned upstream sources, refreshed on install/update without
# touching the user's EmberCode configuration or existing skills.
OMO_VERSION="3.0.10"
OMO_URL="${EMBERCODE_OMO_URL:-https://registry.npmjs.org/oh-my-opencode-slim/-/oh-my-opencode-slim-${OMO_VERSION}.tgz}"
OMO_SHA256="${EMBERCODE_OMO_SHA256:-940fb996051adb5e406c52e6dd670eb95d0cc053cdb949380d3943bb131cd9c8}"
SUPERPOWERS_COMMIT="522986dabe61efd8bee711a6ffe30df679cf6195"
SUPERPOWERS_URL="${EMBERCODE_SUPERPOWERS_URL:-https://github.com/obra/superpowers/archive/${SUPERPOWERS_COMMIT}.tar.gz}"
SUPERPOWERS_SHA256="${EMBERCODE_SUPERPOWERS_SHA256:-b45c9fc95dcee3f1bbad6b102cacc344e75e019aad38ed1452913193a9ce2cd7}"

install_addons() {
  if [ "${EMBERCODE_SKIP_ADDONS:-0}" = "1" ]; then
    echo "-> addon vendor: salto richiesto da EMBERCODE_SKIP_ADDONS=1"
    return 0
  fi
  local tmp ok=0
  tmp="$(mktemp -d /tmp/embercode-addons.XXXXXX)"
  mkdir -p "$DEST/vendor"

  # oh-my-opencode-slim package tree (plugin itself is registered in OpenCode config by the CLI).
  if curl -fsSL --retry 2 --connect-timeout 15 "$OMO_URL" -o "$tmp/omo.tgz" \
    && printf '%s  %s\n' "$OMO_SHA256" "$tmp/omo.tgz" | sha256sum -c - >/dev/null 2>&1 \
    && tar -xzf "$tmp/omo.tgz" -C "$tmp" 2>/dev/null; then
    rm -rf "$DEST/vendor/oh-my-opencode-slim.new"
    mv "$tmp/package" "$DEST/vendor/oh-my-opencode-slim.new"
    rm -rf "$DEST/vendor/oh-my-opencode-slim"
    mv "$DEST/vendor/oh-my-opencode-slim.new" "$DEST/vendor/oh-my-opencode-slim"
    echo "-> oh-my-opencode-slim ${OMO_VERSION} preinstallato in $DEST/vendor/oh-my-opencode-slim"
  else
    echo "!! vendor oh-my-opencode-slim non scaricato/verificato: il plugin resta registrato e OpenCode lo installa da npm al primo avvio." >&2
  fi

  # Superpowers skills from the pinned upstream commit.
  if curl -fsSL --retry 2 --connect-timeout 15 "$SUPERPOWERS_URL" -o "$tmp/sp.tar.gz" \
    && printf '%s  %s\n' "$SUPERPOWERS_SHA256" "$tmp/sp.tar.gz" | sha256sum -c - >/dev/null 2>&1 \
    && tar -xzf "$tmp/sp.tar.gz" -C "$tmp" "superpowers-${SUPERPOWERS_COMMIT}/skills" "superpowers-${SUPERPOWERS_COMMIT}/LICENSE" 2>/dev/null \
    && [ -d "$tmp/superpowers-${SUPERPOWERS_COMMIT}/skills" ]; then
    rm -rf "$DEST/vendor/superpowers.new"
    mkdir -p "$DEST/vendor/superpowers.new"
    cp -r "$tmp/superpowers-${SUPERPOWERS_COMMIT}/skills" "$DEST/vendor/superpowers.new/skills"
    cp "$tmp/superpowers-${SUPERPOWERS_COMMIT}/LICENSE" "$DEST/vendor/superpowers.new/LICENSE" 2>/dev/null || true
    printf '%s\n' "$SUPERPOWERS_COMMIT" > "$DEST/vendor/superpowers.new/COMMIT"
    rm -rf "$DEST/vendor/superpowers"
    mv "$DEST/vendor/superpowers.new" "$DEST/vendor/superpowers"
    echo "-> Superpowers (${SUPERPOWERS_COMMIT:0:12}) preinstallato in $DEST/vendor/superpowers"
  else
    echo "!! vendor Superpowers non scaricato/verificato: le skill Superpowers non verranno aggiornate in questo giro." >&2
  fi
  rm -rf "$tmp"
}

mkdir -p "$DEST" "$BIN"
echo "-> installing EmberCode into $DEST ..."
rm -rf "$DEST/lib" "$DEST/scripts" "$DEST/bin" "$DEST/docs" "$DEST/fork"
mkdir -p "$DEST/bin"
cp -r "$DIR/lib" "$DIR/scripts" "$DIR/docs" "$DIR/VERSION" "$DIR/package.json" "$DIR/README.md" "$DIR/LICENSE" "$DEST/"
if [ -f "$DIR/AGENTS.md" ]; then cp "$DIR/AGENTS.md" "$DEST/"; fi
mkdir -p "$DEST/fork"
if [ -d "$DIR/fork/patches" ]; then cp -r "$DIR/fork/patches" "$DEST/fork/"; fi
if [ -f "$DIR/fork/SHA256SUMS" ]; then cp "$DIR/fork/SHA256SUMS" "$DEST/fork/"; fi
cp "$DIR/bin/embercode" "$DEST/bin/embercode"
chmod +x "$DEST/bin/embercode" "$DEST/scripts/install.sh" "$DEST/scripts/uninstall.sh" "$DEST/scripts/install-root-helper.sh" "$DEST/scripts/uninstall-root-helper.sh" "$DEST/scripts/build-fork.sh"
ln -sf "$DEST/bin/embercode" "$BIN/embercode"

# TUI: official OpenCode v2.6.4 fork, downloaded from the GitHub release and
# verified with SHA-256. Local compilation is only an explicit fallback.
VERSION="$(cat "$DEST/VERSION")"
rm -rf "$DEST/fork/src" "$DEST/fork/node_modules" "$DEST/fork/build" \
  "$DIR/fork/src" "$DIR/fork/node_modules" "$DIR/fork/build"
mkdir -p "$DEST/fork/bin"
FORK_BIN="$DEST/fork/bin/embercode"
FORK_TMP="$(mktemp -d /tmp/embercode-fork-dl.XXXXXX)"
trap 'rm -rf "$FORK_TMP"' EXIT

fetch_release_fork() {
  local arch asset url expected sha_url
  arch="$(uname -m)"
  if [ "$arch" != "x86_64" ]; then
    echo "-> release TUI: nessun binario precompilato per $arch" >&2
    return 1
  fi
  asset="embercode-linux-x64"
  url="${EMBERCODE_FORK_URL:-https://github.com/Tronko104/embercode/releases/download/v${VERSION}/${asset}}"
  sha_url="${url}.sha256"
  echo "-> scarico la TUI EmberCode v${VERSION} dalla release..."
  if ! curl -fsSL --retry 2 --connect-timeout 20 "$url" -o "$FORK_TMP/$asset"; then
    return 1
  fi
  expected=""
  if [ -f "$DIR/fork/SHA256SUMS" ]; then
    expected="$(awk -v v="v${VERSION}" '$1 == v { print $2; exit }' "$DIR/fork/SHA256SUMS")"
  fi
  if [ -z "$expected" ]; then
    if curl -fsSL --retry 2 --connect-timeout 20 "$sha_url" -o "$FORK_TMP/$asset.sha256"; then
      expected="$(awk '{ print $1; exit }' "$FORK_TMP/$asset.sha256")"
    fi
  fi
  if [ -z "$expected" ]; then
    echo "!! SHA-256 della TUI non disponibile per v${VERSION}." >&2
    return 1
  fi
  if ! printf '%s  %s\n' "$expected" "$FORK_TMP/$asset" | sha256sum -c - >/dev/null 2>&1; then
    echo "!! SHA-256 della TUI non valido per v${VERSION}: download rifiutato." >&2
    return 1
  fi
  cp "$FORK_TMP/$asset" "$FORK_BIN"
  chmod +x "$FORK_BIN"
  echo "-> TUI EmberCode v${VERSION} verificata e installata."
  return 0
}

if [ -n "${EMBERCODE_FORK_BIN:-}" ] && [ -x "$EMBERCODE_FORK_BIN" ]; then
  echo "-> installo la TUI EmberCode da $EMBERCODE_FORK_BIN ..."
  cp "$EMBERCODE_FORK_BIN" "$FORK_BIN"
elif ! fetch_release_fork; then
  if [ "${EMBERCODE_BUILD_FORK:-0}" = "1" ]; then
    echo "-> scarico/compilo la TUI dal sorgente ufficiale OpenCode v2.6.4 (fallback esplicito, circa 2,6 GB)..."
    bash "$DIR/scripts/build-fork.sh" "$FORK_BIN"
  else
    echo "!! Download del binario TUI v${VERSION} fallito (release GitHub non disponibile o checksum errato)." >&2
    echo "   Riprova piu tardi. Per compilare in locale (circa 2,6 GB) usa: EMBERCODE_BUILD_FORK=1 bash scripts/install.sh" >&2
    exit 1
  fi
fi
chmod +x "$FORK_BIN" "$DEST/scripts/build-fork.sh"
if [ "${EMBERCODE_SKIP_BUN:-0}" != "1" ]; then
  install_bun
fi
install_addons
echo "Installed: $BIN/embercode"
echo "Version: $(cat "$DEST/VERSION")"
echo ""
echo "One-time privileged step: install the root-owned guard helper:"
echo "  sudo $DEST/scripts/install-root-helper.sh"

echo ""
echo "System dependencies for the network guard (one time):"
echo "  sudo pacman -S nodejs iproute2 wireguard-tools sudo util-linux curl openvpn wl-clipboard xclip"
echo "  (curl is only used to download wgcf on first run; the binary is checked against a pinned SHA-256)"
echo ""
case ":$PATH:" in
  *":$BIN:"*) ;;
  *) echo "Warning: $BIN is not in PATH. Add:  export PATH=\"$BIN:\$PATH\"  to your ~/.bashrc" ;;
esac
echo "Check everything with: embercode doctor"
echo "Then start with:      embercode   (asks for the sudo password for the tunnel)"

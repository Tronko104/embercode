#!/usr/bin/env bash
# EmberCode CLI installer for Arch Linux (no sudo).
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
DEST_RAW="${EMBERCODE_INSTALL_DIR-$HOME/.local/share/embercode}"
BIN="${EMBERCODE_BIN_DIR:-$HOME/.local/bin}"

curl_reason() {
  local log="$1"
  local reason=""
  reason="$(sed -n 's/^curl: ([0-9]*) //p' "$log" 2>/dev/null | tail -1)"
  case "$reason" in
    *"Could not resolve host"*|*"resolve host"*) echo "DNS lookup failed (cannot resolve host)" ;;
    *"Could not connect"*|*"Failed to connect"*|*"Failed to initialize"*) echo "cannot connect to the server" ;;
    *"timed out"*|*"Operation too slow"*) echo "the connection timed out" ;;
    *"HTTP"*) echo "$reason" ;;
    "") echo "unknown network error" ;;
    *) echo "$reason" ;;
  esac
}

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
    echo "!! bun: architecture $(uname -m) is not supported by the automatic installer; install bun manually and set EMBERCODE_BUN." >&2
    return 1
  fi
  if bun_ok "$DEST/vendor/bun" "$arch"; then
    echo "-> bun is already installed and verified in $DEST/vendor/bun"
    return 0
  fi
  rm -f "$DEST/vendor/bun"
  echo "-> downloading bun ($BUN_VERSION, $arch) for transport to opencode.ai..."
  local tmp url
  tmp="$(mktemp -d /tmp/embercode-bun.XXXXXX)"
  url="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-$(bun_extract_dir "$arch" | sed 's/^bun-linux-//').zip"
  if ! curl -fsSL --retry 2 --retry-delay 1 --retry-all-errors --connect-timeout 15 "$url" -o "$tmp/bun.zip" 2>"$tmp/curl.err"; then
    local reason
    reason="$(curl_reason "$tmp/curl.err")"
    rm -rf "$tmp"
    echo "Error: bun download failed: ${reason}. Check the internet connection and run the installer again." >&2
    return 1
  fi
  if ! printf '%s  %s\n' "$(bun_zip_sha "$arch")" "$tmp/bun.zip" | sha256sum -c - >/dev/null 2>&1; then
    rm -rf "$tmp"
    echo "Error: bun SHA-256 mismatch; download rejected." >&2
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
    echo "Error: unzip, bsdtar or python3 is required to extract bun." >&2
    return 1
  fi
  if ! bun_ok "$tmp/$(bun_extract_dir "$arch")/bun" "$arch"; then
    rm -rf "$tmp"
    echo "Error: downloaded bun is invalid (version or SHA-256 mismatch); download rejected." >&2
    return 1
  fi
  mkdir -p "$DEST/vendor"
  cp "$tmp/$(bun_extract_dir "$arch")/bun" "$DEST/vendor/bun.new"
  chmod +x "$DEST/vendor/bun.new"
  mv -f "$DEST/vendor/bun.new" "$DEST/vendor/bun"
  rm -rf "$tmp"
  echo "-> bun installed in $DEST/vendor/bun"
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
    echo "-> addon vendor: skipped because EMBERCODE_SKIP_ADDONS=1"
    return 0
  fi
  local tmp
  tmp="$(mktemp -d /tmp/embercode-addons.XXXXXX)"
  mkdir -p "$DEST/vendor"

  # oh-my-opencode-slim package tree (plugin itself is registered in OpenCode config by the CLI).
  if curl -fsSL --retry 2 --retry-delay 1 --connect-timeout 15 "$OMO_URL" -o "$tmp/omo.tgz" \
    && printf '%s  %s\n' "$OMO_SHA256" "$tmp/omo.tgz" | sha256sum -c - >/dev/null 2>&1 \
    && tar -xzf "$tmp/omo.tgz" -C "$tmp" 2>/dev/null; then
    rm -rf "$DEST/vendor/oh-my-opencode-slim.new"
    mv "$tmp/package" "$DEST/vendor/oh-my-opencode-slim.new"
    rm -rf "$DEST/vendor/oh-my-opencode-slim"
    mv "$DEST/vendor/oh-my-opencode-slim.new" "$DEST/vendor/oh-my-opencode-slim"
    echo "-> oh-my-opencode-slim ${OMO_VERSION} preinstalled in $DEST/vendor/oh-my-opencode-slim"
  else
    echo "!! oh-my-opencode-slim vendor was not downloaded or verified: the plugin stays registered and OpenCode installs it from npm on first start." >&2
  fi

  # Superpowers skills from the pinned upstream commit.
  if curl -fsSL --retry 2 --retry-delay 1 --connect-timeout 15 "$SUPERPOWERS_URL" -o "$tmp/sp.tar.gz" \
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
    echo "-> Superpowers (${SUPERPOWERS_COMMIT:0:12}) preinstalled in $DEST/vendor/superpowers"
  else
    echo "!! Superpowers vendor was not downloaded or verified: Superpowers skills are not updated this time." >&2
  fi
  rm -rf "$tmp"
}

mkdir -p "$DEST" "$BIN"
echo "-> installing EmberCode into $DEST ..."
VERSION="$(tr -d '[:space:]' < "$DIR/VERSION")"

FORK_TMP="$(mktemp -d /tmp/embercode-fork-dl.XXXXXX)"
STAGE=""
cleanup() {
  [ -n "$STAGE" ] && rm -rf "$STAGE"
  rm -rf "$FORK_TMP"
}
trap cleanup EXIT

fetch_release_fork() {
  local arch asset url expected sha_url
  arch="$(uname -m)"
  if [ "$arch" != "x86_64" ]; then
    echo "-> release TUI: no prebuilt binary for $arch" >&2
    return 1
  fi
  asset="embercode-linux-x64"
  url="${EMBERCODE_FORK_URL:-https://github.com/Tronko104/embercode/releases/download/v${VERSION}/${asset}}"
  sha_url="${url}.sha256"
  echo "-> downloading the EmberCode v${VERSION} TUI from the release..."
  if ! curl -fsSL --retry 2 --retry-delay 1 --retry-all-errors --connect-timeout 20 "$url" -o "$FORK_TMP/$asset" 2>"$FORK_TMP/curl.err"; then
    local reason
    reason="$(curl_reason "$FORK_TMP/curl.err")"
    echo "!! TUI download failed: ${reason}." >&2
    return 1
  fi
  expected=""
  if [ -f "$DIR/fork/SHA256SUMS" ]; then
    expected="$(awk -v v="v${VERSION}" '$1 == v { print $2; exit }' "$DIR/fork/SHA256SUMS")"
  fi
  if [ -z "$expected" ]; then
    if curl -fsSL --retry 2 --retry-delay 1 --connect-timeout 20 "$sha_url" -o "$FORK_TMP/$asset.sha256"; then
      expected="$(awk '{ print $1; exit }' "$FORK_TMP/$asset.sha256")"
    fi
  fi
  if [ -z "$expected" ]; then
    echo "!! TUI SHA-256 is not available for v${VERSION}." >&2
    return 1
  fi
  if ! printf '%s  %s\n' "$expected" "$FORK_TMP/$asset" | sha256sum -c - >/dev/null 2>&1; then
    echo "!! TUI SHA-256 mismatch for v${VERSION}: download rejected." >&2
    return 1
  fi
  chmod +x "$FORK_TMP/$asset"
  echo "-> EmberCode v${VERSION} TUI verified and ready to install."
  return 0
}

prepare_fork() {
  if [ -n "${EMBERCODE_FORK_BIN:-}" ] && [ -x "$EMBERCODE_FORK_BIN" ]; then
    echo "-> installing the EmberCode TUI from $EMBERCODE_FORK_BIN ..."
    cp "$EMBERCODE_FORK_BIN" "$FORK_TMP/embercode-linux-x64"
    chmod +x "$FORK_TMP/embercode-linux-x64"
    return 0
  fi
  fetch_release_fork
}

# Download and verify every network asset before changing the installed files:
# a failed update must never leave a half-installed EmberCode behind.
if ! prepare_fork; then
  if [ "${EMBERCODE_BUILD_FORK:-0}" = "1" ]; then
    echo "-> downloading/building the TUI from official OpenCode v2.6.4 source (explicit fallback, about 2.6 GB)..."
    bash "$DIR/scripts/build-fork.sh" "$FORK_TMP/embercode-linux-x64"
  else
    echo "Error: could not download the EmberCode v${VERSION} TUI binary (GitHub release unavailable or checksum mismatch)." >&2
    echo "EmberCode was not changed. Try again later. To build locally (about 2.6 GB) run: EMBERCODE_BUILD_FORK=1 bash scripts/install.sh" >&2
    exit 1
  fi
fi
if [ "${EMBERCODE_SKIP_BUN:-0}" != "1" ]; then
  install_bun
fi
install_addons

# Build the complete new core layout in a staging folder, then swap folders by
# rename (same filesystem). Existing vendor files and user data are untouched.
STAGE="$(mktemp -d "$DEST/.stage.XXXXXX")"
mkdir -p "$STAGE/bin" "$STAGE/fork/bin"
cp -r "$DIR/lib" "$DIR/scripts" "$DIR/docs" "$STAGE/"
cp "$DIR/bin/embercode" "$STAGE/bin/embercode"
for file in VERSION package.json README.md LICENSE AGENTS.md; do
  if [ -f "$DIR/$file" ]; then cp "$DIR/$file" "$STAGE/"; fi
done
if [ -d "$DIR/fork/patches" ]; then cp -r "$DIR/fork/patches" "$STAGE/fork/"; fi
if [ -f "$DIR/fork/SHA256SUMS" ]; then cp "$DIR/fork/SHA256SUMS" "$STAGE/fork/"; fi
cp "$FORK_TMP/embercode-linux-x64" "$STAGE/fork/bin/embercode"
chmod +x "$STAGE/bin/embercode" "$STAGE/scripts/install.sh" "$STAGE/scripts/uninstall.sh" \
  "$STAGE/scripts/install-root-helper.sh" "$STAGE/scripts/uninstall-root-helper.sh" \
  "$STAGE/scripts/build-fork.sh" "$STAGE/fork/bin/embercode"

BACKUP="$(mktemp -d "$DEST/.backup.XXXXXX")"
for item in lib scripts docs bin fork VERSION package.json README.md LICENSE AGENTS.md; do
  if [ -e "$DEST/$item" ] || [ -L "$DEST/$item" ]; then mv "$DEST/$item" "$BACKUP/$item"; fi
  if [ -e "$STAGE/$item" ] || [ -L "$STAGE/$item" ]; then mv "$STAGE/$item" "$DEST/$item"; fi
done
rm -rf "$BACKUP" "$STAGE"
STAGE=""
ln -sf "$DEST/bin/embercode" "$BIN/embercode"

echo "Installed: $BIN/embercode"
echo "Version: $(cat "$DEST/VERSION")"
echo ""
echo "Root helper (one time, only if not installed yet):"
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

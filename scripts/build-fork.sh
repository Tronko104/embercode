#!/usr/bin/env bash
# Build the EmberCode TUI fork: official OpenCode v2.6.4 source + our patch.
# Usage: scripts/build-fork.sh [output-binary]
# Environment:
#   EMBERCODE_OPENCODE_SRC  reuse an existing OpenCode v2.6.4 checkout
#   EMBERCODE_BUILD_DIR     working folder for downloads (default: temp folder)
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-$DIR/fork/bin/embercode}"
VERSION="$(cat "$DIR/VERSION" 2>/dev/null | tr -d '[:space:]' || echo 0.5.0)"
OPENCODE_REF="${OPENCODE_FORK_REF:-v2.6.4}"
BUN_VERSION="${EMBERCODE_BUILD_BUN_VERSION:-1.4.4}"
PATCH_FILE="$DIR/fork/patches/0001-embercode-fork.patch"
if [ -n "${EMBERCODE_BUILD_DIR:-}" ]; then
  TMP_ROOT="$EMBERCODE_BUILD_DIR"
else
  TMP_ROOT="$(mktemp -d /tmp/embercode-fork.XXXXXX)"
  if [ "${EMBERCODE_KEEP_BUILD:-0}" != "1" ]; then
    trap 'rm -rf "$TMP_ROOT"' EXIT
  fi
fi
mkdir -p "$TMP_ROOT"
SRC="${EMBERCODE_OPENCODE_SRC:-$TMP_ROOT/opencode}"

if [ ! -f "$SRC/packages/cli/package.json" ]; then
  echo "-> scarico il sorgente ufficiale OpenCode $OPENCODE_REF..." >&2
  rm -rf "$SRC"
  mkdir -p "$SRC"
  curl -fsSL "https://github.com/anomalyco/opencode/archive/refs/tags/${OPENCODE_REF}.tar.gz" | tar -xz -C "$SRC" --strip-components=1
fi
if ! grep -q 'name: "session.title"' "$SRC/packages/tui/src/app.tsx"; then
  echo "-> applico la patch EmberCode..." >&2
  (cd "$SRC" && patch -p1 --forward < "$PATCH_FILE")
fi
EXTRA_PATCH="$DIR/fork/patches/0002-prompt-autosubmit.patch"
if [ -f "$EXTRA_PATCH" ] && ! grep -q "EmberCode: auto-submit --prompt" "$SRC/packages/tui/src/routes/session/index.tsx"; then
  echo "-> applico la patch EmberCode autosubmit..." >&2
  (cd "$SRC" && patch -p1 --forward < "$EXTRA_PATCH")
fi
CLIPBOARD_PATCH="$DIR/fork/patches/0003-linux-clipboard.patch"
if [ -f "$CLIPBOARD_PATCH" ] && ! grep -q "Linux fallback: the OpenTUI host clipboard" "$SRC/packages/tui/src/clipboard.ts"; then
  echo "-> applico la patch EmberCode clipboard linux..." >&2
  (cd "$SRC" && patch -p1 --forward < "$CLIPBOARD_PATCH")
fi
CLIPBOARD_ENV_PATCH="$DIR/fork/patches/0004-clipboard-env.patch"
if [ -f "$CLIPBOARD_ENV_PATCH" ] && ! grep -q "detectWaylandDisplay" "$SRC/packages/tui/src/clipboard.ts"; then
  echo "-> applico la patch EmberCode clipboard env..." >&2
  (cd "$SRC" && patch -p1 --forward < "$CLIPBOARD_ENV_PATCH")
fi
WORDMARK_PATCH="$DIR/fork/patches/0005-wordmark.patch"
if [ -f "$WORDMARK_PATCH" ] && ! grep -q "████ █████ ████" "$SRC/packages/tui/src/logo.ts"; then
  echo "-> applico la patch EmberCode wordmark..." >&2
  (cd "$SRC" && patch -p1 --forward < "$WORDMARK_PATCH")
fi
UPDATE_PATCH="$DIR/fork/patches/0006-update-ready.patch"
if [ -f "$UPDATE_PATCH" ] && ! grep -q "function releaseReady" "$SRC/packages/cli/src/services/updater.ts"; then
  echo "-> applico la patch EmberCode update ready..." >&2
  (cd "$SRC" && patch -p1 --forward < "$UPDATE_PATCH")
fi
SOUND_PATCH="$DIR/fork/patches/0007-finish-sound.patch"
if [ -f "$SOUND_PATCH" ] && ! grep -q "staplebops-01.mp3" "$SRC/packages/tui/src/attention-sounds.bun.ts"; then
  echo "-> applico la patch EmberCode suono fine lavoro..." >&2
  (cd "$SRC" && patch -p1 --forward < "$SOUND_PATCH")
fi
KEYBIND_PATCH="$DIR/fork/patches/0008-update-chmod-keybinds.patch"
if [ -f "$KEYBIND_PATCH" ] && ! grep -q "<leader>s,<leader>l" "$SRC/packages/tui/src/config/keybind.ts"; then
  echo "-> applico la patch EmberCode update fix + tasti..." >&2
  (cd "$SRC" && patch -p1 --forward < "$KEYBIND_PATCH")
fi
OAUTH_PATCH="$DIR/fork/patches/0009-oauth-dialog-keep-attempt.patch"
if [ -f "$OAUTH_PATCH" ] && ! grep -q "EmberCode: closing the dialog must not kill the pending attempt" "$SRC/packages/tui/src/component/dialog-integration.tsx"; then
  echo "-> applico la patch EmberCode OAuth dialog..." >&2
  (cd "$SRC" && patch -p1 --forward < "$OAUTH_PATCH")
fi
LOOPBACK_PATCH="$DIR/fork/patches/0010-oauth-loopback-host-forward.patch"
if [ -f "$LOOPBACK_PATCH" ] && ! grep -q "EmberCode: let the host browser reach a loopback callback listener through the guard" "$SRC/packages/core/src/oauth/loopback.ts"; then
  echo "-> applico la patch EmberCode OAuth loopback host forward..." >&2
  (cd "$SRC" && patch -p1 --forward < "$LOOPBACK_PATCH")
fi
POLISH_PATCH="$DIR/fork/patches/0011-embercode-polish.patch"
if [ -f "$POLISH_PATCH" ] && ! grep -q "function desktopNotification" "$SRC/packages/tui/src/attention.ts"; then
  echo "-> applico la patch EmberCode rifiniture (logo, notifiche KDE, volume, update, ctrl+c)..." >&2
  (cd "$SRC" && patch -p1 --forward < "$POLISH_PATCH")
fi
BANNER_PATCH="$DIR/fork/patches/0013-update-banner-width.patch"
if [ -f "$BANNER_PATCH" ] && ! grep -q "Math.min(56, dimensions().width - 2)" "$SRC/packages/tui/src/routes/home.tsx"; then
  echo "-> applico la patch EmberCode larghezza avviso update..." >&2
  (cd "$SRC" && patch -p1 --forward < "$BANNER_PATCH")
fi
NOTIFY_PATCH="$DIR/fork/patches/0014-embercode-notify.patch"
if [ -f "$NOTIFY_PATCH" ] && ! grep -q "decideEmberCodeNotification" "$SRC/packages/tui/src/attention.ts"; then
  echo "-> applico la patch EmberCode notifiche native..." >&2
  (cd "$SRC" && patch -p1 --forward < "$NOTIFY_PATCH")
fi
UPDATE_NOTICE_PATCH="$DIR/fork/patches/0015-embercode-update-notice.patch"
if [ -f "$UPDATE_NOTICE_PATCH" ] && ! grep -q "Nuova versione di EmberCode v" "$SRC/packages/tui/src/routes/home.tsx"; then
  echo "-> applico la patch EmberCode avviso update..." >&2
  (cd "$SRC" && patch -p1 --forward < "$UPDATE_NOTICE_PATCH")
fi

DRAFTS_PATCH="$DIR/fork/patches/0016-embercode-drafts-and-limit-marker.patch"
if [ -f "$DRAFTS_PATCH" ] && ! grep -q "EMBERCODE_LIMIT_MARKER" "$SRC/packages/tui/src/routes/session/index.tsx"; then
  echo "-> applico la patch EmberCode draft su disco e marker limite..." >&2
  (cd "$SRC" && patch -p1 --forward < "$DRAFTS_PATCH")
fi

PRESET_GUARD_PATCH="$DIR/fork/patches/0017-embercode-orchestrator-preset-guard.patch"
if [ -f "$PRESET_GUARD_PATCH" ] && ! grep -q "orchestratorNeedsPreset" "$SRC/packages/tui/src/component/prompt/index.tsx"; then
  echo "-> applico la patch EmberCode guardia preset orchestrator..." >&2
  (cd "$SRC" && patch -p1 --forward < "$PRESET_GUARD_PATCH")
fi

SILENT_CONTINUE_PATCH="$DIR/fork/patches/0018-embercode-silent-autocontinue.patch"
if [ -f "$SILENT_CONTINUE_PATCH" ] && ! grep -q "EMBERCODE_AUTO_CONTINUE" "$SRC/packages/tui/src/embercode-notify.ts"; then
  echo "-> applico la patch EmberCode continue silenzioso + prompt non riaperto..." >&2
  (cd "$SRC" && patch -p1 --forward < "$SILENT_CONTINUE_PATCH")
fi

PRESET_DIALOG_PATCH="$DIR/fork/patches/0019-embercode-preset-dialog.patch"
if [ -f "$PRESET_DIALOG_PATCH" ] && ! grep -q "EmberCode: wrap the title" "$SRC/packages/tui/src/ui/dialog-select.tsx"; then
  echo "-> applico la patch EmberCode dialogo preset (larghezza e wrapping)..." >&2
  (cd "$SRC" && patch -p1 --forward < "$PRESET_DIALOG_PATCH")
fi

UPDATE_GUARD_PATCH="$DIR/fork/patches/0020-embercode-update-host.patch"
if [ -f "$UPDATE_GUARD_PATCH" ] && ! grep -q "update-host.mjs" "$SRC/packages/cli/src/services/updater.ts"; then
  echo "-> applico la patch EmberCode aggiornamento host..." >&2
  (cd "$SRC" && patch -p1 --forward < "$UPDATE_GUARD_PATCH")
fi

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64) BUN_ARCH="x64" ;;
  aarch64|arm64) BUN_ARCH="arm64" ;;
  *) echo "!! build-fork: architettura $ARCH non supportata dal bun automatico; imposta EMBERCODE_BUILD_BUN." >&2; exit 1 ;;
esac
BUN="${EMBERCODE_BUILD_BUN:-$TMP_ROOT/bun-linux-${BUN_ARCH}/bun}"
if [ ! -x "$BUN" ]; then
  if [ -n "${EMBERCODE_BUILD_BUN:-}" ] && [ -x "$EMBERCODE_BUILD_BUN" ]; then
    BUN="$EMBERCODE_BUILD_BUN"
  else
    echo "-> scarico bun $BUN_VERSION per il build..." >&2
    mkdir -p "$TMP_ROOT/bun-dl"
    curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-${BUN_ARCH}.zip" -o "$TMP_ROOT/bun-dl/bun.zip"
    if command -v unzip >/dev/null 2>&1; then
      unzip -q "$TMP_ROOT/bun-dl/bun.zip" -d "$TMP_ROOT"
    elif command -v bsdtar >/dev/null 2>&1; then
      bsdtar -xf "$TMP_ROOT/bun-dl/bun.zip" -C "$TMP_ROOT"
    elif command -v python3 >/dev/null 2>&1; then
      python3 -m zipfile -e "$TMP_ROOT/bun-dl/bun.zip" "$TMP_ROOT"
    else
      echo "!! serve unzip (o bsdtar o python3) per estrarre bun." >&2
      exit 1
    fi
    chmod +x "$BUN"
  fi
fi
"$BUN" --version >/dev/null

export PATH="$(dirname "$BUN"):$PATH"
if [ ! -d "$SRC/node_modules" ]; then
  echo "-> installo le dipendenze del sorgente OpenCode (circa 2,6 GB)..." >&2
  (cd "$SRC" && "$BUN" install --frozen-lockfile >&2)
fi
echo "-> compilo la TUI EmberCode (versione $VERSION)..." >&2
(cd "$SRC/packages/cli" && OPENCODE_CHANNEL=latest OPENCODE_VERSION="$VERSION" "$BUN" run build --single --skip-install --skip-web-ui >&2)
BIN="$SRC/packages/cli/dist/cli-linux-${BUN_ARCH}/bin/opencode"
if [ ! -f "$BIN" ]; then
  BIN="$(find "$SRC/packages/cli/dist" -type f -name opencode | head -1)"
fi
if [ -z "$BIN" ] || [ ! -f "$BIN" ]; then
  echo "!! build-fork: binario non trovato dopo il build." >&2
  exit 1
fi
mkdir -p "$(dirname "$OUT")"
cp "$BIN" "$OUT"
chmod +x "$OUT"
echo "-> TUI EmberCode installata in $OUT" >&2

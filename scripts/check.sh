#!/usr/bin/env bash
# EmberCode — run syntax checks and the Node test suite.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "[check] syntax"
for f in plugin/*.mjs plugin/*.ts bin/embercode desktop-plugins/embercode/init.js wire/wire.js; do
  case "$f" in
    *.ts) node --experimental-strip-types --check "$f" ;;
    bin/*) bash -n "$f" ;;
    *) node --check "$f" ;;
  esac
done
bash -n scripts/install.sh scripts/start-wire.sh scripts/stop-wire.sh scripts/check.sh packaging/embercode.sh

echo "[check] tests"
node --test tests/*.test.mjs

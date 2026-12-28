#!/usr/bin/env bash
# System-wide package entry point. Sets the shared runtime root and delegates
# to the regular EmberCode launcher.
set -euo pipefail
export EMBERCODE_HOME="${EMBERCODE_HOME:-/usr/share/embercode}"
exec "$EMBERCODE_HOME/bin/embercode" "$@"

#!/bin/bash
# Backwards-compatible wrapper around clients/supamec-mac/scripts/build-app.sh.
# SupaMec 0.4.0 host sources are now integrated directly into Sources/SupaMecCore/.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
BUILDER="$HERE/../scripts/build-app.sh"

if [[ $# -eq 0 ]]; then
  exec bash "$BUILDER"
fi

# Legacy signature: build-host.sh <ignored_upstream_root> <out_dir> [--gallery]
if [[ $# -ge 2 && "$1" != --* && "$2" != --* ]]; then
  OUT_DIR="$2"
  shift 2
  exec bash "$BUILDER" --out "$OUT_DIR" "$@"
fi

exec bash "$BUILDER" "$@"

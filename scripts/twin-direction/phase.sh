#!/bin/bash
# bash scripts/twin-direction/phase.sh 1  从根目录分组重跑本阶段验收。
set -euo pipefail
cd "$(dirname "$0")/../.."
case "${1:-}" in
  1|2|3|4|--plan) ;;
  *) echo "用法：bash scripts/twin-direction/phase.sh 1|2|3|4|--plan" >&2; exit 64 ;;
esac
export T=$(mktemp -d /tmp/twin-phase.XXXXXXXX)
trap 'rm -rf "$T"' EXIT
bash .audit/connect-reading/replay/isolate python3 -B scripts/twin-direction/phase.py "$1"

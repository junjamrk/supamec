#!/bin/bash
# One-command launcher for the interactive Pachat Desk Web prototype (127.0.0.1:5178).
set -euo pipefail

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
DESK_PORT="${AIU_DESK_PORT:-5178}"
CORE_PORT="${AIU_CORE_PORT:-8765}"
CORE_TOKEN="${AIU_CORE_TOKEN:-aiu-demo-preview}"
STATE_DIR="${AIU_STATE_DIR:-$HOME/.aiu-spy/v2}"
USE_DEMO=1

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port)
      DESK_PORT="$2"
      shift 2
      ;;
    --core-port)
      CORE_PORT="$2"
      USE_DEMO=0
      shift 2
      ;;
    --token)
      CORE_TOKEN="$2"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Usage: dev-web.sh [--port <5178>] [--core-port <8765|8766>] [--token <token>]

Starts clients/pachat-desk/server.ts on 127.0.0.1:<port>.
When --core-port is omitted and 127.0.0.1:8765 is offline, launches clients/pachat-desk/demo-core.ts automatically.
EOF
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 64
      ;;
  esac
done

CORE_URL="http://127.0.0.1:${CORE_PORT}"
DEMO_PID=""

cleanup() {
  if [[ -n "$DEMO_PID" ]] && kill -0 "$DEMO_PID" 2>/dev/null; then
    kill "$DEMO_PID" 2>/dev/null || true
    wait "$DEMO_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

if [[ "$USE_DEMO" -eq 0 && "$CORE_TOKEN" == "aiu-demo-preview" && -f "$STATE_DIR/api-token" ]]; then
  CORE_TOKEN=$(tr -d '\r\n' < "$STATE_DIR/api-token")
fi

if ! curl -sf --max-time 1 -H "X-AIU-Token: $CORE_TOKEN" "${CORE_URL}/api/ledger" >/dev/null 2>&1; then
  if [[ "$USE_DEMO" -eq 1 ]]; then
    echo "[dev-web] Starting synthetic demo Core on ${CORE_URL}..."
    AIU_CORE_TOKEN="$CORE_TOKEN" AIU_DEMO_PORT="$CORE_PORT" node "$REPO_ROOT/clients/pachat-desk/demo-core.ts" &
    DEMO_PID=$!
    for _ in $(seq 1 40); do
      if curl -sf --max-time 1 -H "X-AIU-Token: $CORE_TOKEN" "${CORE_URL}/api/ledger" >/dev/null 2>&1; then
        break
      fi
      sleep 0.25
    done
  else
    echo "[dev-web] Warning: Core at ${CORE_URL} did not answer /api/ledger yet; starting Web prototype anyway." >&2
  fi
else
  echo "[dev-web] Reusing running Core at ${CORE_URL}."
fi

echo "[dev-web] Serving Pachat Desk Web prototype at http://127.0.0.1:${DESK_PORT}/"
exec env AIU_DESK_PORT="$DESK_PORT" AIU_CORE_URL="$CORE_URL" AIU_CORE_TOKEN="$CORE_TOKEN" node "$REPO_ROOT/clients/pachat-desk/server.ts"

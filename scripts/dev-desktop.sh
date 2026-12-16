#!/bin/bash
# One-command monorepo launcher: starts Super Agent Core v2 daemon (if not already healthy)
# and launches the native SwiftUI `SupaMec.app` connected over loopback HTTP.
set -euo pipefail

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
PORT="${SUPAMEC_CORE_PORT:-8766}"
STATE_DIR="${SUPAMEC_STATE_DIR:-$HOME/.supamec/v2}"
MODE_FLAG="--observe-only"
REBUILD=0
BUILD_CONFIG="--debug"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port)
      [[ $# -ge 2 ]] || { echo "Missing value for --port" >&2; exit 64; }
      PORT="$2"
      shift 2
      ;;
    --state-dir)
      [[ $# -ge 2 ]] || { echo "Missing value for --state-dir" >&2; exit 64; }
      STATE_DIR="$2"
      shift 2
      ;;
    --live)
      MODE_FLAG="--live"
      shift
      ;;
    --observe-only)
      MODE_FLAG="--observe-only"
      shift
      ;;
    --rebuild)
      REBUILD=1
      shift
      ;;
    --release)
      REBUILD=1
      BUILD_CONFIG="--release"
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: dev-desktop.sh [--port <port>] [--state-dir <dir>] [--observe-only|--live] [--rebuild] [--release]

Default port: 8766
Default state dir: ~/.supamec/v2
Default outbound mode: --observe-only (fail-closed)
EOF
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 64
      ;;
  esac
done

APP_BIN="$REPO_ROOT/dist/SupaMec.app/Contents/MacOS/SupaMecCore"
if [[ "$REBUILD" -eq 1 || ! -x "$APP_BIN" ]]; then
  echo "[dev-desktop] Building native SupaMec.app ($BUILD_CONFIG)..."
  bash "$REPO_ROOT/clients/supamec-mac/scripts/build-app.sh" "$BUILD_CONFIG" --out "$REPO_ROOT/dist"
fi

CORE_URL="http://127.0.0.1:${PORT}"
HEALTH_URL="${CORE_URL}/api/health"
DAEMON_PID=""

cleanup() {
  if [[ -n "$DAEMON_PID" ]] && kill -0 "$DAEMON_PID" 2>/dev/null; then
    kill "$DAEMON_PID" 2>/dev/null || true
    wait "$DAEMON_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

if ! curl -sf --max-time 1 "$HEALTH_URL" >/dev/null 2>&1; then
  echo "[dev-desktop] Starting Core v2 daemon on ${CORE_URL} (${MODE_FLAG})..."
  mkdir -p "$STATE_DIR"
  chmod 700 "$STATE_DIR" || true
  LOG_FILE="$STATE_DIR/core-desktop.log"
  node "$REPO_ROOT/core/main.ts" --port "$PORT" --state-dir "$STATE_DIR" "$MODE_FLAG" >"$LOG_FILE" 2>&1 &
  DAEMON_PID=$!
  READY=0
  for _ in $(seq 1 60); do
    if ! kill -0 "$DAEMON_PID" 2>/dev/null; then
      echo "[dev-desktop] Core daemon exited early. Tail of $LOG_FILE:" >&2
      tail -n 30 "$LOG_FILE" >&2 || true
      exit 1
    fi
    if curl -sf --max-time 1 "$HEALTH_URL" >/dev/null 2>&1; then
      READY=1
      break
    fi
    sleep 0.25
  done
  if [[ "$READY" -ne 1 ]]; then
    echo "[dev-desktop] Timed out waiting for ${HEALTH_URL}. Tail of $LOG_FILE:" >&2
    tail -n 30 "$LOG_FILE" >&2 || true
    exit 1
  fi
else
  echo "[dev-desktop] Reusing healthy Core daemon at ${CORE_URL}."
fi

TOKEN="${SUPAMEC_CORE_TOKEN:-}"
if [[ -z "$TOKEN" && -f "$STATE_DIR/api-token" ]]; then
  TOKEN=$(tr -d '\r\n' < "$STATE_DIR/api-token")
fi
if [[ -z "$TOKEN" ]]; then
  echo "[dev-desktop] ERROR: SUPAMEC_CORE_TOKEN is unset and $STATE_DIR/api-token was not found." >&2
  exit 1
fi

echo "[dev-desktop] Launching SupaMec.app connected to ${CORE_URL}..."
SUPAMEC_CORE_TOKEN="$TOKEN" "$APP_BIN" --core "$CORE_URL"

#!/bin/bash
# Stages a self-contained SupaMec Core (Node runtime + sources + production dependencies)
# into <dest>, which build-app.sh places at SupaMec.app/Contents/Resources/core-runtime.
set -euo pipefail

DEST="${1:?Usage: bundle-core.sh <dest-dir>}"
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/../../.." && pwd)
MIN_NODE_MAJOR=24

# Use an official nodejs.org build: it links only system libraries, so it runs on any Mac.
NODE_BIN="${MEC_NODE_BINARY:-$(command -v node || true)}"
[[ -x "$NODE_BIN" ]] || { echo "ERROR: node not found; set MEC_NODE_BINARY to an official Node $MIN_NODE_MAJOR+ binary" >&2; exit 1; }
NODE_BIN=$(readlink -f "$NODE_BIN")
major=$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')
(( major >= MIN_NODE_MAJOR )) || { echo "ERROR: $NODE_BIN is Node $major; need $MIN_NODE_MAJOR+" >&2; exit 1; }
foreign=$(otool -L "$NODE_BIN" | tail -n +2 | awk '{print $1}' | grep -vE '^(/System/Library/|/usr/lib/)' || true)
if [[ -n "$foreign" ]]; then
  echo "ERROR: $NODE_BIN links non-system libraries (likely a Homebrew build):" >&2
  echo "$foreign" >&2
  echo "Download the official macOS build from nodejs.org and set MEC_NODE_BINARY to its bin/node." >&2
  exit 1
fi

rm -rf "$DEST"
mkdir -p "$DEST/bin" "$DEST/app/apps" "$DEST/app/config"
cp "$REPO_ROOT/config/protected-apps.ts" "$DEST/app/config/"
install -m 0755 "$NODE_BIN" "$DEST/bin/node"
# 程序安装只用随 Node 一起发布的 npm，不读取本人环境中的 npm 配置。
npm_dir="$(dirname "$NODE_BIN")/../lib/node_modules/npm"
test -f "$npm_dir/bin/npm-cli.js" || { echo "Node 缺少配套 npm" >&2; exit 1; }
mkdir -p "$DEST/lib/node_modules"
cp -R "$npm_dir" "$DEST/lib/node_modules/npm"
"$DEST/bin/node" "$DEST/lib/node_modules/npm/bin/npm-cli.js" --version >/dev/null

rsync -a --delete \
  --exclude 'test/' --exclude '*.test.ts' --exclude 'tools/eval/fixtures/' --exclude '.DS_Store' \
  "$REPO_ROOT/core" "$REPO_ROOT/packs" "$DEST/app/"
rsync -a "$REPO_ROOT/apps/catalog" "$DEST/app/apps/"
# The mobile companion the remote listener serves (core/remote/static-site.ts resolves these repo-relative).
for dir in clients/supamec-web/public clients/supamec-mac/Resources/assets resources/brand; do
  mkdir -p "$DEST/app/$dir"
  rsync -a --exclude '.DS_Store' "$REPO_ROOT/$dir/" "$DEST/app/$dir/"
done
cp "$REPO_ROOT/package.json" "$REPO_ROOT/package-lock.json" "$DEST/app/"

# Same lockfile, production dependencies only. Native addons ship as prebuilds, so no install scripts run.
(cd "$DEST/app" && PATH="$(dirname "$NODE_BIN"):$PATH" npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error)

# Keep only this platform's prebuilt addons.
find "$DEST/app/node_modules" -type d -path '*/prebuilds/*' \
  \( -name 'linux-*' -o -name 'win32-*' -o -name 'android-*' -o -name 'freebsd-*' \) -prune -exec rm -rf {} +

"$DEST/bin/node" -e 'process.exit(0)'
echo "$DEST"

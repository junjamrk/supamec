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
  "$REPO_ROOT/core" "$REPO_ROOT/packs" "$REPO_ROOT/launchd" "$DEST/app/"
for app_dir in registry stock-desk examples; do
  if [[ -d "$REPO_ROOT/apps/$app_dir" ]]; then
    rsync -a --exclude '.DS_Store' "$REPO_ROOT/apps/$app_dir" "$DEST/app/apps/"
  fi
done
# Guest SDK + mobile companion / assets resolved repo-relative at runtime.
for dir in clients/web-sdk/src clients/supamec-web/public clients/supamec-mac/Resources/assets resources/brand; do
  mkdir -p "$DEST/app/$dir"
  rsync -a --exclude '.DS_Store' "$REPO_ROOT/$dir/" "$DEST/app/$dir/"
done
cp "$REPO_ROOT/package.json" "$REPO_ROOT/package-lock.json" "$DEST/app/"

# Same lockfile, production dependencies only. Native addons ship as prebuilds, so no install scripts run.
(cd "$DEST/app" && PATH="$(dirname "$NODE_BIN"):$PATH" npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error)

# Keep only this platform's prebuilt addons.
find "$DEST/app/node_modules" -type d -path '*/prebuilds/*' \
  \( -name 'linux-*' -o -name 'win32-*' -o -name 'android-*' -o -name 'freebsd-*' \) -prune -exec rm -rf {} +

# Check bundled Core and its offline sources using exactly the packages we ship.
(cd "$DEST/app" && "$DEST/bin/node" --input-type=module -e '
  import { existsSync, readFileSync } from "node:fs";
  import { createSuperAgentDaemon } from "./core/main.ts";
  import { openTelegramClient } from "./packs/telegram/mtcute.ts";
  import { verifySignedRegistryIndex } from "./core/extensions/app-registry.ts";
  import { bundleDirectoryAppTab } from "./core/extensions/app-ui-bundler.ts";
  import { validateAppDirectory } from "./core/extensions/directory-app-manifest.ts";
  if (typeof createSuperAgentDaemon !== "function") throw new Error("createSuperAgentDaemon missing");
  if (!existsSync("./clients/web-sdk/src/app-guest-sdk.ts")) throw new Error("app-guest-sdk.ts missing");
  if (!existsSync("./launchd/service.ts")) throw new Error("launchd/service.ts missing");
  // prepare() initializes storage without connecting to Telegram.
  const { client } = await openTelegramClient({ apiId: 1, apiHash: "offline-fixture", session: "" }, true);
  try { await client.prepare(); } finally { await client.destroy(); }
  const index = verifySignedRegistryIndex(
    JSON.parse(readFileSync("./apps/registry/registry.json", "utf8")),
    "./apps/registry/publisher.pub",
  );
  if (!Array.isArray(index.entries) || index.entries.length === 0) throw new Error("bundled registry empty");
  const validated = validateAppDirectory("./apps/stock-desk");
  const bundled = bundleDirectoryAppTab("./apps/stock-desk", validated.manifest, validated.manifest.permissions);
  if (!bundled.html.includes("createAppSdk")) throw new Error("guest sdk bundle failed");
')
echo "$DEST"

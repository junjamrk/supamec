#!/bin/bash
set -euo pipefail
check() { bash scripts/twin-direction/run.sh 3.3 "$@"; }
if [ "$#" -eq 2 ]; then
  packages=$1
  agy=$2
else
  # 仅在事先备好介质的步骤联网。不启动安装包里的任何程序，禁用生命周期脚本。
  packages=$(mktemp -d /tmp/twin-install-packages.XXXXXXXX)
  agy="$packages/agy.tgz"
  check media bash -c '
    set -eu
    here=$PWD
    cd "$HOME"
    export npm_config_offline=false npm_config_registry=https://registry.npmjs.org npm_config_update_notifier=false npm_config_fetch_retries=1 npm_config_fetch_timeout=30000 npm_config_fetch_retry_mintimeout=400;
    for name in pi codex claude-code; do
      mkdir "$1/$name"
      cp "$here/core/runtime/programs/packages/$name"/package*.json "$1/$name/"
      (cd "$1/$name" && npm ci --cache "$1/cache" --ignore-scripts --no-bin-links --no-audit --no-fund --omit=dev)
    done
    case "$(uname -m)" in
      arm64) url=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/darwin-arm/cli_mac_arm64.tar.gz
             hash=3acd4381990493ae9380b7870e76602c85d28abe00c6335b3b09be1aaf12dcbeb784ceddea4d2ad3c98f2a4b3c7eefccf0e880c9235a5aeec7b89ab643630ec0 ;;
      x86_64) url=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/darwin-x64/cli_mac_x64.tar.gz
              hash=3029e5d36e14069fbdc615321125f59c0007de03c84c79d74c18807f0175c5d7eb78be74d90e2b3149bde07c2ebd683890212dc3bb2ba2234d5dbf84d5a1240c ;;
      *) exit 1 ;;
    esac
    curl -q -fsS --proto "=https" --max-time 300 "$url" -o "$2"
    echo "$hash  $2" |shasum -a 512 -c -
  ' _ "$packages" "$agy"
fi
codex=$(find "$packages/codex/node_modules/@openai" -type f -name codex |head -1)
check install-final node scripts/twin-direction/3.3.mjs "$packages" "$agy"
check programs-final node scripts/twin-direction/3.3-binaries.mjs "$packages" "$agy"
check initialized-final node scripts/twin-direction/3.3-binaries.mjs "$packages" "$agy" codex initialized identity
check ui-final node scripts/twin-direction/3.3-ui.mjs "$packages" "$agy" "$(mktemp -d .audit/twin-direction/3.3/原型.XXXXXXXX)"
check typecheck-final npm run typecheck
check swift-final bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
check modules-final node --test core/test/{acp-adapter,acp-harness,model-router,program-assistants,secretless-sandbox,arch-invariants,security-broker}.test.ts
check bundle-final bash -c '
  set -eu
  export npm_config_offline=false npm_config_registry=https://registry.npmjs.org npm_config_update_notifier=false npm_config_fetch_retries=1 npm_config_fetch_timeout=30000 npm_config_fetch_retry_mintimeout=400;
  dest=$HOME/runtime
  bash clients/supamec-mac/scripts/bundle-core.sh "$dest"
  mkdir -p "$dest/app/scripts/twin-direction" "$dest/app/scripts/connect-reading"
  cp scripts/twin-direction/{3.3,pi-peer,install-lab}.mjs "$dest/app/scripts/twin-direction/"
  cp scripts/connect-reading/core.mjs "$dest/app/scripts/connect-reading/"
  cd "$dest/app"
  PATH="$dest/bin:/usr/bin:/bin"
  export MEC_BUNDLED_CORE=1
  "$dest/bin/node" scripts/twin-direction/3.3.mjs "$@"
' _ "$packages" "$agy"
status=0
check blast-discovery node scripts/connect-reading/check-discovery.mjs || status=1
check blast-subscriptions node scripts/twin-direction/3.1-subscriptions.mjs || status=1
check blast-live node scripts/twin-direction/1.2.mjs || status=1
check interrogate-id node scripts/twin-direction/3.3-codex-home.mjs || status=1
check interrogate-paths node scripts/twin-direction/3.3-paths.mjs || status=1
check interrogate-exec node scripts/twin-direction/3.3-exec.mjs "$codex" || status=1
check interrogate-existing node scripts/twin-direction/3.3-exec.mjs "$codex" initialized || status=1
check interrogate-guard node scripts/twin-direction/3.3-guard.mjs "$packages" "$agy" || status=1
exit "$status"

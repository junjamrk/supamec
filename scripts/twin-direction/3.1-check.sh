#!/bin/bash
set -euo pipefail
check() { bash scripts/twin-direction/run.sh 3.1 "$@" ; }
if [ "$#" -eq 2 ]; then
  pi=$1
  acp=$2
else
  # 只装命令行程序，临时 HOME，无模型，也不执行包的安装脚本。
  deps=$(mktemp -d /tmp/twin-pi-packages.XXXXXXXX)
  check packages bash -c 'set -eu; cd "$HOME"; export npm_config_offline=false npm_config_registry=https://registry.npmjs.org npm_config_update_notifier=false npm_config_fetch_retries=1 npm_config_fetch_timeout=30000 npm_config_fetch_retry_mintimeout=400; npm install --prefix "$1" --no-audit --no-fund --ignore-scripts --omit=dev pi-acp@0.0.36 @earendil-works/pi-coding-agent@1.11.0' _ "$deps"
  pi="$deps/node_modules/.bin/pi"
  acp="$deps/node_modules/.bin/pi-acp"
fi
check live node scripts/twin-direction/3.1.mjs "$pi" "$acp"
check peers node scripts/twin-direction/3.1-subscriptions.mjs
check typecheck-final npm run typecheck
check affected node --test core/test/{acp-adapter,acp-harness,program-assistants,model-router,runtime-sandbox,arch-invariants}.test.ts
check discovery node scripts/connect-reading/check-discovery.mjs
check dock node scripts/connect-reading/check-programs.mjs "$(mktemp -d .audit/twin-direction/3.1/Dock.XXXXXXXX)"
check usage-acp node scripts/connect-reading/check-usage-acp.mjs
check blast node scripts/twin-direction/1.2.mjs
check interrogate node scripts/twin-direction/3.1-guard.mjs

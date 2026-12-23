#!/bin/bash
set -euo pipefail
check() { bash scripts/twin-direction/run.sh 3.2 "$@"; }
if [ "$#" -eq 3 ]; then
  pi=$1
  claude=$2
  codex=$3
else
  deps=$(mktemp -d /tmp/twin-agent-packages.XXXXXXXX)
  check packages bash -c 'set -eu; cd "$HOME"; export npm_config_offline=false npm_config_registry=https://registry.npmjs.org npm_config_update_notifier=false npm_config_fetch_retries=1 npm_config_fetch_timeout=30000 npm_config_fetch_retry_mintimeout=400; npm install --prefix "$1" --no-audit --no-fund --ignore-scripts --omit=dev @earendil-works/pi-coding-agent@1.11.0 @openai/codex@0.179.0 @anthropic-ai/claude-code@2.1.356' _ "$deps"
  pi="$deps/node_modules/.bin/pi"
  claude=$(find "$deps/node_modules/@anthropic-ai" -type f -name claude |head -1)
  codex=$(find "$deps/node_modules/@openai" -type f -name codex |head -1)
fi
check live-final node scripts/twin-direction/3.2.mjs "$pi"
check wires-claude node scripts/twin-direction/3.2-programs.mjs anthropic "$claude" "$pi"
check wires-codex node scripts/twin-direction/3.2-programs.mjs responses "$codex" "$pi"
check only-claude node scripts/twin-direction/3.2-programs.mjs anthropic "$claude" - alone
check only-codex node scripts/twin-direction/3.2-programs.mjs responses "$codex" - alone
check pi-claude node scripts/twin-direction/3.2-programs.mjs anthropic "$claude" "$pi" fallback
check pi-codex node scripts/twin-direction/3.2-programs.mjs responses "$codex" "$pi" fallback
check eval-final node scripts/twin-direction/3.2-eval.mjs "$pi"
check typecheck-final npm run typecheck
check swift-final bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
status=0
check modules-final node --test core/test/{acp-adapter,acp-harness,model-router,program-assistants,secretless-sandbox,arch-invariants,security-broker}.test.ts || status=1
for i in catalog keychain secret-stream codecs discovery; do
  check "blast-$i" node "scripts/connect-reading/check-$i.mjs" || status=1
done
check blast-subscription node scripts/twin-direction/3.1-subscriptions.mjs || status=1
check blast-skills node scripts/session-model/verify-skill-files.mjs || status=1
check budget-final node scripts/twin-direction/3.2-budget.mjs "$pi" || status=1
check transport-final node scripts/twin-direction/3.2-transport.mjs "$pi" || status=1
check invalid-accounting node scripts/twin-direction/3.2-invalid-usage.mjs "$pi" || status=1
check agent-ledger node scripts/twin-direction/3.2-agent-ledger.mjs "$pi" || status=1
check interrogate-keys node scripts/twin-direction/3.2-guard.mjs "$pi" || status=1
check interrogate-questions node scripts/twin-direction/3.2-question.mjs "$codex" || status=1
exit "$status"

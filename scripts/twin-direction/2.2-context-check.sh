#!/bin/bash
set -euo pipefail
check(){ bash scripts/twin-direction/run.sh 2.2/唤醒材料 "$@"; }
check 材料 node scripts/twin-direction/2.2-context.mjs
check 类型核对 npm run typecheck
check 原生核对 bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
check 模块核对 node --test core/test/{account-chats,chat-actions,chat-intake,chat-watch,clue-engine,github-source-erasure,personal-api,shared-matter,unified-ledger-ingress,decision-loop,outbound-gate,anti-pingpong,dynamic-harness,m6-autonomy-dag-workspace,fusion-phase3-drift,autonomy-evidence,migration-042-perception,migrate-reuse,arch-invariants}.test.ts
rc=0
for item in 2.2 2.2-wake 2.2-clue 2.2-time 2.2-ask 1.1 1.1-clue 1.1-guard 1.1-artifact 1.1-artifact-wake 1.2 1.2-guard 1.4-group 2.3 2.3-ambiguity 2.4-live 4.1 4.1-detach 4.1-guard 4.2 4.2-levels 4.2-owner;do
  check "联动-$item" node "scripts/twin-direction/$item.mjs" || rc=1
done
for name in brief ambient-depth artifacts;do
  check "旧-$name" env MEC_TEST_LOOPBACK_PI=1 node "scripts/connect-reading/check-$name.mjs" || rc=1
done
for change in change mute detach;do
  check "在途-$change" node scripts/twin-direction/2.2-context.mjs "--$change" || rc=1
done
exit "$rc"

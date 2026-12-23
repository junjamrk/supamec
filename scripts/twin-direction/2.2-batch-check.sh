#!/bin/bash
set -euo pipefail
check(){ bash scripts/twin-direction/run.sh 2.2/批量核对 "$@"; }
check 已关注群 node scripts/twin-direction/2.2-batch.mjs
check 类型 npm run typecheck
check 原生 bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
check 关联 node --test core/test/{account-chats,chat-actions,chat-intake,chat-watch,clue-engine,github-source-erasure,personal-api,shared-matter,unified-ledger-ingress,decision-loop,outbound-gate,anti-pingpong,dynamic-harness,m6-autonomy-dag-workspace,fusion-phase3-drift,autonomy-evidence,acp-harness,migrate-reuse,arch-invariants}.test.ts
rc=0
for item in 2.2 2.2-wake 2.2-clue 2.2-context 2.2-ask 2.2-time 1.1-artifact 1.1-artifact-wake 1.2-guard 2.3 2.3-ambiguity 2.4-live 4.1-detach 4.2-owner; do
  check "联动-$item" node "scripts/twin-direction/$item.mjs" || rc=1
done
for item in ambient-depth artifacts quality depth-flight;do
  check "旧-$item" env MEC_TEST_LOOPBACK_PI=1 node "scripts/connect-reading/check-$item.mjs" || rc=1
done
check 跨窗 node scripts/twin-direction/2.2-window.mjs --next || rc=1
check 旧群 python3 -B scripts/twin-direction/watch-legacy.py window-references mute-flight mixed mixed-compared || rc=1
for mode in mute detach change;do
  check "在途-$mode" node scripts/twin-direction/2.2-context.mjs "--$mode" || rc=1
done
check 成批 node scripts/twin-direction/2.2-batch.mjs || rc=1
exit "$rc"

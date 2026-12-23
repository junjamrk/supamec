#!/bin/bash
set -euo pipefail
check(){ bash scripts/twin-direction/run.sh 1.1/有效期 "$@"; }
for mode in expire valid restart pause supersede;do
  check "有效期-$mode" node scripts/twin-direction/1.1-expiry.mjs "$mode"
done
check 类型核对 npm run typecheck
check 原生核对 bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
check 关联核对 node --test core/test/{fusion-phase3-claims,fusion-phase3-memory,memory-router,vectorless5-memory,account-chats,chat-actions,chat-intake,chat-watch,clue-engine,personal-api,shared-matter,unified-ledger-ingress,decision-loop,outbound-gate,anti-pingpong,dynamic-harness,m6-autonomy-dag-workspace,fusion-phase3-drift,autonomy-evidence,migrate-reuse,arch-invariants}.test.ts
rc=0
for script in 1.1 1.1-clue 1.1-artifact 1.2 1.2-guard 1.3-recovery 1.4-group 1.5 2.2-batch 2.2-window 2.3 4.2 4.2-levels 4.2-owner; do
  check "联动-$script" node "scripts/twin-direction/$script.mjs" || rc=1
done
check 跨窗 node scripts/twin-direction/2.2-window.mjs --next || rc=1
check 到点 node scripts/twin-direction/1.3.mjs race || rc=1
check 在途 node scripts/twin-direction/1.1-guard.mjs || rc=1
check 移出 node scripts/twin-direction/1.1-artifact.mjs --race || rc=1
check 人物变动 node scripts/twin-direction/2.2-context.mjs --change || rc=1
exit "$rc"

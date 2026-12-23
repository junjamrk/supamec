#!/bin/bash
set -euo pipefail
check(){ bash scripts/twin-direction/run.sh 2.3/分题判断 "$@"; }
check 唤醒对照 env MEC_TEST_LOOPBACK_PI=1 node scripts/twin-direction/2.3-judges.mjs
check 旧分题 python3 -B scripts/twin-direction/watch-legacy.py mixed mixed-compared
check 类型复查 npm run typecheck
check 原生复查 bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
check 关联 node --test core/test/{account-chats,chat-actions,chat-intake,chat-watch,clue-engine,github-source-erasure,personal-api,shared-matter,unified-ledger-ingress,decision-loop,outbound-gate,anti-pingpong,dynamic-harness,m6-autonomy-dag-workspace,fusion-phase3-drift,autonomy-evidence,model-router,acp-harness,arch-invariants}.test.ts
rc=0
for script in quality depth-flight revision-live; do
  check "旧-$script" env MEC_TEST_LOOPBACK_PI=1 node "scripts/connect-reading/check-$script.mjs" || rc=1
done
for item in 2.3 2.3-reschedule 2.3-edit 2.3-guard 2.3-ambiguity 4.1 4.2;do
  check "核对-$item" node "scripts/twin-direction/$item.mjs" || rc=1
done
check 在途撤权 node scripts/twin-direction/2.2-context.mjs --mute || rc=1
check 再次分题 env MEC_TEST_LOOPBACK_PI=1 node scripts/twin-direction/2.3-judges.mjs || rc=1
exit "$rc"

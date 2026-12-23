#!/bin/bash
set -euo pipefail
check(){ bash scripts/twin-direction/run.sh 2.2/窗口 "$@"; }
check 积压 node scripts/twin-direction/2.2-window.mjs
check 跨窗 node scripts/twin-direction/2.2-window.mjs --next
check 类型 npm run typecheck
check 构建 bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
check 关联 node --test core/test/{account-chats,chat-actions,chat-intake,chat-watch,clue-engine,github-source-erasure,personal-api,shared-matter,unified-ledger-ingress,decision-loop,outbound-gate,anti-pingpong,dynamic-harness,m6-autonomy-dag-workspace,fusion-phase3-drift,autonomy-evidence,acp-harness,migrate-reuse,arch-invariants}.test.ts
rc=0
for item in 2.2-wake 2.2-clue 2.2-ask 2.2-time 2.3 1.2 2.2-context 4.2;do
  check "联动-$item" node "scripts/twin-direction/$item.mjs" || rc=1
done
check 旧归档 env MEC_TEST_LOOPBACK_PI=1 node scripts/connect-reading/check-history-native.mjs || rc=1
check 旧窗口 python3 -B scripts/twin-direction/watch-legacy.py || rc=1
check 千条 node scripts/twin-direction/2.2.mjs || rc=1
check 撤权 node scripts/twin-direction/2.2-context.mjs --detach || rc=1
exit "$rc"

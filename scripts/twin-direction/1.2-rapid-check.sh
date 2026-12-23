#!/bin/bash
set -euo pipefail
pi=${1:?请传入临时目录中已安装的 Pi 入口}
check(){ bash scripts/twin-direction/run.sh 1.2/连续回复 "$@"; }
check 连续回复 node scripts/twin-direction/1.2-rapid.mjs
check 授权到回复 node scripts/twin-direction/3.2-to-reply.mjs "$pi"
check 类型 npm run typecheck
check 原生 bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
check 关联 node --test core/test/{account-chats,chat-actions,chat-intake,chat-watch,clue-engine,github-source-erasure,personal-api,shared-matter,unified-ledger-ingress,decision-loop,outbound-gate,anti-pingpong,dynamic-harness,m6-autonomy-dag-workspace,fusion-phase3-drift,autonomy-evidence,fusion-phase3-claims,model-router,send-mode-redlines,arch-invariants}.test.ts
rc=0
for name in slack workreply; do
  check "来源-$name" node "scripts/session-model/verify-$name.mjs" || rc=1
done
for name in 1.1 1.2 1.2-guard 1.3-recovery 1.4-race 1.5 2.3 2.3-guard 3.1-subscriptions 4.2 4.2-links;do
  check "联动-$name" node "scripts/twin-direction/$name.mjs" || rc=1
done
for mode in mute level reply label memory;do
  check "再核-$mode" node scripts/twin-direction/1.2-rapid.mjs "$mode" || rc=1
done
check 再核计时 node scripts/twin-direction/1.3.mjs race || rc=1
check 再核授权 node scripts/twin-direction/3.2-to-reply.mjs "$pi" || rc=1
exit "$rc"

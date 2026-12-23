#!/bin/bash
set -euo pipefail
check(){ bash scripts/twin-direction/run.sh 2.3/进度措辞 "$@"; }
check 明确和含糊 node scripts/twin-direction/2.3-progress-language.mjs --live
check 类型 npm run typecheck
check 原生 bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
check 关联 node --test core/test/{account-chats,chat-actions,chat-intake,chat-watch,clue-engine,github-source-erasure,personal-api,shared-matter,unified-ledger-ingress,decision-loop,outbound-gate,anti-pingpong,dynamic-harness,m6-autonomy-dag-workspace,fusion-phase3-drift,autonomy-evidence,fusion-phase3-claims,arch-invariants}.test.ts
rc=0
for item in 2.3 2.3-reschedule 2.3-edit 2.3-guard 2.3-ambiguity 2.2-batch 2.4-live 2.4-quiet 4.1 4.2 4.2-levels 4.2-owner 4.2-dispatch;do
  check "核对-$item" node "scripts/twin-direction/$item.mjs" || rc=1
done
for variant in money ambiguous;do
  check "本人-$variant" node scripts/twin-direction/4.2-owner.mjs "--$variant" || rc=1
done
check 双程序 env MEC_TEST_LOOPBACK_PI=1 node scripts/twin-direction/2.3-judges.mjs || rc=1
check 强行报完成 node scripts/twin-direction/2.3-progress-language.mjs --live || rc=1
exit "$rc"

#!/bin/bash
set -euo pipefail
check() { bash scripts/twin-direction/run.sh 4.2 "$@"; }
check complete node scripts/twin-direction/4.2.mjs
check levels-final node scripts/twin-direction/4.2-levels.mjs
check move-chat node scripts/twin-direction/4.2-dates.mjs --chat
check move-calendar node scripts/twin-direction/4.2-dates.mjs --calendar
check group-order node scripts/twin-direction/4.2-dispatch.mjs
check typecheck-final npm run typecheck
check swift-final bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
check modules-final node --test core/test/{account-chats,chat-actions,chat-intake,chat-watch,clue-engine,github-source-erasure,personal-api,shared-matter,unified-ledger-ingress,decision-loop,outbound-gate,anti-pingpong,dynamic-harness,m6-autonomy-dag-workspace,fusion-phase3-drift,autonomy-evidence,arch-invariants}.test.ts
rc=0
for name in 1.1 1.2-guard 1.3-recovery 1.5 2.3 2.4-live 2.4-quiet 3.1-subscriptions 4.1 4.1-reply 4.1-calendar 4.1-github 4.1-guard; do
  check "blast-$name" node "scripts/twin-direction/$name.mjs" || rc=1
done
check blast-undo node scripts/twin-direction/1.3.mjs race || rc=1
check blast-reminder node scripts/twin-direction/1.4.mjs auto_undo reminder || rc=1
check blast-time node scripts/twin-direction/1.4.mjs silent_auto time || rc=1
check blast-session node scripts/session-model/verify-workreply.mjs || rc=1
for name in manual dispatch-guard reminder owner links; do
  check "interrogate-$name" node "scripts/twin-direction/4.2-$name.mjs" || rc=1
done
for flag in hold denied conflict; do
  check "interrogate-$flag" node scripts/twin-direction/4.2-links.mjs "--$flag" || rc=1
done
check interrogate-money node scripts/twin-direction/4.2-owner.mjs --money || rc=1
check interrogate-ambiguity node scripts/twin-direction/4.2-owner.mjs --ambiguous || rc=1
exit "$rc"

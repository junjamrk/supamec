#!/bin/bash
set -euo pipefail
check(){ bash scripts/twin-direction/run.sh 1.4/授权时刻 "$@"; }
rc=0
jobs=()
start(){ check "$@" & jobs+=("$!"); }
collect(){ for task in "${jobs[@]}";do wait "$task" || rc=1;done; jobs=(); }
for mode in label pin same before regrant keep level unmute; do
  start "核对-$mode" node scripts/twin-direction/1.4-permissions.mjs "$mode"
done
collect
check 旧库升级 node scripts/twin-direction/1.5-guard.mjs
check 类型 npm run typecheck
check 原生 bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
check 关联 node --test core/test/{account-chats,chat-actions,chat-intake,chat-watch,clue-engine,github-source-erasure,personal-api,shared-matter,unified-ledger-ingress,decision-loop,outbound-gate,anti-pingpong,dynamic-harness,m6-autonomy-dag-workspace,fusion-phase3-drift,autonomy-evidence,migrate-reuse,send-mode-redlines,arch-invariants}.test.ts
for item in 1.1 1.2 1.2-guard 1.3-recovery 1.5 1.5-guard 2.2-wake 2.3 4.2 4.2-owner; do
  check "联动-$item" node "scripts/twin-direction/$item.mjs" || rc=1
done
check 原会话 node scripts/session-model/verify.mjs || rc=1
check 原等级 node scripts/connect-reading/check-draft-ceiling.mjs || rc=1
check 原深度 node scripts/connect-reading/check-depth-unit.mjs || rc=1
for mode in label level unmute;do
  start "重启-$mode" node scripts/twin-direction/1.4-permissions.mjs "$mode" --restart
done
start 答复取消 node scripts/twin-direction/1.4-race.mjs
start 后件提醒 node scripts/twin-direction/4.2-reminder.mjs
collect
for mode in send mute label memory; do
  check "连续-$mode" node scripts/twin-direction/1.2-rapid.mjs "$mode" || rc=1
done
exit "$rc"

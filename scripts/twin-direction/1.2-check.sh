#!/bin/bash
set -euo pipefail
check(){ bash scripts/twin-direction/run.sh 1.2/口语 "$@"; }
status=0
jobs=()
start(){ check "$@" & jobs+=("$!"); }
collect(){ for task in "${jobs[@]}";do wait "$task" || status=1;done; jobs=(); }
check 分级 node scripts/twin-direction/1.2.mjs
check 文本 node scripts/twin-direction/1.2-redline.mjs --live
check 判断 node scripts/twin-direction/1.2-risk-signal.mjs
check 类型复查 npm run typecheck
check 原生复查 bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
check 模块复查 node --test core/test/{account-chats,chat-actions,chat-intake,chat-watch,unified-ledger-ingress,decision-loop,outbound-gate,send-mode-redlines,anti-pingpong,autonomy-evidence,m6-autonomy-dag-workspace,model-router,program-assistants,arch-invariants}.test.ts
for mode in screen hidden restart;do start "实秒-$mode" node scripts/twin-direction/1.3.mjs "$mode";done
start 主动时间 node scripts/twin-direction/1.4.mjs silent_auto time
start 主动询问 node scripts/twin-direction/1.4.mjs auto_undo reminder
for item in 1.1 1.1-clue 1.1-guard 1.5 2.3 4.2 4.2-levels 4.2-reminder; do
  check "联动-$item" node "scripts/twin-direction/$item.mjs" || status=1
done
collect
for mode in cancel boundary race;do start "到期-$mode" node scripts/twin-direction/1.3.mjs "$mode";done
start 到期复核 node scripts/twin-direction/1.3-guard.mjs
start 改口 node scripts/twin-direction/1.4.mjs auto_undo reminder cancel
start 原红线 node scripts/twin-direction/1.2-guard.mjs
collect
for risk in first money commitment secret suggested; do start "主动-$risk" node scripts/twin-direction/1.4-guard.mjs "$risk"; done
collect
exit "$status"

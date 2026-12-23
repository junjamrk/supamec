#!/bin/bash
# 每种授权单独启动临时实例。每组收齐退出码后再进入下一组。
set -euo pipefail
check(){ bash scripts/twin-direction/run.sh 1.4 "$@"; }
rc=0
jobs=()
start(){ check "$@" & jobs+=("$!"); }
collect(){ for task in "${jobs[@]}";do wait "$task" || rc=1;done; jobs=(); }
for level in auto_undo silent_auto;do
  for kind in wait time;do
    start "开口-$level-$kind" node scripts/twin-direction/1.4.mjs "$level" "$kind"
  done
done
collect
check 类型复查 npm run typecheck
check 原生复查 bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
check 关联复查 node --test core/test/{account-chats,chat-actions,chat-intake,chat-watch,clue-engine,github-source-erasure,personal-api,shared-matter,unified-ledger-ingress,decision-loop,outbound-gate,anti-pingpong,dynamic-harness,m6-autonomy-dag-workspace,fusion-phase3-drift,autonomy-evidence,arch-invariants}.test.ts
start 小群 node scripts/twin-direction/1.4-group.mjs
start 待发取消 node scripts/twin-direction/1.4.mjs auto_undo wait cancel
start 未授权 node scripts/twin-direction/1.4.mjs ask time quiet
start 仍在拟稿 node scripts/twin-direction/1.4-race.mjs
collect
for scenario in first money commitment secret suggested;do
  start "风险-$scenario" node scripts/twin-direction/1.4-guard.mjs "$scenario"
done
collect
check 后件提醒 node scripts/twin-direction/4.2-reminder.mjs || rc=1
exit "$rc"

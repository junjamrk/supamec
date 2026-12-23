#!/bin/bash
set -euo pipefail
pi=${1:?请传入测试用的 Pi 入口}
check(){ bash scripts/twin-direction/run.sh 1.2/明确答应 "$@"; }
rc=0
jobs=()
start(){ check "$@" & jobs+=("$!"); }
collect(){ if [ "${#jobs[@]}" -eq 0 ];then return 0;fi; for task in "${jobs[@]}";do wait "$task" || rc=1;done; jobs=(); }
start 承诺双向 node scripts/twin-direction/1.2-consent.mjs --live
start 限制静默 node scripts/twin-direction/1.2-private.mjs silent_auto
start 限制撤回 node scripts/twin-direction/1.2-private.mjs auto_undo
start 明确批准 node scripts/twin-direction/1.2-protected.mjs
collect
check 类型 npm run typecheck
check 原生 bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
check 关联 node --test core/test/{account-chats,chat-actions,chat-intake,chat-watch,clue-engine,github-source-erasure,personal-api,shared-matter,unified-ledger-ingress,decision-loop,outbound-gate,anti-pingpong,dynamic-harness,m6-autonomy-dag-workspace,fusion-phase3-drift,autonomy-evidence,send-mode-redlines,migrate-reuse,fusion-phase3-claims,arch-invariants}.test.ts
for item in 1.1 1.1-guard 1.1-clue 1.1-artifact 1.2 1.2-guard 1.2-risk-signal 1.3-recovery 2.2-context 2.3-edit 4.2 4.2-dispatch-guard;do
  start "联动-$item" node "scripts/twin-direction/$item.mjs"
  if [ "${#jobs[@]}" -ge 3 ];then collect;fi
done
collect
for item in slack workreply audience;do start "来源-$item" node "scripts/session-model/verify-$item.mjs";done
collect
check 原风险 node scripts/twin-direction/1.2-redline.mjs --live || rc=1
check 接入到回环 node scripts/twin-direction/3.2-to-reply.mjs "$pi" || rc=1
for risk in first money commitment secret suggested;do start "追问-$risk" node scripts/twin-direction/1.4-guard.mjs "$risk";done
collect
check 改级 node scripts/twin-direction/1.4-permissions.mjs regrant || rc=1
check 等待付款 node scripts/twin-direction/4.2-owner.mjs --money || rc=1
check 复核回执 node scripts/twin-direction/1.2-protected.mjs || rc=1
exit "$rc"

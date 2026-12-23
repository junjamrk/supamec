#!/bin/bash
set -euo pipefail
check(){ bash scripts/twin-direction/run.sh 1.3/恢复 "$@" ; }
check ordered node scripts/twin-direction/1.3-recovery.mjs
check types npm run typecheck
check modules node --test core/test/{outbound-gate,send-mode-redlines,autonomy-evidence,account-chats}.test.ts
pids=()
for mode in hidden screen restart cancel boundary race;do
 check "$mode" node scripts/twin-direction/1.3.mjs "$mode" &
 pids+=("$!")
done
check sweep node scripts/session-model/verify-sweep.mjs &
pids+=("$!")
result=0
for pid in "${pids[@]}";do wait "$pid" || result=1; done
check interrogate node scripts/twin-direction/1.3-guard.mjs
exit "$result"

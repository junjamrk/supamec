#!/bin/bash
set -euo pipefail
check(){ bash scripts/twin-direction/run.sh 1.3/锁定上报 "$@"; }
pids=()
rc=0
for mode in locked restart cancel;do
  check "隔离-$mode" node scripts/twin-direction/1.3-locked.mjs "$mode" &
  pids+=("$!")
done
for pid in "${pids[@]}";do wait "$pid" || rc=1;done
check 类型 npm run typecheck || rc=1
check 原生 bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"' || rc=1
check 关联 node --test core/test/{outbound-gate,send-mode-redlines,autonomy-evidence,account-chats,attention-microbatch,arch-invariants}.test.ts || rc=1
check 恢复 node scripts/twin-direction/1.3-recovery.mjs || rc=1
check 清扫 node scripts/session-model/verify-sweep.mjs || rc=1
check 并发 node scripts/twin-direction/1.3.mjs race || rc=1
check 降级 node scripts/twin-direction/1.3-guard.mjs || rc=1
exit "$rc"

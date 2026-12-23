#!/bin/bash
set -euo pipefail
check(){ bash scripts/twin-direction/run.sh 1.1/跨应用 "$@"; }
check 本人 node scripts/twin-direction/1.1.mjs
check 聊天 node scripts/twin-direction/1.1-clue.mjs
check 同框 node scripts/twin-direction/1.1-artifact.mjs
check 未办 node scripts/twin-direction/1.1-artifact-wake.mjs
check 查询 node scripts/twin-direction/1.1-artifact-wake.mjs --plan
check 类型核对 npm run typecheck
check 原生核对 bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
check 模块核对 node --test core/test/{account-chats,chat-actions,chat-intake,chat-watch,clue-engine,github-source-erasure,personal-api,shared-matter,unified-ledger-ingress,decision-loop,outbound-gate,anti-pingpong,dynamic-harness,m6-autonomy-dag-workspace,fusion-phase3-drift,autonomy-evidence,migration-042-perception,migrate-reuse,arch-invariants}.test.ts
rc=0
for name in 1.2 1.5 2.2 2.2-wake 2.2-clue 2.2-time 2.2-ask 2.3 4.1 4.1-wake 4.1-detach 4.2 4.2-owner; do
  check "联动-$name" node "scripts/twin-direction/$name.mjs" || rc=1
done
check 联动-来源 env MEC_TEST_LOOPBACK_PI=1 node scripts/connect-reading/check-artifacts.mjs || rc=1
check 主动风险 node scripts/twin-direction/1.4-group.mjs || rc=1
check 在途事实 node scripts/twin-direction/1.1-guard.mjs || rc=1
check 在途移出核对 node scripts/twin-direction/1.1-artifact.mjs --race || rc=1
exit "$rc"

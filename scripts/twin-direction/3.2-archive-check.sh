#!/bin/bash
set -euo pipefail
check(){ bash scripts/twin-direction/run.sh 3.2/归档余额 "$@"; }
check 余额 node scripts/twin-direction/3.2-history.mjs
check 无原生评分 node scripts/twin-direction/3.2-decisions.mjs
check 类型 npm run typecheck
check 原生 bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
check 关联 node --test core/test/{acp-adapter,acp-harness,model-router,program-assistants,secretless-sandbox,arch-invariants,security-broker}.test.ts
check 接口计量 env MEC_TEST_LOOPBACK_PI=1 node scripts/connect-reading/check-pricing.mjs
check 部分预留 env MEC_TEST_LOOPBACK_PI=1 node scripts/connect-reading/check-reservations.mjs
check 超限 env MEC_TEST_LOOPBACK_PI=1 node scripts/connect-reading/check-excess.mjs
check 授权 node scripts/twin-direction/2.2-context.mjs --detach
check 分题 env MEC_TEST_LOOPBACK_PI=1 node scripts/twin-direction/2.3-judges.mjs

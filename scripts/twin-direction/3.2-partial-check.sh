#!/bin/bash
set -euo pipefail
pi=${1:?传入临时主目录中的 Pi 程序绝对路径}
check(){ bash scripts/twin-direction/run.sh 3.2/分项计量 "$@"; }
check 原生核对 bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
check 提供方分项 node scripts/twin-direction/3.2-partial.mjs "$pi"
check 费率核对 env MEC_TEST_LOOPBACK_PI=1 node scripts/connect-reading/check-pricing.mjs
check 价格与授权 node scripts/twin-direction/3.2-reprice.mjs "$pi"
check 类型核对 npm run typecheck
check 模块核对 node --test core/test/{acp-adapter,acp-harness,model-router,program-assistants,secretless-sandbox,arch-invariants,security-broker}.test.ts
rc=0
for name in connections excess reservations depth-flight; do
  check "兼容-$name" env MEC_TEST_LOOPBACK_PI=1 node "scripts/connect-reading/check-$name.mjs" || rc=1
done
for name in 3.2 3.2-estimate 3.2-estimate-sub 3.2-budget 3.2-transport 3.2-eval 3.2-guard;do
  check "联动-$name" node "scripts/twin-direction/$name.mjs" "$pi" || rc=1
done
check 订阅 node scripts/twin-direction/3.1-guard.mjs || rc=1
check 计数校验 node scripts/twin-direction/3.2-partial-guard.mjs || rc=1
exit "$rc"

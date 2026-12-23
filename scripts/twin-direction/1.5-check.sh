#!/bin/bash
set -euo pipefail
check(){ bash scripts/twin-direction/run.sh 1.5 "$@"; }
check 标记复验 node scripts/twin-direction/1.5.mjs
check 倒计时复验 node scripts/twin-direction/1.5.mjs pending
check 界面复验 node scripts/twin-direction/1.5-ui.mjs "$(mktemp -d .audit/twin-direction/1.5/界面.XXXXXXXX)"
check 类型复查 npm run typecheck
check 原生复查 bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
check 关联复查 node --test core/test/{outbound-gate,send-mode-redlines,account-chats,chat-actions,chat-intake,arch-invariants}.test.ts
check 保护 node scripts/twin-direction/1.5-guard.mjs
check 写入失败 node scripts/twin-direction/1.5-failure.mjs
check 限速中关闭 node scripts/twin-direction/1.2-rapid.mjs label

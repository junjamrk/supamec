#!/bin/bash
set -euo pipefail
check() { bash scripts/twin-direction/run.sh 4.1 "$@"; }
check ledger-final node scripts/twin-direction/4.1.mjs
check slack-reply node scripts/twin-direction/4.1-reply.mjs
check calendar-final node scripts/twin-direction/4.1-calendar.mjs
check github-final node scripts/twin-direction/4.1-github.mjs
check typecheck-final npm run typecheck
check swift-final bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
check modules-final node --test core/test/{account-chats,chat-actions,chat-intake,chat-watch,clue-engine,github-source-erasure,personal-api,shared-matter,unified-ledger-ingress,decision-loop,arch-invariants}.test.ts
rc=0
for name in 1.1-clue 1.2 2.2-clue 2.3 2.3-fixture 2.3-ambiguity 3.1-subscriptions; do
  check "blast-$name" node "scripts/twin-direction/$name.mjs" || rc=1
done
check blast-old-github env MEC_TEST_LOOPBACK_PI=1 node scripts/connect-reading/check-artifacts.mjs || rc=1
for name in detach wake guard; do
  check "interrogate-$name" node "scripts/twin-direction/4.1-$name.mjs" || rc=1
done
exit "$rc"

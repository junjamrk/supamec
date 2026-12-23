#!/bin/bash
set -euo pipefail
check() { bash scripts/twin-direction/run.sh 2.4/阶段复核 "$@" ; }
check modules node --test core/test/{account-chats,chat-actions,chat-intake,chat-watch,unified-ledger-ingress,attention-microbatch,migration-042-perception}.test.ts
check benchmark node scripts/twin-direction/2.1-guard.mjs
check thousand node scripts/twin-direction/2.2.mjs
check ask node scripts/twin-direction/2.2-ask.mjs
check ledger node scripts/twin-direction/2.3.mjs
check alerts node scripts/twin-direction/2.4-scan.mjs
check frequency node scripts/twin-direction/2.4-behavior.mjs
check blast node scripts/twin-direction/2.2-clue.mjs
check ambiguity node scripts/twin-direction/2.3-ambiguity.mjs
check interrogate node scripts/twin-direction/2.4-boundary.mjs

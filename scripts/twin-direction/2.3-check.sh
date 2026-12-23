#!/bin/bash
set -euo pipefail
check() { bash scripts/twin-direction/run.sh 2.3 "$@" ; }
check ledger node scripts/twin-direction/2.3.mjs
check roles node scripts/twin-direction/2.3-guard.mjs
check paired-final node scripts/twin-direction/2.3-reschedule.mjs
check typecheck-final npm run typecheck
status=0
check modules-final node --test core/test/{account-chats,chat-actions,chat-intake,chat-watch,unified-ledger-ingress,decision-loop,chief-proactivity,acp-harness,outbound-gate}.test.ts || status=1
check blast node scripts/connect-reading/check-revision-live.mjs || status=1
check blast-usage node scripts/connect-reading/check-programs.mjs "$(mktemp -d .audit/twin-direction/2.3/Dock.XXXXXXXX)" || status=1
check correction node scripts/twin-direction/2.3-edit.mjs || status=1
check interrogate node scripts/twin-direction/2.3-ambiguity.mjs || status=1
check guard-auto node scripts/twin-direction/1.2-guard.mjs || status=1
exit "$status"

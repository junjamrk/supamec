#!/bin/bash
set -euo pipefail
check() { bash scripts/twin-direction/run.sh 2.2 "$@" ; }
check thousand node scripts/twin-direction/2.2.mjs
check rules node scripts/twin-direction/2.2-wake.mjs
check cross node scripts/twin-direction/2.2-clue.mjs
check times node scripts/twin-direction/2.2-time.mjs
check demand node scripts/twin-direction/2.2-ask.mjs
check typecheck npm run typecheck
status=0
check modules node --test core/test/{account-chats,chat-actions,chat-intake,chat-watch,chief-proactivity,acp-harness,migration-042-perception,migrate-reuse}.test.ts || status=1
check blast node scripts/connect-reading/check-brief.mjs || status=1
check ambient-scope env MEC_TEST_LOOPBACK_PI=1 node scripts/connect-reading/check-ambient-depth.mjs || status=1
check interrogate node scripts/twin-direction/1.2-guard.mjs || status=1
check interrogate-group node scripts/twin-direction/1.4-group.mjs || status=1
exit "$status"

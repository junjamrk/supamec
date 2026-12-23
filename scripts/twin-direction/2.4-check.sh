#!/bin/bash
set -euo pipefail
check() { bash scripts/twin-direction/run.sh 2.4 "$@" ; }
check fresh-final node scripts/twin-direction/2.4-scan.mjs
check live-final node scripts/twin-direction/2.4-live.mjs &
live=$!
check quiet-final node scripts/twin-direction/2.4-quiet.mjs &
quiet=$!
check behavior-final node scripts/twin-direction/2.4-behavior.mjs
check preference-final node scripts/twin-direction/2.4-preference.mjs
wait "$quiet"
wait "$live"
check typecheck-final npm run typecheck
status=0
check modules-final node --test core/test/{attention-microbatch,chat-watch,chief-proactivity,m9-streaming-voice-proactivity,r5-proactivity-sandbox,account-chats,chat-intake,decision-loop,m8-wrrf-evolution}.test.ts || status=1
check blast node scripts/session-model/verify-attention.mjs || status=1
check replay-progress node scripts/twin-direction/2.3.mjs
check interrogate node scripts/twin-direction/2.4-boundary.mjs
exit "$status"

#!/bin/bash
set -eu
cd "$(dirname "$0")/../.."
isolated() { bash scripts/gap-fixes/G1-isolate.sh node "$@"; }
for check in G3 G3-scope G3-recovery; do
  isolated "scripts/gap-fixes/$check.mjs"
done
isolated --test --test-reporter=spec --test-name-pattern='ContextAssembler|R3/R4 Chief|XML in conflicting claims|private core memory|M7 Chief & Proactivity|Chief-as-Root|ChiefTurnContinuation' core/test/{r3-r4-kernel,chief-proactivity,lcm-wakeup-unified}.test.ts
for file in fusion-phase4-chief gate2-shard2-regressions eval-gold-synthetic durable-agent-loop vectorless5-memory memory-router m1-paths-migrations-ports arch-invariants; do
  isolated --test --test-reporter=spec "core/test/$file.test.ts"
done
isolated scripts/connect-reading/check-owner-choice.mjs
for key in focus note-clearance main untrusted replyscope scope-guard acp; do
  isolated "scripts/session-model/verify-$key.mjs"
done

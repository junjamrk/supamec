---
name: clue-frame-dispatch
description: Inspect clue frames, wait/order/conflict lines, and readiness before delegating matters onto the Dynamic Harness DAG scheduler.
allowed-tools: list_obligations inspect_clue_frames list_agent_specs invoke_subagent wait harness_board create_draft
---

# Clue Frame & DAG Task Dispatch Playbook

## Line Semantics
- **`wait` line (`A -> B`)**: Hard prerequisite. `B` (`canStart: false`) must not start or send external messages until `A` is verified complete.
- **`order` line (`A -> B`)**: Execution ordering within a clue frame. When dispatched together onto Harness, `B` automatically depends on `A` in the task DAG and starts once `A` completes and passes `HOST_FACTS`.
- **`conflict` line (`A <-> B`)**: Contradictory timing, commitment, or resource claims requiring owner resolution before delegating or auto-sending.

## Standard Procedure
1. Call `inspect_clue_frames` or `list_obligations` to read active clue frames, `canStart` readiness, and `pausedBecause` hold reasons.
2. Never dispatch or draft external commitments on cards blocked by unresolved `conflict` lines or external unverified `wait` lines—surface the hold reason to the owner.
3. For ready multi-card clue frames, delegate tasks with explicit `dependsOn` edges matching `wait` and `order` lines so the Harness DAG scheduler unlocks downstream tasks automatically upon `HOST_FACTS` verification.

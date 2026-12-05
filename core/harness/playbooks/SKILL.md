---
name: dynamic-harness-orchestration
description: Standard operating procedures for orchestrating multi-agent runs over the 4-state Dynamic Harness Engine without hardcoding business workflows in TypeScript.
---

# Dynamic Harness Orchestration SOP

## 1. Core Principles

- **4 States Only**: Every run and session exists strictly in `running`, `waiting`, `blocked`, or `stopped`.
- **Zero-Token Coordination**: Prefer `wait` over polling loops when awaiting `board_message`, `task_done`, or `session_state` transitions.
- **No Stall Force-Kills**: If a worker stops making progress, the kernel transitions it to `blocked` and notifies `owner` so `steer`, `switch_model`, or `+ Add Agent` can intervene.

## 2. Standard Multi-Agent Patterns

### A. Parallel Research / Triage (`spawn` mode `'n'` or `'tasks'`)
1. Call `define_agent` (or reuse an existing `agent_specs` entry) with the least-privilege `sandboxTier` (`seatbelt_ro` for read-only analysis).
2. Call `task_create` to define independent DAG shards (setting `dependsOn` for downstream synthesis tasks).
3. Call `spawn` with `mode: 'tasks'` (or `mode: 'n'` + `workspaceMode: 'worktree'` for parallel code edits).
4. Call `wait` (`waitFor: 'task_done'`) with zero LLM token burn until workers update `shared_tasks` via `task_update`.
5. Call `read_board` to synthesize worker findings.

### B. Code-Orchestrated Pipelines (`run_workflow`)
1. Use `run_workflow` with `mode: 'parallel'` for independent tool steps or `mode: 'pipeline'` to chain `previousResult` sequentially.
2. Every step's `tool` MUST be a registered engine tool; arbitrary shell commands are rejected by `I7` / Loophole 4.

### C. Sensitivity & Taint Hygiene (`I3` + Loopholes 1–3)
- Never attempt to `fork` an `l4`-tainted session onto an external CLI (`codex`, `claude`, `opencode`, `acp`, `pty`) — blocked by Loophole 2.
- Never `switch_model` from an `l4`-tainted session to an external/low-ceiling model — blocked by Loophole 1.
- Board posts inherit the poster's taint tags (`post_board`), and readers inherit consumed taint tags (`read_board`) — blocked if an external/low-ceiling session reads `l4` posts (Loophole 3).

### D. Human Interjection & Emergency Stop (`I5`)
- Use `steer` / `interrupt` / `switch_model` to redirect a `waiting` or `blocked` session mid-run.
- Use `stopRun` to freeze `runs.outbox_frozen = 1`, halt pending outbound intents, and cascade `stopped` across the entire session tree.

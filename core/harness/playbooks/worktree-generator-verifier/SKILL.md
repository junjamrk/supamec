---
name: worktree-generator-verifier
description: Execute code or artifact edits inside isolated Git worktrees using writable assistants, followed by an independent HOST_FACTS verifier.
allowed-tools: list_agent_specs invoke_subagent send_message run_workflow wait harness_board harness_control
---

# Isolated Worktree Generator + Independent Verifier Playbook

## Core Invariants
- **Lead Agent Stays Clean**: Even when Chief runs in `read_only` mode, Chief may delegate code/file mutations to any owner-configured writable assistant (`workspacePermission: 'write' | 'auto_edit'`).
- **Strict Worktree Isolation**: Writable assistants ALWAYS execute in an isolated Git worktree (`workspace: 'worktree'`) managed by `WorktreeManager`—never mutating the user's primary checkout directly.
- **Independent Verification (`HOST_FACTS`)**: A generator session can NEVER verify its own deliverable (`verifierSessionId !== claimedBySessionId`).

## Standard Procedure
1. Call `list_agent_specs` to pick a coding/generator assistant (e.g., Codex, Claude Code, or an internal writable engineer) and a separate verifier assistant.
2. Spawn the generator via `invoke_subagent` with `workspace: 'worktree'` and a concrete acceptance checklist (files owned, tests to pass).
3. If the generator needs follow-up fixes, reuse its `sessionId` via `send_message` in the **same worktree** rather than cold-spawning a new worktree.
4. Dispatch an independent verifier (`readOnly: true`) to inspect the host-collected `diff` and `test_run` `HOST_FACTS` receipts before reporting completion.

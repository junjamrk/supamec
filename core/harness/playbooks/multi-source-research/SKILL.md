---
name: multi-source-research
description: Decompose broad cross-source questions into parallel read-only subagent slices with slow-tail convergence and cited synthesis.
allowed-tools: list_agent_specs invoke_subagent run_workflow wait harness_board query_kb search_events list_obligations
---

# Multi-Source Read-Only Research Playbook

## When to Use
Activate when a question spans **2+ independent evidence domains** (e.g., Knowledge Base + Historical Events + Obligations/Matters + Connected Repositories/Sources) and single-loop sequential lookups would be slow or incomplete.

## Standard Procedure
1. **Check Available Specialists**: Call `list_agent_specs` to see configured assistants and their capability descriptions.
2. **Shard by Evidence Boundary**:
   - Keep simple 1–2 tool lookups inline (never over-spawn).
   - For genuine multi-source investigation, call `run_workflow` (`mode: 'parallel'`) or launch up to 16 concurrent read-only workers (`readOnly: true`, `workspace: 'inherit'`) via `invoke_subagent` (excess workers queue automatically without failing).
3. **Zero-Token Convergence**:
   - Use `wait` (`waitFor: 'board_message'` or `'session_state'`) or `waitForResultMs` rather than polling.
   - Read board findings via `harness_board` (`action: 'read'`), preserving `<<<UNTRUSTED_DATA>>>` boundaries and source citations.
4. **Synthesize with Citations**: Present verified facts, explicitly surface any `[CONFLICTING_CLAIMS]`, and label slow/timed-out sources rather than guessing.

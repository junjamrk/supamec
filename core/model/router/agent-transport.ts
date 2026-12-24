import type { DualNativeExecutionLane } from '../../contracts/plan-to-nine.ts'

/**
 * Dual-native lane selector (A5, §5):
 * - Agent runs (Chief or Worktree helpers) execute on `'warm_acp_cli'` with key injection into
 *   a warm sandboxed native-tool ACP process (`pi`, `claude-code`, or `codex`) via `KeyInjectedAgentAdapter`.
 * - Fast `ModelRouter` turns, real SSE streams, and lightweight typed rubric/reviewer calls (`D1`/`D4`)
 *   execute directly on `'fast_cached_wire_rpc'` (`http-transport.ts` / `wire.ts` + `prompt-cache.ts`).
 *
 * The legacy cold-subprocess + `--no-tools` + single JSON tool-nonce + randomUUID cache-bust
 * transport has been retired cleanly.
 */
export function resolveDualNativeLane(input: {
  readonly mode: 'agent_session' | 'router_turn' | 'structured_rubric' | 'independent_reviewer'
  readonly hasWarmAcpBackend?: boolean
}): DualNativeExecutionLane {
  if (input.mode === 'agent_session' && input.hasWarmAcpBackend !== false) {
    return 'warm_acp_cli'
  }
  return 'fast_cached_wire_rpc'
}

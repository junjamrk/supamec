import { INTERNAL_RUNTIMES } from './schema.ts'
import { extractCanonicalRuntimeId, isExternalCliRuntime } from './runtime-ids.ts'

export interface AgentBinding { runtimeId: string; model: string }

/** What a spec stores when the owner named no agent for it: it runs on whichever agent is theirs by default. */
export const DEFAULT_AGENT = 'default'

/** Shown wherever something would have run and no agent is connected. The clients use the same words for the same state. */
export const NO_AGENT_NOTICE = '还没有连接智能体'

/**
 * True for a stored runtime that is not a program: the default agent, or what older builds wrote when Core ran
 * models itself (`internal`, its aliases, and `provider:<id>`). The agent is then found when the row is used, so
 * nothing stored has to be rewritten.
 */
export function namesNoAgent(runtimeId: string): boolean {
  return runtimeId.startsWith('provider:')
    || (INTERNAL_RUNTIMES.has(extractCanonicalRuntimeId(runtimeId)) && !isExternalCliRuntime(runtimeId))
}

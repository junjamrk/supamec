import { resolveEffectiveMemoryScope } from '../harness/agent-spec.ts'
import { chiefSpecId, isChiefSpec } from '../harness/chief-spec.ts'
import type { AgentSpec, HarnessRun, HarnessSession } from '../harness/schema.ts'
import type { HarnessStore } from '../harness/store/harness-store.ts'
import type { BrainFocus } from '../knowledge/scope.ts'
import type { Store } from '../storage/store.ts'
import { migratedWorktreePath } from '../workspace/worktree-migration.ts'
import { sessionId } from './model.ts'
import { sessionStreams } from './streams.ts'

export function chiefFocus(spec: AgentSpec | null): BrainFocus {
  return {
    sessionId: sessionId({ scenario: 'core', kind: 'superagent', key: ['chief'] }),
    specId: spec?.specId,
  }
}

function worktreeId(session: HarnessSession) {
  const cwd = migratedWorktreePath(session.worktreePath ?? session.cwd)
  return sessionId({ scenario: 'code', kind: 'worktree', key: [session.workspaceMode === 'remote' ? 'remote' : 'local', cwd] })
}

export function streamSessionId(store: Store, owner: string, stream: string, sources?: Parameters<typeof sessionStreams>[2]) {
  const matches = sessionStreams(store, owner, sources).filter(seed => seed.streams.includes(stream))
  return matches.length === 1 && matches[0] ? sessionId(matches[0]) : undefined
}

// A conversation task can run in any directory. Only a worktree dispatch changes its knowledge scope.
export function dispatchSessionId({
  run, session, explicitWorkspace, worktreeSessionId, resolveStreamSession,
}: {
  run: HarnessRun
  session: HarnessSession
  explicitWorkspace: boolean
  worktreeSessionId?: string
  resolveStreamSession?: (owner: string, stream: string) => string | undefined
}) {
  if (session.kind === 'chief' || session.agentSpecId?.startsWith('app.')) return
  if (worktreeSessionId) return explicitWorkspace && worktreeSessionId === worktreeId(session) ? worktreeSessionId : null
  if (!session.parentSessionId && run.originStream) return resolveStreamSession?.(run.owner, run.originStream) ?? null
  if (session.worktreePath || explicitWorkspace) return worktreeId(session)
}

export function productSessionId(store: HarnessStore, session: HarnessSession): string | undefined {
  if (session.kind === 'chief') {
    const run = store.getRun(session.runId)
    return run && session.agentSpecId === chiefSpecId(run.owner) ? chiefFocus(null).sessionId : undefined
  }
  if (session.agentSpecId?.startsWith('app.')) return
  const kind = session.forkMode ? 'session.forked' : 'session.spawned'
  const event = store.latestSessionEvent(session.runId, session.sessionId, kind)
    ?? store.latestSessionEvent(session.runId, session.sessionId, 'session.started')
  const payload = event?.payload
  if (payload && typeof payload === 'object' && 'productSessionId' in payload) {
    return typeof payload.productSessionId === 'string' ? payload.productSessionId : undefined
  }
  if (!session.parentSessionId && store.getRun(session.runId)?.originStream) return
  if (session.worktreePath) return worktreeId(session)
  if (session.parentSessionId) {
    const parent = store.getSession(session.parentSessionId)
    if (parent?.runId === session.runId && parent.depth < session.depth) return productSessionId(store, parent)
    return
  }
  if (session.agentSpecId) {
    return sessionId({ scenario: 'core', kind: 'assistant', key: [session.agentSpecId] })
  }
}

export function sessionMemory(
  store: HarnessStore, binding: { owner: string; runId?: string; sessionId?: string },
) {
  const session = binding.sessionId && store.getSession(binding.sessionId)
  if (!session || binding.runId !== session.runId || session.state === 'stopped') return null
  const run = store.getRun(session.runId)
  if (!run || run.owner !== binding.owner || run.outboxFrozen || run.state === 'stopped') return null
  const spec = store.executionSpec(session)
  if (spec && (spec.owner !== run.owner || spec.specId !== session.agentSpecId || !store.getAgentSpec(spec.specId)?.enabled)) return null
  if (Boolean(spec && isChiefSpec(spec)) !== (session.kind === 'chief')) return null
  const isExternal = session.runtimeId !== 'internal'
  const { scope, projectSlug } = resolveEffectiveMemoryScope(spec?.memoryScope, { isExternal })
  if (scope === 'none' || scope === 'run') return null
  const focus: BrainFocus = { sessionId: productSessionId(store, session), specId: spec?.specId }
  const allowPrivate = scope === 'owner' && session.providerCeiling === 'l4' && session.maxSensitivity === 'l4' && spec?.maxSensitivity === 'l4'
  return { focus, projectSlug, allowPrivate }
}

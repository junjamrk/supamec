import type { HarnessSession } from '../harness/schema.ts'
import { SessionDirectory } from './directory.ts'
import { productSessionId } from './memory.ts'
import { agentSeeds } from './runs.ts'
import { SessionPreferences } from './state.ts'
import type { Store } from '../storage/store.ts'
import type { HarnessFacade } from '../harness/facade.ts'
import type { SessionRecord, SessionSeed } from './model.ts'

export function canDelegate(
  { store, harness }: { store: Store; harness?: HarnessFacade }, owner: string, session: HarnessSession,
): boolean {
  if (!harness || !session.agentSpecId || session.depth || session.parentSessionId || session.abortIntent ||
      session.desiredPermission === 'read_only' || session.appliedPermission === 'read_only' ||
      session.kind === 'helper' || session.role === 'helper' ||
      // A long tool call can be marked blocked by the stall check while its turn is still alive.
      (session.state !== 'running' && !(session.state === 'blocked' &&
        (session.blockedReason === 'policy_approval_required' || harness.isSessionActivelyExecuting(session.sessionId))))) return false
  const spec = harness.store.getAgentSpec(session.agentSpecId)
  if (!spec?.enabled || spec.owner !== owner || spec.workspacePermission === 'read_only') return false
  const id = productSessionId(harness.store, session)
  if (!id) return false
  if (!id.startsWith('code:worktree:')) return id.startsWith('core:assistant:') || session.kind === 'chief'
  const agents = { list: (actor: string) => agentSeeds(store.rawDb, harness, actor, 0) }
  const directory = new SessionDirectory(owner, [agents], new SessionPreferences(store.rawDb))
  return directory.get(id)?.record.foregroundSpecId === session.agentSpecId
}

export async function dispatchTree(
  harness: HarnessFacade,
  record: SessionRecord,
  tree: Extract<SessionSeed, { kind: 'worktree' }>,
  assistant: string,
  request: { prompt: string; requestId?: string; background?: boolean },
) {
  const background = assistant !== record.foregroundSpecId
  if (tree.key[0] !== 'local') return
  const current = tree.runIds.map(id => harness.store.getRun(id))
    .filter(run => run && run.owner === record.owner && run.state !== 'stopped' && !run.outboxFrozen)
  const foreground = current.flatMap(run => run ? harness.store.listSessions({ runId: run.runId }) : [])
    .filter(s => s.state !== 'stopped' && !s.parentSessionId && s.kind !== 'helper' &&
      (s.worktreePath ?? s.cwd) === tree.cwd && s.agentSpecId === record.foregroundSpecId &&
      (!request.background || (s.state === 'running' && s.hasLiveExec && !s.abortIntent)))
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]
  // An older form can still carry a stale child selection after its foreground changed.
  if (background && !foreground && !request.background) return
  const direct = background && !foreground
  const requestId = request.requestId && (request.background
    ? JSON.stringify([record.id, 'background', assistant, request.requestId])
    : record.id + ':' + request.requestId)
  const prior = direct && requestId ? harness.store.getDurableRequest(record.owner, 'harness_spawn', requestId) : null
  const existing = direct ? (prior?.status !== 'failed' ? prior?.runId : null) : foreground?.runId ?? current[0]?.runId
  const runId = existing ?? harness.startRun({
    owner: record.owner, title: tree.title, goal: request.prompt.slice(0, 4000), originRef: record.id,
  }).run.runId
  const result = await harness.spawn({
    runId, source: 'owner_ui', mode: 'single', agentSpecId: assistant, worktreeSessionId: record.id,
    ...(direct && { kind: 'helper' as const }),
    ...(background && foreground && { parentSessionId: foreground.sessionId }),
    workspaceMode: 'inherit', cwd: tree.cwd, prompt: request.prompt,
    autoStart: true, postResultToBoard: true,
    requestId,
  })
  const launched = result.sessions[0]
  if (launched) return { runId: launched.runId, sessionId: launched.sessionId }
}

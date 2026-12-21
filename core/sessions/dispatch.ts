import type { HarnessEngine } from '../harness/engine.ts'
import type { SessionRecord, SessionSeed } from './model.ts'

export async function dispatchTree(
  harness: HarnessEngine,
  record: SessionRecord,
  tree: Extract<SessionSeed, { kind: 'worktree' }>,
  assistant: string,
  request: { prompt: string; requestId?: string },
) {
  const background = assistant !== record.foregroundSpecId
  if (tree.key[0] !== 'local') return
  const current = tree.runIds.map(id => harness.store.getRun(id))
    .filter(run => run && run.owner === record.owner && run.state !== 'stopped' && !run.outboxFrozen)
  const foreground = current.flatMap(run => run ? harness.store.listSessions({ runId: run.runId }) : [])
    .filter(s => s.state !== 'stopped' && !s.parentSessionId && (s.worktreePath ?? s.cwd) === tree.cwd
      && s.agentSpecId === record.foregroundSpecId)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]
  if (background && !foreground) return
  const runId = foreground?.runId ?? current[0]?.runId ?? harness.startRun({
    owner: record.owner, title: tree.title, goal: request.prompt.slice(0, 4000), originRef: record.id,
  }).run.runId
  const result = await harness.spawn({
    runId, source: 'owner_ui', mode: 'single', agentSpecId: assistant, worktreeSessionId: record.id,
    ...(background && foreground && { parentSessionId: foreground.sessionId }),
    workspaceMode: 'inherit', cwd: tree.cwd, prompt: request.prompt,
    autoStart: true, postResultToBoard: true,
    ...(request.requestId && { requestId: record.id + ':' + request.requestId }),
  })
  const launched = result.sessions[0]
  if (launched) return { runId: launched.runId, sessionId: launched.sessionId }
}

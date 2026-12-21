import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, parse, resolve } from 'node:path'
import type { HarnessEngine } from '../harness/engine.ts'
import { isHelperSpec } from '../harness/helper-spec.ts'
import type { AgentSpec, HarnessRun, HarnessSession } from '../harness/schema.ts'
import { specDefinition } from '../harness/store/spec-revisions.ts'
import { sessionId, type SessionRecord } from '../sessions/model.ts'
import type { ScheduledAutomation } from './routine-types.ts'

const digest = (fields: unknown[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex')

function available(run: HarnessRun | null, owner: string) {
  return run?.owner === owner && !run.outboxFrozen && !run.blockedReason &&
    (run.state === 'running' || run.state === 'waiting')
}

function checkTarget(
  harness: HarnessEngine, routine: ScheduledAutomation, target: SessionRecord, spec: AgentSpec, cwd?: string,
) {
  const { runsIn, origin } = routine.plan
  if (target.owner !== routine.owner || (runsIn.kind === 'session' && runsIn.sessionId !== target.id)) {
    throw Error('Invalid automation target')
  }
  if (target.kind === 'app' && origin === 'pack' && runsIn.kind === 'new' && !cwd &&
      target.packId === target.scenario && spec.specId.startsWith('app.' + target.scenario + '.') &&
      spec.runtimeId === 'internal' && spec.memoryScope === 'none' && spec.autonomy === 'observe' &&
      spec.toolsDeny?.includes('*') && spec.tools?.length === 0 && !routine.plan.resultsTo.chat) return
  if (target.kind === 'assistant' && target.specId === spec.specId && cwd === undefined &&
      target.id === sessionId({ scenario: 'core', kind: 'assistant', key: [spec.specId] })) return

  if (target.kind !== 'worktree' || runsIn.kind !== 'session' || origin !== 'owner' ||
      target.foregroundSpecId !== spec.specId || spec.workspaceMode !== 'inherit' ||
      !cwd || !isAbsolute(cwd) || resolve(cwd) !== cwd || parse(cwd).root === cwd ||
      target.id !== sessionId({ scenario: 'code', kind: 'worktree', key: ['local', cwd] }) ||
      realpathSync(cwd) !== cwd || !statSync(cwd).isDirectory()) throw Error('Invalid local worktree')
  const active = target.runIds?.some(runId => {
    const run = harness.store.getRun(runId)
    return available(run, routine.owner)
      && harness.store.listSessions({ runId }).some(s => !s.parentSessionId && s.agentSpecId === spec.specId
        && s.state === 'waiting' && !s.abortIntent && !s.hasLiveExec && !s.blockedReason
        && (s.workspaceMode === 'inherit' || s.workspaceMode === 'worktree')
        && (s.worktreePath ?? s.cwd) === cwd)
  })
  if (!active) throw Error('Worktree no longer available')
}

function checkSession(harness: HarnessEngine, runId: string, session: HarnessSession | null, spec: AgentSpec, cwd?: string) {
  const run = harness.store.getRun(runId)
  const live = harness.store.getAgentSpec(spec.specId)
  if (!available(run, spec.owner) ||
      !session || session.runId !== runId || session.agentSpecId !== spec.specId || session.parentSessionId ||
      session.kind !== 'worker' || session.state !== 'waiting' || session.hasLiveExec || session.abortIntent ||
      session.blockedReason || session.stopRequestedAt != null || session.runtimeId !== spec.runtimeId ||
      session.workspaceMode !== (spec.workspaceMode ?? 'inherit') || session.sandboxTier !== spec.sandboxTier ||
      (session.workspaceMode === 'inherit' && (session.worktreePath ||
        session.cwd !== harness.resolveCwd({ owner: spec.owner, cwd, defaultCwd: spec.defaultCwd }))) ||
      harness.listPendingApprovals(runId).some(a => a.runId === runId || a.sessionId === session.sessionId)) {
    throw Error('Assistant task unavailable, busy or awaiting approval')
  }
  const pin = harness.store.specRevisions.pinned(session.sessionId)
  const latest = harness.store.specRevisions.latest(spec.owner, spec.specId)
  if (!live?.enabled || specDefinition(live) !== specDefinition(spec) || pin?.origin !== 'dispatch' ||
      pin.revision !== latest?.revision || specDefinition(pin.spec) !== specDefinition(spec) ||
      (session.desiredModel && session.desiredModel !== session.model)) {
    throw Error('Assistant permissions changed')
  }
  return session
}

export async function runAssistantTask(
  harness: HarnessEngine,
  routine: ScheduledAutomation,
  target: SessionRecord,
  prompt: string,
  cwd?: string,
) {
  const { owner, plan, agentSpecId, title, routineId, createdAt, lastOccurrenceKey } = routine
  const spec = harness.store.getAgentSpec(agentSpecId)
  if (!spec?.enabled || spec.deletedAt != null || spec.owner !== owner || (target.kind !== 'app' && !isHelperSpec(spec)) || !lastOccurrenceKey) {
    throw Error('Assistant unavailable')
  }
  checkTarget(harness, routine, target, spec, cwd)

  // Directory runIds aggregate unrelated conversations. Only our own durable spawn identifies a continuation.
  const scopedId = plan.runsIn.kind === 'session'
    ? 'run_auto_' + digest([owner, routineId, createdAt, plan.origin, agentSpecId, target.id]) : undefined
  const prior = scopedId && harness.store.getRun(scopedId)
  const runId = prior ? prior.runId : harness.startRun({
    runId: scopedId, owner, title, goal: prompt.slice(0, 4000), originRef: target.id,
  }).run.runId
  const requestId = digest(['automation', owner, routineId, createdAt, agentSpecId, target.id, runId])
  let previous: HarnessSession | undefined
  if (prior) {
    const spawn = harness.store.getDurableRequest(owner, 'harness_spawn', requestId)
    if (!available(prior, owner) || prior.originRef !== target.id || spawn?.runId !== runId) {
      throw Error('Invalid automation continuation')
    }
    if (spawn.status === 'completed' && spawn.sessionId && target.runIds?.includes(runId)) {
      previous = checkSession(harness, runId, harness.store.getSession(spawn.sessionId), spec, cwd)
    } else if (spawn.status !== 'failed' || harness.store.listSessions({ runId }).length) {
      throw Error('Automation launch did not finish')
    }
  }
  const results = () => harness.store.readBoardMessages(runId, {
    topic: 'result', sinceMs: routine.lastRunAt ?? undefined, limit: 500,
  })
  const before = new Set(results().map(msg => msg.msgId))
  const session = previous
    ? await harness.resumeSession(previous.sessionId, { prompt, postResultToBoard: true })
    : (await harness.spawn({
      source: 'system', mode: 'single', runId, agentSpecId, prompt, autoStart: true, requestId,
      postResultToBoard: true, ...(cwd && { cwd, workspaceMode: 'inherit' }),
    })).sessions[0]
  if (!session || session.runId !== runId || session.agentSpecId !== agentSpecId ||
      (previous && session.sessionId !== previous.sessionId)) throw Error('Assistant did not start')
  if (!await harness.waitForSessionIdle(session.sessionId, 300_000)) throw Error('Assistant did not finish in time')
  checkSession(harness, runId, harness.store.getSession(session.sessionId), spec, cwd)
  const reply = results().findLast(msg => msg.fromSessionId === session.sessionId && !msg.toSessionId && !before.has(msg.msgId))
  return reply?.body ?? ''
}

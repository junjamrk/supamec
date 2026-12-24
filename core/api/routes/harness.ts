import { installFailure } from '../../runtime/programs/install.ts'
import { z } from 'zod'
import { harnessAddAgentRequest, harnessApprovalResolveRequest, harnessBoardPostRequest, harnessCreateRunRequest, harnessStopRunRequest } from '../schemas.ts'
import { openEventStream, reply, type RouteResponse } from '../contract.ts'
import {
  createHarnessRun, createHarnessTask, getHarnessRun, listHarnessApprovals, listHarnessBoardMessages, listHarnessRuns, listHarnessTasks,
  provisionProgram, listPrograms, refreshPrograms, setProgramVisibility,
  postHarnessBoardMessage, probeRuntimes, resolveHarnessApproval, spawnHarnessAgent, stopHarnessRun, streamHarnessRunEvents,
  updateHarnessTask, verifyHarnessTask, type HarnessEventFrame,
} from './harness.contract.ts'
import type { DiffService } from '../../harness/diff-service.ts'
import { isExternalCliRuntime } from '../../harness/schema.ts'
import type { HarnessEvent, HarnessRun, HarnessSession, TaskStatus, WorkspaceMode } from '../../harness/schema.ts'
import type { SharedTaskWithVerification } from '../../harness/store/sessions-and-tasks.ts'
import { verifierBindingError } from '../../harness/verifier-binding.ts'
import { COMPUTER_PROVIDERS, getRuntimeCapabilities } from '../../runtime/adapter.ts'
import { canReadSessionText, delegationActor, refuseDispatch } from '../../harness/delegation-guard.ts'
import { canDelegate } from '../../sessions/dispatch.ts'
import { isL4Record } from '../../security/http-csrf.ts'
import {
  ApiError,
  hasSessionToolPermission,
  headerValue,
  readJson,
  readJsonOptional,
  requestActor,
  resolveRequestProvenance,
  respond,
  type ApiRouteContext,
} from '../context.ts'
import { handleHarnessSpecAndSessionRoutes } from './harness-specs.ts'

/** A run's session with its working tree's branch and line counts, when the diff service has them. */
function withWorktree(deps: { diffService?: DiffService }, session: HarnessSession) {
  const summary = deps.diffService?.summary(session)
  return summary ? { ...session, ...summary } : session
}

export type HarnessVerificationBadge = 'verifier_independent' | 'slow_tail_converged'

const SLOW_TAIL_LABEL_RE = /\[慢源超时已收敛:\s*([^\]]+)\]/u

function extractSlowSourceLabel(text: string | null | undefined): string | undefined {
  if (!text) return undefined
  const m = SLOW_TAIL_LABEL_RE.exec(text)
  return m ? `慢源超时已收敛: ${m[1]!.trim()}` : undefined
}

function isIndependentTaskReceipt(
  task: SharedTaskWithVerification,
  lookupTask?: (taskId: string) => SharedTaskWithVerification | null | undefined,
): boolean {
  const rec = task.verificationReceipt
  if (!rec || rec.passed !== true) return false
  const verifierId = typeof rec.verifierSessionId === 'string' ? rec.verifierSessionId.trim() : ''
  if (!verifierId) return false
  if (typeof rec.groundingScore === 'number' && rec.groundingScore < 0.5) return false
  const claimedBy = task.claimedBySessionId?.trim() || ''
  if (!claimedBy || verifierId === claimedBy) return false
  if (lookupTask) {
    for (const depId of task.dependsOn) {
      const dep = lookupTask(depId)
      if (dep?.claimedBySessionId && dep.claimedBySessionId.trim() === verifierId) {
        return false
      }
    }
  }
  return true
}

function enrichHarnessTask<T extends SharedTaskWithVerification>(
  task: T,
  lookupTask?: (taskId: string) => SharedTaskWithVerification | null | undefined,
): T & { verificationBadge?: HarnessVerificationBadge; slowSourceLabel?: string } {
  const slowSourceLabel = extractSlowSourceLabel(task.resultSummary)
  const verificationBadge: HarnessVerificationBadge | undefined = isIndependentTaskReceipt(task, lookupTask)
    ? 'verifier_independent'
    : slowSourceLabel
      ? 'slow_tail_converged'
      : undefined
  return {
    ...task,
    ...(verificationBadge ? { verificationBadge } : {}),
    ...(slowSourceLabel ? { slowSourceLabel } : {}),
  }
}

function enrichHarnessRun(
  run: HarnessRun,
  tasks: readonly SharedTaskWithVerification[],
  events: readonly HarnessEvent[] = [],
): HarnessRun & { verificationBadge?: HarnessVerificationBadge; slowSourceLabel?: string } {
  let slowSourceLabel: string | undefined
  for (const t of tasks) {
    slowSourceLabel = extractSlowSourceLabel(t.resultSummary)
    if (slowSourceLabel) break
  }
  if (!slowSourceLabel) {
    for (const ev of events) {
      const p = ev.payload && typeof ev.payload === 'object' ? (ev.payload as Record<string, unknown>) : null
      const direct = typeof p?.slowSourceLabel === 'string' && p.slowSourceLabel.trim() ? p.slowSourceLabel.trim() : undefined
      slowSourceLabel = direct ?? extractSlowSourceLabel(typeof p?.summary === 'string' ? p.summary : typeof p?.reason === 'string' ? p.reason : undefined)
      if (slowSourceLabel) break
    }
  }
  const byId = new Map(tasks.map((t) => [t.taskId, t]))
  const hasIndependent = tasks.some((t) => isIndependentTaskReceipt(t, (id) => byId.get(id)))
  const verificationBadge: HarnessVerificationBadge | undefined = hasIndependent
    ? 'verifier_independent'
    : slowSourceLabel
      ? 'slow_tail_converged'
      : undefined
  return {
    ...run,
    ...(verificationBadge ? { verificationBadge } : {}),
    ...(slowSourceLabel ? { slowSourceLabel } : {}),
  }
}

export async function handleHarnessRoutes(resource: string, ctx: ApiRouteContext): Promise<boolean> {
  const { req, res, path, url, deps, auth, owner, nowMs } = ctx

  if (resource === 'runtimes') {
    const { programs, programAssistants } = deps.store.context.services
    if (path.length === 5 && path[3] === 'programs' && path[4] === 'install') {
      if (req.method !== 'POST') throw new ApiError(405, 'Method not allowed')
      if (!auth.isOwnerToken || auth.owner !== owner || resolveRequestProvenance(req, auth).untrusted) {
        throw new ApiError(403, 'Owner token required')
      }
      if (!programs || !programAssistants) throw new ApiError(503, 'Program discovery unavailable')
      const parsed = provisionProgram.spec.body.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid program')
      try { await programs.install(parsed.data.id) }
      catch (error) {
        const code = installFailure(error)
        respond(res, 503, { error: code, code })
        return true
      }
      reply(res, provisionProgram, { programs: programAssistants.view() })
      return true
    }
    if (path.length === 4 && path[3] === 'programs') {
      if (!auth.isOwnerToken) throw new ApiError(403, 'Owner token required')
      if (!programs || !programAssistants) throw new ApiError(503, 'Program discovery unavailable')
      switch (req.method) {
        case 'GET':
          reply(res, listPrograms, { programs: programAssistants.view() })
          break
        case 'POST':
          await programs.refresh()
          reply(res, refreshPrograms, { programs: programAssistants.view() })
          break
        case 'PATCH': {
          const parsed = setProgramVisibility.spec.body.safeParse(await readJson(req))
          if (!parsed.success) throw new ApiError(400, 'Invalid program visibility')
          if (!programAssistants.visibility(parsed.data.id, parsed.data.hidden)) throw new ApiError(404, 'No assistant for this program')
          reply(res, setProgramVisibility, { programs: programAssistants.view() })
          break
        }
        default: throw new ApiError(405, 'Method not allowed')
      }
      return true
    }
    if (path.length === 4 && path[3] === 'probe') {
      if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
      const adapters = deps.runtimeRegistry?.list() ?? []
      const probed = deps.runtimeRegistry ? await deps.runtimeRegistry.probeAll({ skipCanary: true }) : {}
      const runtimes: RouteResponse<typeof probeRuntimes>['runtimes'] = {}
      for (const adapter of adapters) {
        runtimes[adapter.id] = {
          ...probed[adapter.id],
          capabilities: getRuntimeCapabilities(adapter),
        }
      }
      const extra = deps.runProbe ? await deps.runProbe() : undefined
      reply(res, probeRuntimes, {
        runtimes,
        providers: COMPUTER_PROVIDERS,
        programs: auth.isOwnerToken ? programAssistants?.view() ?? [] : [],
        ...(extra ? { sandbox: extra } : {}),
      })
      return true
    }
    respond(res, 404, { error: 'Not found' })
    return true
  }

  if (resource !== 'harness') return false

  if (!deps.harness) {
    respond(res, 503, { error: 'Harness engine is not configured on this host' })
    return true
  }

  if (path.length === 4 && path[3] === 'runs') {
    if (req.method === 'GET') {
      if (!hasSessionToolPermission(auth, ['list_runs', 'harness_control', 'read_board', 'wait', 'harness_read'])) {
        respond(res, 403, { error: 'Session token lacks harness read permission', code: 'tool_not_allowed' })
        return true
      }
      const allRuns = deps.harness.store.listRuns({ owner })
      const runs = auth.isOwnerToken
        ? allRuns
        : allRuns.filter(r => r.runId === auth.sessionClaims?.runId)
      const allSessions = runs.flatMap(r => deps.harness!.store.listSessions({ runId: r.runId }))
      const allBoardMessages = runs.flatMap(r => deps.harness!.store.readBoardMessages(r.runId, { limit: 500 }))
      const rawTasksByRun = new Map(runs.map(r => [r.runId, deps.harness!.store.listTasks(r.runId)]))
      const enrichedRuns = runs.map(r => enrichHarnessRun(r, rawTasksByRun.get(r.runId) ?? [], deps.harness!.store.listEvents(r.runId, { limit: 100 })))
      const sharedTasks = runs.flatMap(r => {
        const list = rawTasksByRun.get(r.runId) ?? []
        const byId = new Map(list.map(tk => [tk.taskId, tk]))
        return list.map(tk => enrichHarnessTask(tk, id => byId.get(id)))
      })
      const allSpecs = deps.harness.store.listAgentSpecs(owner)
      const sessions = auth.isOwnerToken ? allSessions : allSessions.filter(s => !isL4Record(s))
      const boardMessages = auth.isOwnerToken ? allBoardMessages : allBoardMessages.filter(m => !isL4Record(m))
      const specs = auth.isOwnerToken ? allSpecs : allSpecs.filter(sp => !isL4Record(sp))
      reply(res, listHarnessRuns, {
        runs: enrichedRuns,
        sessions: sessions.map(s => withWorktree(deps, s)),
        board_messages: boardMessages,
        shared_tasks: sharedTasks,
        tasks: sharedTasks,
        specs,
      })
      return true
    }
    if (req.method === 'POST') {
      if (!auth.isOwnerToken) {
        respond(res, 403, { error: 'Owner token required to create harness runs', code: 'owner_token_required' })
        return true
      }
      const parsed = harnessCreateRunRequest.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid harness run payload')
      if (parsed.data.owner && parsed.data.owner !== owner) {
        throw new ApiError(403, 'Run owner mismatch')
      }
      const started = deps.harness.startRun({
        owner,
        title: parsed.data.title,
        goal: parsed.data.goal ?? '',
        originStream: parsed.data.originStream ?? parsed.data.origin_stream ?? null,
        originRef: parsed.data.originRef ?? parsed.data.origin_ref ?? null,
        maxDepth: parsed.data.maxDepth ?? parsed.data.max_depth,
        maxChildren: parsed.data.maxChildren ?? parsed.data.max_children,
        budgetTokens: parsed.data.budgetTokens ?? parsed.data.budget_tokens,
      })
      reply(res, createHarnessRun, { run: started.run })
      return true
    }
    respond(res, 405, { error: 'Method not allowed' })
    return true
  }

  if (path.length === 5 && path[3] === 'runs' && path[4]) {
    if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
    if (!hasSessionToolPermission(auth, ['list_runs', 'harness_control', 'read_board', 'wait', 'harness_read'])) {
      respond(res, 403, { error: 'Session token lacks harness read permission', code: 'tool_not_allowed' })
      return true
    }
    const run = deps.harness.store.getRun(path[4])
    if (!run || run.owner !== owner) {
      respond(res, 404, { error: 'Harness run not found' })
      return true
    }
    if (!auth.isOwnerToken && auth.sessionClaims?.runId !== run.runId) {
      respond(res, 403, { error: 'Session token runId mismatch', code: 'run_mismatch' })
      return true
    }
    const allSessions = deps.harness.store.listSessions({ runId: run.runId })
    const allBoardMessages = deps.harness.store.readBoardMessages(run.runId, { limit: 500 })
    const rawTasks = deps.harness.store.listTasks(run.runId)
    const runEvents = deps.harness.store.listEvents(run.runId, { limit: 100 })
    const byId = new Map(rawTasks.map(tk => [tk.taskId, tk]))
    const sharedTasks = rawTasks.map(tk => enrichHarnessTask(tk, id => byId.get(id)))
    const sessions = auth.isOwnerToken ? allSessions : allSessions.filter(s => !isL4Record(s))
    const boardMessages = auth.isOwnerToken ? allBoardMessages : allBoardMessages.filter(m => !isL4Record(m))
    reply(res, getHarnessRun, {
      run: enrichHarnessRun(run, rawTasks, runEvents),
      sessions: sessions.map(s => withWorktree(deps, s)),
      board_messages: boardMessages,
      shared_tasks: sharedTasks,
      tasks: sharedTasks,
    })
    return true
  }

  if (path.length === 6 && path[3] === 'runs' && path[4] && path[5] === 'events') {
    if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
    if (!hasSessionToolPermission(auth, ['list_runs', 'harness_control', 'read_board', 'wait', 'harness_read'])) {
      respond(res, 403, { error: 'Session token lacks harness events permission', code: 'tool_not_allowed' })
      return true
    }
    const run = deps.harness.store.getRun(path[4])
    if (!run || run.owner !== owner) {
      respond(res, 404, { error: 'Harness run not found' })
      return true
    }
    if (!auth.isOwnerToken && auth.sessionClaims?.runId !== run.runId) {
      respond(res, 403, { error: 'Session token runId mismatch', code: 'run_mismatch' })
      return true
    }
    const reader = requestActor(deps, auth)
    // Events of a private session often carry no tag of their own, so the session they came from decides.
    const readable = (ev: { sessionId?: string | null }) => {
      if (auth.isOwnerToken) return true
      if (isL4Record(ev)) return false
      const source = ev.sessionId ? deps.harness?.store.getSession(ev.sessionId) : null
      return !source || canReadSessionText(reader, source)
    }
    const rawLastId = headerValue(req.headers['last-event-id']) ?? url.searchParams.get('afterSeq')
    const parsedAfterSeq = rawLastId !== undefined ? Number(rawLastId) : 0
    const afterSeq = Number.isFinite(parsedAfterSeq) && parsedAfterSeq > 0 ? Math.floor(parsedAfterSeq) : 0
    if (url.searchParams.get('format') === 'json') {
      const allEvents = deps.harness.store.listEvents(run.runId, { afterSeq, limit: 500 })
      const events = allEvents.filter(readable)
      reply(res, streamHarnessRunEvents, { events })
      return true
    }
    const send = openEventStream(res, streamHarnessRunEvents)
    const sendRecorded = (ev: HarnessEvent) => send({ type: ev.kind, data: ev } as HarnessEventFrame, ev.seq)
    res.write(': connected\n\n')
    let lastSentSeq = afterSeq
    const backlog = deps.harness.store.listEvents(run.runId, { afterSeq, limit: 1000 })
    for (const ev of backlog) {
      if (!readable(ev)) continue
      lastSentSeq = Math.max(lastSentSeq, ev.seq)
      sendRecorded(ev)
    }
    if (url.searchParams.get('once') === '1') {
      res.end()
      return true
    }
    const unsubscribe = deps.harness.subscribeEvents((ev) => {
      if (ev.runId !== run.runId || ev.seq <= lastSentSeq) return
      if (!readable(ev)) return
      lastSentSeq = ev.seq
      if (!res.writableEnded) {
        sendRecorded(ev)
      }
    })
    const unsubscribeSse = deps.harness.subscribeSseEvents((sseEv) => {
      if (sseEv.runId !== run.runId) return
      if (!readable(sseEv)) return
      if (!res.writableEnded) {
        send({ type: sseEv.event, data: sseEv }, !sseEv.ephemeral && typeof sseEv.seq === 'number' ? sseEv.seq : undefined)
      }
    })
    req.on('close', () => {
      unsubscribe()
      unsubscribeSse()
      if (!res.writableEnded) res.end()
    })
    return true
  }

  if (path.length === 6 && path[3] === 'runs' && path[4] && path[5] === 'board') {
    const run = deps.harness.store.getRun(path[4])
    if (!run || run.owner !== owner) {
      respond(res, 404, { error: 'Harness run not found' })
      return true
    }
    if (!auth.isOwnerToken && auth.sessionClaims?.runId !== run.runId) {
      respond(res, 403, { error: 'Session token runId mismatch', code: 'run_mismatch' })
      return true
    }
    if (req.method === 'GET') {
      if (!hasSessionToolPermission(auth, ['read_board', 'post_board', 'harness_control', 'harness_read'])) {
        respond(res, 403, { error: 'Session token lacks read_board permission', code: 'tool_not_allowed' })
        return true
      }
      const limitRaw = Number(url.searchParams.get('limit') ?? 200)
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(500, Math.floor(limitRaw))) : 200
      const allMessages = deps.harness.store.readBoardMessages(run.runId, { limit })
      const messages = auth.isOwnerToken ? allMessages : allMessages.filter(m => !isL4Record(m))
      reply(res, listHarnessBoardMessages, { messages })
      return true
    }
    if (req.method === 'POST') {
      if (!hasSessionToolPermission(auth, ['post_board', 'harness_control'])) {
        respond(res, 403, { error: 'Session token lacks post_board permission', code: 'tool_not_allowed' })
        return true
      }
      const parsed = harnessBoardPostRequest.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid board message payload')
      const prov = resolveRequestProvenance(req, auth)
      const d = parsed.data
      let fromSessionId = prov.sessionId
        ?? d.from_session_id
        ?? d.fromSessionId
        ?? deps.harness.store.listSessions({ runId: run.runId })[0]?.sessionId
      if (!fromSessionId) {
        const ownerUiSess = deps.harness.store.createSession({
          runId: run.runId,
          parentSessionId: null,
          depth: 0,
          kind: 'coordinator',
          runtimeId: 'internal',
          model: 'inherit',
          providerCeiling: 'l4',
          role: 'owner_ui',
          workspaceMode: 'inherit',
          cwd: process.cwd(),
          sandboxTier: 'seatbelt_rw',
          bootEpoch: deps.harness.bootEpoch,
          taintTags: [],
          maxSensitivity: 'normal',
          autonomy: 'ask',
          budgetTokens: run.budgetTokens,
          state: 'waiting',
          hasLiveExec: false,
          nowMs,
        })
        fromSessionId = ownerUiSess.sessionId
      }
      const trustTag = prov.untrusted
        ? 'third_party_untrusted'
        : (d.trust_tag ?? d.trustTag ?? 'owner_verified')
      const message = deps.harness.postBoard({
        runId: run.runId,
        fromSessionId,
        toSessionId: d.to_session_id ?? d.toSessionId ?? null,
        topic: d.topic,
        body: d.body,
        trustTag,
      })
      reply(res, postHarnessBoardMessage, { message })
      return true
    }
    respond(res, 405, { error: 'Method not allowed' })
    return true
  }

  if (path.length === 6 && path[3] === 'runs' && path[4] && path[5] === 'agents') {
    if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
    if (!hasSessionToolPermission(auth, ['spawn'])) {
      respond(res, 403, { error: 'Session token lacks spawn permission', code: 'tool_not_allowed' })
      return true
    }
    const run = deps.harness.store.getRun(path[4])
    if (!run || run.owner !== owner) {
      respond(res, 404, { error: 'Harness run not found' })
      return true
    }
    if (!auth.isOwnerToken) {
      if (auth.sessionClaims?.runId !== run.runId) {
        respond(res, 403, { error: 'Session token runId mismatch', code: 'run_mismatch' })
        return true
      }
      if (!auth.sessionClaims?.sessionId) {
        respond(res, 403, { error: 'Session token missing sessionId', code: 'forbidden' })
        return true
      }
    }
    const parsed = harnessAddAgentRequest.safeParse(await readJson(req))
    if (!parsed.success) throw new ApiError(400, 'Invalid add-agent payload')
    if (!auth.isOwnerToken) {
      const caller = deps.harness.store.getSession(auth.sessionClaims!.sessionId)
      if (!caller || caller.runId !== run.runId || !canDelegate(deps, owner, caller) ||
          !deps.harness.resolveSessionAllowedTools(caller, ['spawn']).has('spawn')) {
        throw new ApiError(403, 'Foreground session with spawn permission required')
      }
      // A connected program picks from the roster here too, so this route is not a way around it.
      const refusal = isExternalCliRuntime(caller.runtimeId)
        ? refuseDispatch(deps.harness.store, owner, delegationActor(caller), {
            action: 'spawn',
            specId: parsed.data.spec_id ?? parsed.data.specId,
            bindingOverrides: {
              runtimeId: parsed.data.runtime_id ?? parsed.data.runtimeId,
              model: parsed.data.model,
              cwd: parsed.data.cwd,
              sandboxTier: parsed.data.sandbox_tier ?? parsed.data.sandboxTier,
            },
          })
        : null
      if (refusal) { respond(res, 403, { error: refusal.reason, code: 'tool_not_allowed' }); return true }
    }
    const spawned = await deps.harness.spawn({
      runId: run.runId,
      ...(auth.isOwnerToken ? {} : { parentSessionId: auth.sessionClaims!.sessionId }),
      mode: 'single',
      source: auth.isOwnerToken ? (parsed.data.source ?? 'owner_ui') : 'agent',
      agentSpecId: parsed.data.spec_id ?? parsed.data.specId,
      runtimeId: parsed.data.runtime_id ?? parsed.data.runtimeId,
      model: parsed.data.model,
      role: parsed.data.role,
      ...((parsed.data.workspace_mode ?? parsed.data.workspaceMode) !== undefined
        ? { workspaceMode: (parsed.data.workspace_mode ?? parsed.data.workspaceMode) as WorkspaceMode }
        : {}),
      cwd: parsed.data.cwd,
      sandboxTier: parsed.data.sandbox_tier ?? parsed.data.sandboxTier,
      maxSensitivity: parsed.data.max_sensitivity ?? parsed.data.maxSensitivity,
      summary: parsed.data.summary,
      prompt: parsed.data.prompt,
      systemPrompt: parsed.data.system_prompt ?? parsed.data.systemPrompt,
      autoStart: parsed.data.auto_start ?? parsed.data.autoStart,
      maxTurns: parsed.data.max_turns ?? parsed.data.maxTurns,
      postResultToBoard: parsed.data.post_result_to_board ?? parsed.data.postResultToBoard,
      skipCanaryProbe: parsed.data.skip_canary_probe ?? parsed.data.skipCanaryProbe,
      requestId: parsed.data.request_id ?? parsed.data.requestId ?? headerValue(req.headers['idempotency-key']),
    })
    reply(res, spawnHarnessAgent, {
      session: spawned.sessions[0] ?? null,
      sessions: spawned.sessions,
      ...(spawned.deduplicated ? { deduplicated: true } : {}),
    })
    return true
  }

  if (path.length === 4 && path[3] === 'approvals') {
    if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
    if (!hasSessionToolPermission(auth, ['harness_control', 'harness_read', 'list_runs'])) {
      respond(res, 403, { error: 'Session token lacks approval read permission', code: 'tool_not_allowed' })
      return true
    }
    const runIdFilter = url.searchParams.get('runId')?.trim() || url.searchParams.get('run_id')?.trim() || undefined
    const approvalActor = requestActor(deps, auth)
    const pending = deps.harness.listPendingApprovals(runIdFilter).filter((item) => {
      const run = deps.harness?.store.getRun(item.runId)
      if (!run || run.owner !== owner) return false
      if (!auth.isOwnerToken && auth.sessionClaims?.runId !== item.runId) return false
      // A pending call carries the arguments the private assistant wrote, so it needs the same check.
      const subject = deps.harness?.store.getSession(item.sessionId)
      return !subject || canReadSessionText(approvalActor, subject)
    })
    reply(res, listHarnessApprovals, { approvals: pending })
    return true
  }

  if (path.length === 6 && path[3] === 'approvals' && path[4] && path[5] === 'resolve') {
    if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
    if (!auth.isOwnerToken) {
      respond(res, 403, { error: 'Owner token required to resolve tool policy approvals', code: 'owner_token_required' })
      return true
    }
    const approvalId = path[4]
    const parsed = harnessApprovalResolveRequest.safeParse(await readJson(req))
    if (!parsed.success) throw new ApiError(400, 'Invalid approval resolution payload')
    const pending = deps.harness.listPendingApprovals().find(a => a.approvalId === approvalId)
    const pendingRun = pending ? deps.harness.store.getRun(pending.runId) : null
    if (!pending || !pendingRun || pendingRun.owner !== owner) {
      respond(res, 404, { error: `Pending approval not found: ${approvalId}` })
      return true
    }
    const { decision, reason } = parsed.data
    if (decision === 'always_allow_rule') {
      deps.policyGate?.upsertToolRule({
        ruleId: `tr_allow_${owner}_${pending.toolName}`,
        owner,
        scopeLevel: 'tool',
        targetPattern: pending.toolName,
        effect: 'always_allow',
        priority: 100,
        nowMs,
      })
    }
    const approved = decision !== 'deny'
    const session = await deps.harness.resolvePendingApproval(pending.sessionId, {
      approved,
      approvalId,
      ...(reason ? { reason } : {}),
      resumeAfterApprove: approved,
    })
    reply(res, resolveHarnessApproval, {
      approvalId,
      decision,
      approved,
      session,
    })
    return true
  }

  if (path.length === 6 && path[3] === 'runs' && path[4] && path[5] === 'stop') {
    if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
    if (!auth.isOwnerToken) {
      respond(res, 403, { error: 'Owner token required to stop runs', code: 'owner_token_required' })
      return true
    }
    const run = deps.harness.store.getRun(path[4])
    if (!run || run.owner !== owner) {
      respond(res, 404, { error: 'Harness run not found' })
      return true
    }
    const parsed = harnessStopRunRequest.safeParse(await readJsonOptional(req))
    if (!parsed.success) throw new ApiError(400, 'Invalid stop payload')
    const stopped = await deps.harness.stopRun(run.runId, parsed.data.reason ?? 'Stopped by owner')
    reply(res, stopHarnessRun, {
      run: stopped.run,
      stopped_sessions: stopped.stoppedSessions,
      outbox_frozen: stopped.run.outboxFrozen,
    })
    return true
  }

  if (path.length === 6 && path[3] === 'runs' && path[4] && path[5] === 'tasks') {
    const run = deps.harness.store.getRun(path[4])
    if (!run || run.owner !== owner) { respond(res, 404, { error: 'Harness run not found' }); return true }
    if (!auth.isOwnerToken && auth.sessionClaims?.runId !== run.runId) {
      respond(res, 403, { error: 'Session token runId mismatch', code: 'run_mismatch' }); return true
    }
    if (req.method === 'GET') {
      const tasks = deps.harness.store.listTasks(run.runId)
      const byId = new Map(tasks.map(tk => [tk.taskId, tk]))
      reply(res, listHarnessTasks, { tasks: tasks.map(tk => enrichHarnessTask(tk, id => byId.get(id))) })
      return true
    }
    if (req.method === 'POST') {
      const parsed = createHarnessTask.spec.body.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'title is required')
      const body = parsed.data
      const task = deps.harness.createTask({
        runId: run.runId,
        taskId: body.taskId,
        title: body.title,
        description: body.description,
        requiredRole: body.requiredRole,
        dependsOn: body.dependsOn,
        requiresVerification: Boolean(body.requiresVerification ?? body.requires_verification),
      })
      reply(res, createHarnessTask, { task })
      return true
    }
    respond(res, 405, { error: 'Method not allowed' })
    return true
  }

  if (path.length === 5 && path[3] === 'tasks' && path[4]) {
    if (req.method !== 'PATCH' && req.method !== 'POST') {
      respond(res, 405, { error: 'Method not allowed' }); return true
    }
    const existing = deps.harness.store.getTask(path[4])
    const run = existing ? deps.harness.store.getRun(existing.runId) : null
    if (!existing || !run || run.owner !== owner) {
      respond(res, 404, { error: `Task not found: ${path[4]}` }); return true
    }
    if (!auth.isOwnerToken && auth.sessionClaims?.runId !== run.runId) {
      respond(res, 403, { error: 'Session token runId mismatch', code: 'run_mismatch' }); return true
    }
    const parsed = updateHarnessTask.spec.body.safeParse(await readJson(req))
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0]
      throw new ApiError(400, field === 'verificationReceipt' || field === 'verification_receipt'
        ? 'Invalid verificationReceipt payload'
        : 'expectedVersion must be a positive integer')
    }
    const body = parsed.data
    const result = deps.harness.updateTask({
      runId: run.runId,
      taskId: existing.taskId,
      sessionId: auth.sessionClaims?.sessionId,
      expectedVersion: body.expectedVersion ?? existing.version,
      status: body.status as TaskStatus | undefined,
      resultSummary: body.resultSummary,
      claimedBySessionId: body.claimedBySessionId,
      requiresVerification: body.requiresVerification,
      verificationReceipt: body.verificationReceipt !== undefined ? body.verificationReceipt : body.verification_receipt,
    })
    if (!result.updated) {
      const statusCode = result.errorCode ? 409 : result.reason === 'version_conflict' ? 409 : 400
      respond(res, statusCode, { error: result.reason ?? 'Task update blocked', errorCode: result.errorCode, task: result.task })
      return true
    }
    reply(res, updateHarnessTask, { task: result.task ? enrichHarnessTask(result.task, id => deps.harness!.store.getTask(id)) : null })
    return true
  }

  if (path.length === 6 && path[3] === 'tasks' && path[4] && path[5] === 'verify') {
    if (req.method !== 'POST') {
      respond(res, 405, { error: 'Method not allowed' }); return true
    }
    const existing = deps.harness.store.getTask(path[4])
    const run = existing ? deps.harness.store.getRun(existing.runId) : null
    if (!existing || !run || run.owner !== owner) {
      respond(res, 404, { error: `Task not found: ${path[4]}` }); return true
    }
    if (!auth.isOwnerToken && auth.sessionClaims?.runId !== run.runId) {
      respond(res, 403, { error: 'Session token runId mismatch', code: 'run_mismatch' }); return true
    }
    const parsed = verifyHarnessTask.spec.body.safeParse(await readJson(req))
    if (!parsed.success) {
      throw new ApiError(400, 'verifierSessionId, decision (approve|reject), and non-empty evidence are required')
    }
    const body = parsed.data
    const requestedVerifier = body.verifierSessionId ?? body.verifier_session_id ?? ''
    const boundSessionId = auth.sessionClaims?.sessionId?.trim() || ''
    if (!auth.isOwnerToken && boundSessionId && requestedVerifier && requestedVerifier !== boundSessionId) {
      respond(res, 403, { error: 'Session token verifierSessionId mismatch', code: 'session_mismatch' }); return true
    }
    const verifierSessionId = (!auth.isOwnerToken && boundSessionId) ? boundSessionId : requestedVerifier
    const decision = body.decision ?? null
    const evidence = body.evidence ?? ''
    if (!verifierSessionId || !decision || !evidence.trim()) {
      throw new ApiError(400, 'verifierSessionId, decision (approve|reject), and non-empty evidence are required')
    }
    const bindingError = verifierBindingError(deps.harness.store, existing, verifierSessionId)
    if (bindingError) {
      respond(res, 403, { error: bindingError, code: 'verifier_not_bound' }); return true
    }
    const result = deps.harness.verifyTask({
      runId: run.runId,
      taskId: existing.taskId,
      verifierSessionId,
      verifierRole: body.verifierRole ?? body.verifier_role,
      decision,
      evidence,
      evidenceRefs: body.evidenceRefs ?? body.evidence_refs,
      groundingScore: body.groundingScore ?? body.grounding_score,
      rejectionReason: body.rejectionReason ?? body.rejection_reason,
      expectedVersion: body.expectedVersion,
    })
    if (!result.updated) {
      const statusCode = result.errorCode ? 409 : result.reason === 'version_conflict' ? 409 : 400
      respond(res, statusCode, { error: result.reason ?? 'Task verification blocked', errorCode: result.errorCode, task: result.task })
      return true
    }
    const enriched = result.task ? enrichHarnessTask(result.task, id => deps.harness!.store.getTask(id)) : null
    reply(res, verifyHarnessTask, {
      task: enriched,
      ...(enriched?.verificationBadge ? { verificationBadge: enriched.verificationBadge } : {}),
      ...(enriched?.slowSourceLabel ? { slowSourceLabel: enriched.slowSourceLabel } : {}),
    })
    return true
  }

  if (path.length === 6 && path[3] === 'runs' && path[4] && ['cockpit', 'pause', 'resume', 'budget'].includes(path[5] ?? '')) {
    const runId = path[4]
    const action = path[5]!
    const run = deps.harness.store.getRun(runId)
    if (!run || run.owner !== owner) { respond(res, 404, { error: `Run not found: ${runId}` }); return true }
    const facade = deps.harness as unknown as {
      getRunCockpit?: (id: string) => unknown
      pauseRun?: (id: string, reason?: string) => Promise<unknown>
      resumeRun?: (id: string) => Promise<unknown>
      setRunBudgetCeiling?: (id: string, ceiling: number | null) => Promise<unknown>
    }
    if (action === 'cockpit') {
      if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
      if (!auth.isOwnerToken || auth.owner !== owner) {
        respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true
      }
      respond(res, 200, { cockpit: facade.getRunCockpit ? facade.getRunCockpit(runId) : { runId, state: run.state } })
      return true
    }
    if (!auth.isOwnerToken || auth.owner !== owner || resolveRequestProvenance(req, auth).untrusted) {
      respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true
    }
    if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
    const body = (await readJsonOptional(req)) as Record<string, unknown> | undefined
    if (action === 'pause') {
      const reason = typeof body?.reason === 'string' ? body.reason : undefined
      const cockpit = await facade.pauseRun?.(runId, reason)
      respond(res, 200, { cockpit })
      return true
    }
    if (action === 'resume') {
      const cockpit = await facade.resumeRun?.(runId)
      respond(res, 200, { cockpit })
      return true
    }
    if (action === 'budget') {
      const budgetSchema = z.object({
        budgetCeilingUsd: z.number().positive().nullable().optional(),
        budget_ceiling_usd: z.number().positive().nullable().optional(),
      }).strict().refine(
        b => b.budgetCeilingUsd !== undefined || b.budget_ceiling_usd !== undefined,
        { message: 'budgetCeilingUsd must be a positive number or null' },
      )
      const parsedBudget = budgetSchema.safeParse(body ?? {})
      if (!parsedBudget.success) {
        throw new ApiError(400, 'budgetCeilingUsd must be a positive number or null')
      }
      const ceiling = parsedBudget.data.budgetCeilingUsd !== undefined
        ? parsedBudget.data.budgetCeilingUsd
        : (parsedBudget.data.budget_ceiling_usd ?? null)
      const cockpit = await facade.setRunBudgetCeiling?.(runId, ceiling)
      respond(res, 200, { cockpit })
      return true
    }
  }

  if (await handleHarnessSpecAndSessionRoutes(ctx)) {
    return true
  }

  respond(res, 404, { error: 'Not found' })
  return true
}

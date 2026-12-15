import {
  isExternalCliRuntime,
  isSensitivityPermitted,
  mergeTaintTags,
  sensitivityFromTaintTags,
  type HarnessRun,
  type HarnessSession,
  type HarnessTrustTag,
} from '../schema.ts'
import type { HarnessStore } from '../store.ts'
import {
  HarnessPolicyError,
  type AddressingResolution,
  type HandoffInput,
  type HandoffResult,
  type HarnessCoreState,
} from '../types.ts'
import type { MailboxRunnerBridge, MailboxSpawnerBridge } from './types.ts'

export function resolveAddressingTargetInCore(
  core: HarnessCoreState,
  input: { runId: string; owner: string; target: string },
): AddressingResolution | null {
  const trimmed = input.target.trim()
  if (!trimmed) return null
  const lower = trimmed.toLowerCase()
  const runSessions = core.store.listSessions({ runId: input.runId }).filter((s) => s.state !== 'stopped')

  // Tier 5: Broadcast / @coordinator
  if (trimmed === '*' || lower === 'broadcast') {
    return { tier: 5, broadcast: true }
  }
  if (lower === '@coordinator' || lower === 'coordinator') {
    const coord = runSessions.find(
      (s) => s.kind === 'coordinator' || s.kind === 'chief' || s.role === 'chief_coordinator' || s.depth === 0,
    )
    if (coord) return { tier: 5, session: coord }
  }

  // Tier 1: Exact sessionId
  const directSess = core.store.getSession(trimmed)
  if (directSess && directSess.runId === input.runId && directSess.state !== 'stopped') {
    const spec = core.store.getSessionSpec(directSess) ?? undefined
    return { tier: 1, session: directSess, spec }
  }

  // Tier 2: Exact agentSpecId
  const bySpecId = core.store.getAgentSpec(trimmed)
  if (bySpecId && bySpecId.owner === input.owner) {
    const matched = runSessions.find((s) => s.agentSpecId === bySpecId.specId)
    return { tier: 2, session: matched, spec: matched ? core.store.executionSpec(matched) ?? undefined : bySpecId }
  }

  // Tier 3: AgentSpec name / case-insensitive specId
  const specs = core.store.listAgentSpecs(input.owner)
  const byName = specs.find(
    (sp) => sp.name.toLowerCase() === lower || sp.specId.toLowerCase() === lower,
  )
  if (byName) {
    const matched = runSessions.find((s) => s.agentSpecId === byName.specId)
    return { tier: 3, session: matched, spec: matched ? core.store.executionSpec(matched) ?? undefined : byName }
  }

  // Tier 4: Role match (active session in run, or AgentSpec with matching role)
  const byRoleSess = runSessions.find((s) => s.role.toLowerCase() === lower)
  if (byRoleSess) {
    const spec = core.store.getSessionSpec(byRoleSess) ?? undefined
    return { tier: 4, session: byRoleSess, spec }
  }
  const byRoleSpec = specs.find((sp) => sp.role.toLowerCase() === lower)
  if (byRoleSpec) {
    return { tier: 4, spec: byRoleSpec }
  }

  return null
}

export async function executeMailboxHandoff(
  deps: {
    core: HarnessCoreState
    runner?: MailboxRunnerBridge
    spawner?: MailboxSpawnerBridge
    postBoard: (input: {
      runId: string
      fromSessionId: string
      toSessionId?: string | null
      topic?: string
      body: string
      trustTag?: HarnessTrustTag
      taintTags?: readonly string[]
    }) => ReturnType<HarnessStore['postBoardMessage']>
  },
  input: HandoffInput,
  run: HarnessRun,
  deliveryKey: string,
): Promise<HandoffResult> {
  const { core } = deps
  const now = core.nowMs()
  if (run.state === 'stopped' || run.outboxFrozen) {
    throw new HarnessPolicyError('invalid_state', 'I5', `Cannot handoff in stopped/frozen run: ${run.runId}`)
  }

  const priorEvents = core.store.listEvents(run.runId, { kind: 'session.handoff', limit: 500 })
  const priorMatch = priorEvents.find((ev) => {
    const p = ev.payload as { deliveryKey?: string } | null
    return p?.deliveryKey === deliveryKey
  })
  if (priorMatch) {
    const p = priorMatch.payload as {
      tier: 1 | 2 | 3 | 4 | 5
      hop: number
      crossAvatar: boolean
      fromSessionId: string
      toSessionId: string
      boardMessageId?: string
    }
    return {
      ok: true,
      deduplicated: true,
      tier: p.tier,
      hop: p.hop,
      crossAvatar: p.crossAvatar,
      fromSessionId: p.fromSessionId,
      toSessionId: p.toSessionId,
      deliveryKey,
      ...(p.boardMessageId ? { boardMessageId: p.boardMessageId } : {}),
    }
  }

  const fromSession = core.store.getSession(input.fromSessionId)
  if (!fromSession || fromSession.runId !== run.runId) {
    throw new HarnessPolicyError('not_found', 'I1', `Source session not found in run: ${input.fromSessionId}`)
  }
  if (fromSession.state === 'stopped') {
    throw new HarnessPolicyError('invalid_state', 'I1', `Stopped session '${fromSession.sessionId}' cannot initiate handoff`)
  }

  const resolved = resolveAddressingTargetInCore(core, {
    runId: run.runId,
    owner: run.owner,
    target: input.target,
  })
  if (!resolved || resolved.broadcast || (!resolved.session && !resolved.spec)) {
    throw new HarnessPolicyError('not_found', 'I1', `Cannot resolve handoff target '${input.target}'`)
  }

  if (resolved.session && resolved.session.sessionId === fromSession.sessionId) {
    throw new HarnessPolicyError('invalid_state', 'I4', `Self-handoff is forbidden for session '${fromSession.sessionId}'`)
  }
  if (!resolved.session && resolved.spec && fromSession.agentSpecId === resolved.spec.specId) {
    throw new HarnessPolicyError('invalid_state', 'I4', `Self-handoff to own AgentSpec '${resolved.spec.specId}' is forbidden`)
  }

  const ancestors = new Set<string>()
  let cursor: HarnessSession | null = fromSession
  while (cursor && cursor.parentSessionId) {
    if (ancestors.has(cursor.parentSessionId)) break
    ancestors.add(cursor.parentSessionId)
    cursor = core.store.getSession(cursor.parentSessionId)
  }

  const handoffEdges = priorEvents.map((ev) => ev.payload as {
    fromSessionId?: string
    toSessionId?: string
    hop?: number
  })
  let currentHop = 0
  const priorHandoffChain = new Set<string>([fromSession.sessionId])
  let traceId = fromSession.sessionId
  for (let guard = 0; guard < 16; guard++) {
    const incoming = handoffEdges.findLast((e) => e.toSessionId === traceId)
    if (!incoming || !incoming.fromSessionId) break
    if (currentHop === 0 && typeof incoming.hop === 'number') {
      currentHop = incoming.hop
    } else if (currentHop === 0) {
      currentHop += 1
    }
    if (priorHandoffChain.has(incoming.fromSessionId)) break
    priorHandoffChain.add(incoming.fromSessionId)
    traceId = incoming.fromSessionId
  }
  if (currentHop === 0) {
    const lastIn = handoffEdges.findLast((e) => e.toSessionId === fromSession.sessionId)
    currentHop = typeof lastIn?.hop === 'number' ? lastIn.hop : 0
  }

  if (resolved.session) {
    if (ancestors.has(resolved.session.sessionId)) {
      throw new HarnessPolicyError(
        'privilege_escalation',
        'I4',
        `Handoff loop blocked: cannot hand off to ancestor session '${resolved.session.sessionId}'`,
      )
    }
    if (priorHandoffChain.has(resolved.session.sessionId)) {
      throw new HarnessPolicyError(
        'privilege_escalation',
        'I4',
        `Handoff loop blocked: session '${resolved.session.sessionId}' is already in the handoff chain`,
      )
    }
  }

  const fromSpec = core.store.getSessionSpec(fromSession)
  const isCrossAvatar = Boolean(input.crossAvatar) || Boolean(
    resolved.spec?.avatar && fromSpec?.avatar && resolved.spec.avatar !== fromSpec.avatar,
  )
  const nextHop = currentHop + 1
  const maxHops = isCrossAvatar ? 2 : 3
  if (nextHop > maxHops) {
    throw new HarnessPolicyError(
      'depth_exceeded',
      'I1',
      `Handoff hop ${nextHop} exceeds ${isCrossAvatar ? 'cross-avatar' : 'internal'} limit (${maxHops})`,
    )
  }

  const senderSens = sensitivityFromTaintTags(fromSession.taintTags, fromSession.maxSensitivity)
  let targetSession = resolved.session
  if (targetSession) {
    if (senderSens === 'l4' && isExternalCliRuntime(targetSession.runtimeId)) {
      throw new HarnessPolicyError(
        'taint_violation',
        'I3',
        `Handoff taint blocked: L4 session '${fromSession.sessionId}' cannot hand off to external CLI '${targetSession.sessionId}'`,
        'L2',
      )
    }
    if (!isSensitivityPermitted(senderSens, targetSession.providerCeiling)) {
      throw new HarnessPolicyError(
        'taint_violation',
        'I3',
        `Handoff sensitivity '${senderSens}' exceeds target ceiling '${targetSession.providerCeiling}'`,
        'L2',
      )
    }
    if (fromSession.taintTags.length > 0 || senderSens !== 'normal') {
      targetSession = core.store.addSessionTaint(
        targetSession.sessionId,
        [
          ...fromSession.taintTags,
          ...(senderSens === 'l4' ? ['l4'] : senderSens === 'unknown' ? ['unknown'] : []),
        ],
        now,
      ) ?? targetSession
    }
  } else if (resolved.spec) {
    if (!deps.spawner) {
      throw new HarnessPolicyError('invalid_state', 'I1', 'Spawner not bound to MailboxRouter')
    }
    const spawned = await deps.spawner.spawn({
      runId: run.runId,
      parentSessionId: fromSession.sessionId,
      source: 'agent',
      mode: 'single',
      agentSpecId: resolved.spec.specId,
      taintTags: fromSession.taintTags,
      maxSensitivity: senderSens,
      summary: `Handoff from ${fromSession.sessionId}: ${input.reason.slice(0, 240)}`,
      autoStart: false,
    })
    targetSession = spawned.sessions[0]!
  }

  if (!targetSession) {
    throw new HarnessPolicyError('not_found', 'I1', `Failed to resolve or spawn handoff target '${input.target}'`)
  }

  const boardMsg = deps.postBoard({
    runId: run.runId,
    fromSessionId: fromSession.sessionId,
    toSessionId: targetSession.sessionId,
    topic: 'handoff',
    body: input.payload !== undefined
      ? `${input.reason}\n\nPayload: ${JSON.stringify(input.payload)}`
      : input.reason,
    trustTag: 'agent_dreamed',
  })

  if (input.autoStart !== false && targetSession.state === 'waiting' && deps.runner) {
    const canExecute =
      (targetSession.runtimeId !== 'internal' && Boolean(core.resolveRuntimeAdapter(targetSession.runtimeId))) ||
      (targetSession.runtimeId === 'internal' && Boolean(core.modelPort))
    if (canExecute) {
      await deps.runner.steerSession(targetSession.sessionId, input.reason, 'steer')
    }
  }

  core.emitAndRecordEvent({
    runId: run.runId,
    sessionId: targetSession.sessionId,
    kind: 'session.handoff',
    taintTags: mergeTaintTags(fromSession.taintTags, targetSession.taintTags),
    payload: {
      deliveryKey,
      tier: resolved.tier,
      hop: nextHop,
      crossAvatar: isCrossAvatar,
      fromSessionId: fromSession.sessionId,
      toSessionId: targetSession.sessionId,
      boardMessageId: boardMsg.msgId,
      reason: input.reason,
    },
    nowMs: now,
  })

  return {
    ok: true,
    deduplicated: false,
    tier: resolved.tier,
    hop: nextHop,
    crossAvatar: isCrossAvatar,
    fromSessionId: fromSession.sessionId,
    toSessionId: targetSession.sessionId,
    deliveryKey,
    boardMessageId: boardMsg.msgId,
  }
}

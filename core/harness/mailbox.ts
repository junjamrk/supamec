import {
  extractCanonicalRuntimeId,
  isExternalCliRuntime,
  isSensitivityPermitted,
  mergeTaintTags,
  sensitivityFromTaintTags,
  type HarnessEvent,
  type HarnessRun,
  type HarnessSession,
  type HarnessTrustTag,
} from './schema.ts'
import { sha256Hex, type HarnessStore, type WakeupQueueItem } from './store.ts'
import {
  HarnessPolicyError,
  type AddressingResolution,
  type HandoffInput,
  type HandoffResult,
  type HarnessCoreState,
  type ReadBoardResult,
  type SpawnInput,
  type SpawnResult,
  type WaitConditionInput,
  type WaitResult,
} from './types.ts'

export interface MailboxRunnerBridge {
  launchSession(sessionId: string, input: { prompt: string }): Promise<HarnessSession>
  steerSession(
    sessionId: string,
    message: string,
    action?: 'steer' | 'conclude_now' | 'rethink' | 'interrupt',
  ): Promise<HarnessSession>
}

export interface MailboxSpawnerBridge {
  spawn(input: SpawnInput): Promise<SpawnResult>
}

export class MailboxRouter {
  private readonly core: HarnessCoreState
  private readonly coalesceTimers = new Map<string, NodeJS.Timeout>()
  private runner?: MailboxRunnerBridge
  private spawner?: MailboxSpawnerBridge

  constructor(core: HarnessCoreState) {
    this.core = core
  }

  bind(deps: { runner: MailboxRunnerBridge; spawner: MailboxSpawnerBridge }): void {
    this.runner = deps.runner
    this.spawner = deps.spawner
  }

  // ---- Durable Wakeup Queue + 500ms Coalescing Window ----

  enqueueWakeup(input: {
    targetSessionId: string
    sourceSessionId?: string | null
    priority?: number
    kind: string
    payload?: Record<string, unknown>
    dedupeKey?: string | null
  }): WakeupQueueItem {
    const now = this.core.nowMs()
    const item = this.core.store.enqueueWakeup({
      targetSessionId: input.targetSessionId,
      sourceSessionId: input.sourceSessionId ?? null,
      priority: input.priority ?? 0,
      kind: input.kind,
      payload: input.payload ?? {},
      dedupeKey: input.dedupeKey ?? null,
      nowMs: now,
    })

    if (!this.core.closed && this.core.wakeupCoalesceMs > 0 && !this.coalesceTimers.has(input.targetSessionId)) {
      const timer = setTimeout(() => {
        this.coalesceTimers.delete(input.targetSessionId)
        if (this.core.closed) return
        void this.flushWakeups(input.targetSessionId).catch(() => {
          // Best-effort async wakeup dispatch; never crash process on background timer
        })
      }, this.core.wakeupCoalesceMs)
      timer.unref?.()
      this.coalesceTimers.set(input.targetSessionId, timer)
    }

    return item
  }

  listPendingWakeups(targetSessionId?: string): WakeupQueueItem[] {
    return this.core.store.listPendingWakeups(targetSessionId)
  }

  async flushWakeups(targetSessionId?: string): Promise<number> {
    if (this.core.closed) return 0

    let pending: WakeupQueueItem[]
    try {
      pending = this.core.store.listPendingWakeups(targetSessionId)
    } catch {
      return 0
    }
    if (pending.length === 0) return 0

    const byTarget = new Map<string, WakeupQueueItem[]>()
    for (const item of pending) {
      const list = byTarget.get(item.targetSessionId) ?? []
      list.push(item)
      byTarget.set(item.targetSessionId, list)
    }

    let deliveredCount = 0
    const now = this.core.nowMs()

    for (const [tid, rawItems] of byTarget) {
      const timer = this.coalesceTimers.get(tid)
      if (timer) {
        clearTimeout(timer)
        this.coalesceTimers.delete(tid)
      }

      // Deduplicate items sharing the same dedupeKey while keeping full provenance count
      const seenKeys = new Set<string>()
      const coalesced: WakeupQueueItem[] = []
      for (const it of rawItems) {
        if (it.dedupeKey) {
          if (seenKeys.has(it.dedupeKey)) continue
          seenKeys.add(it.dedupeKey)
        }
        coalesced.push(it)
      }

      this.core.store.markWakeupsDelivered(rawItems.map((i) => i.id), now)
      deliveredCount += rawItems.length

      if (!this.runner) continue
      const target = this.core.store.getSession(tid)
      if (!target || target.state === 'stopped' || target.state === 'blocked') continue
      const run = this.core.store.getRun(target.runId)
      if (!run || run.state === 'stopped' || run.outboxFrozen) continue

      const canExecuteTarget =
        (extractCanonicalRuntimeId(target.runtimeId) === 'internal' &&
          !isExternalCliRuntime(target.runtimeId) &&
          Boolean(this.core.modelPort)) ||
        Boolean(this.core.resolveRuntimeAdapter(target.runtimeId))

      const lines = coalesced.map((c) => {
        const src = c.sourceSessionId ? `from=${c.sourceSessionId}` : 'source=system'
        return `- [${c.kind}] (${src}): ${JSON.stringify(c.payload)}`
      })
      const notice =
        coalesced.length === 1
          ? `Wakeup event [${coalesced[0]!.kind}]: ${lines[0]}`
          : `Coalesced wakeup batch (${coalesced.length} events):\n${lines.join('\n')}`

      this.core.emitAndRecordEvent({
        runId: target.runId,
        sessionId: target.sessionId,
        kind: 'wakeup.delivered',
        taintTags: target.taintTags,
        payload: {
          coalescedCount: rawItems.length,
          uniqueCount: coalesced.length,
          kinds: coalesced.map((c) => c.kind),
          targetState: target.state,
        },
        nowMs: now,
      })

      if (target.state === 'running') {
        await this.runner.steerSession(tid, notice, 'steer')
      } else if (target.state === 'waiting' && canExecuteTarget && !this.core.executions.has(tid)) {
        await this.runner.launchSession(tid, { prompt: notice })
      }
    }

    return deliveredCount
  }

  close(): void {
    for (const timer of this.coalesceTimers.values()) {
      clearTimeout(timer)
    }
    this.coalesceTimers.clear()
  }

  // ---- Board & Peer Messaging (I3 + L4 Redaction) ----

  postBoard(input: {
    runId: string
    fromSessionId: string
    toSessionId?: string | null
    topic?: string
    body: string
    trustTag?: HarnessTrustTag
    taintTags?: readonly string[]
  }): ReturnType<HarnessStore['postBoardMessage']> {
    const now = this.core.nowMs()
    const sender = this.core.store.getSession(input.fromSessionId)
    if (!sender || sender.runId !== input.runId) {
      throw new HarnessPolicyError('not_found', 'I3', `Sender session not found in run: ${input.fromSessionId}`)
    }
    const sensitivityTag = sender.maxSensitivity === 'l4'
      ? ['l4']
      : sender.maxSensitivity === 'unknown'
        ? ['unknown']
        : []
    const stampedTaint = mergeTaintTags(sender.taintTags, [...sensitivityTag, ...(input.taintTags ?? [])])

    const msg = this.core.store.postBoardMessage({
      runId: input.runId,
      fromSessionId: input.fromSessionId,
      toSessionId: input.toSessionId ?? null,
      topic: input.topic ?? 'general',
      body: input.body,
      trustTag: input.trustTag ?? 'agent_dreamed',
      taintTags: stampedTaint,
      nowMs: now,
    })

    this.core.emitAndRecordEvent({
      runId: input.runId,
      sessionId: input.fromSessionId,
      kind: 'board.posted',
      taintTags: stampedTaint,
      payload: {
        msgId: msg.msgId,
        toSessionId: msg.toSessionId,
        topic: msg.topic,
        trustTag: msg.trustTag,
      },
      nowMs: now,
      canonicalSse: {
        event: 'board.posted',
        payload: {
          msgId: msg.msgId,
          fromSessionId: msg.fromSessionId,
          toSessionId: msg.toSessionId,
          topic: msg.topic,
          trustTag: msg.trustTag,
        },
      },
    })

    if (msg.toSessionId && msg.toSessionId !== input.fromSessionId) {
      this.enqueueWakeup({
        targetSessionId: msg.toSessionId,
        sourceSessionId: input.fromSessionId,
        priority: 5,
        kind: 'message_received',
        payload: {
          msgId: msg.msgId,
          topic: msg.topic,
          preview: msg.body.slice(0, 240),
        },
        dedupeKey: `board:${msg.msgId}`,
      })
    }

    return msg
  }

  /**
   * Reads board messages visible to `input.sessionId`.
   * L4/higher-sensitivity items for lower-clearance readers are filtered & redacted cleanly
   * (`redactedCount` incremented) instead of throwing `taint_violation` DoS.
   */
  readBoard(input: {
    runId: string
    sessionId: string
    topic?: string
    sinceMs?: number
    unackedOnly?: boolean
    ack?: boolean
    limit?: number
  }): ReadBoardResult {
    const now = this.core.nowMs()
    const reader = this.core.store.getSession(input.sessionId)
    if (!reader || reader.runId !== input.runId) {
      throw new HarnessPolicyError('not_found', 'I3', `Reader session not found in run: ${input.sessionId}`)
    }

    const allMessages = this.core.store.readBoardMessages(input.runId, {
      forSessionId: input.sessionId,
      topic: input.topic,
      sinceMs: input.sinceMs,
      unackedOnly: input.unackedOnly,
      limit: input.limit,
    })

    const messages: ReturnType<HarnessStore['readBoardMessages']> = []
    const incomingTags: string[] = []
    let redactedCount = 0
    const redactedIds: string[] = []
    const readerIsExternal = isExternalCliRuntime(reader.runtimeId)

    for (const msg of allMessages) {
      const msgSens = sensitivityFromTaintTags(msg.taintTags, 'normal')
      const blockedForExternal = readerIsExternal && msgSens === 'l4'
      const blockedByCeiling = !isSensitivityPermitted(msgSens, reader.providerCeiling)
      if (blockedForExternal || blockedByCeiling) {
        redactedCount += 1
        redactedIds.push(msg.msgId)
        continue
      }
      messages.push(msg)
      for (const t of msg.taintTags) incomingTags.push(t)
    }

    if (redactedCount > 0) {
      this.core.emitAndRecordEvent({
        runId: input.runId,
        sessionId: reader.sessionId,
        kind: 'security.board_l4_redacted',
        payload: {
          readerSessionId: reader.sessionId,
          readerRuntimeId: reader.runtimeId,
          readerCeiling: reader.providerCeiling,
          redactedCount,
          redactedMsgIds: redactedIds,
        },
        nowMs: now,
      })
    }

    const updatedSession =
      incomingTags.length > 0
        ? (this.core.store.addSessionTaint(reader.sessionId, incomingTags, now) ?? reader)
        : reader

    if (input.ack) {
      for (const msg of messages) {
        this.core.store.ackBoardMessage(msg.msgId, reader.sessionId, now)
      }
    }

    this.core.emitAndRecordEvent({
      runId: input.runId,
      sessionId: reader.sessionId,
      kind: 'board.read',
      taintTags: updatedSession.taintTags,
      payload: { count: messages.length, redactedCount, mergedTaintTags: updatedSession.taintTags },
      nowMs: now,
    })

    return {
      messages,
      redactedCount,
      session: updatedSession,
      mergedTaintTags: updatedSession.taintTags,
    }
  }

  // ---- Zero-Token Async Wait ----

  async wait(input: WaitConditionInput): Promise<WaitResult> {
    const timeoutMs = Math.max(0, input.timeoutMs ?? 5_000)
    const afterSeq = input.afterSeq ?? 0

    const checkImmediate = (): WaitResult | null => {
      if (input.waitFor === 'board_message') {
        if (input.forSessionId) {
          const readRes = this.readBoard({
            runId: input.runId,
            sessionId: input.forSessionId,
            topic: input.topic,
            unackedOnly: true,
          })
          if (readRes.messages.length > 0) {
            return {
              matched: true,
              timedOut: false,
              tokensConsumed: 0,
              boardMessages: readRes.messages,
              redactedCount: readRes.redactedCount,
            }
          }
          if (readRes.redactedCount > 0) {
            throw new HarnessPolicyError(
              'taint_violation',
              'I4',
              `Board messages blocked by sensitivity ceiling (${readRes.redactedCount} redacted) for session ${input.forSessionId}`,
            )
          }
        } else {
          const msgs = this.core.store.readBoardMessages(input.runId, {
            topic: input.topic,
            unackedOnly: true,
          })
          if (msgs.length > 0) {
            return { matched: true, timedOut: false, tokensConsumed: 0, boardMessages: msgs }
          }
        }
      } else if (input.waitFor === 'task_done' && input.targetTaskId) {
        const task = this.core.store.getTask(input.targetTaskId)
        if (task && task.status === 'done') {
          return { matched: true, timedOut: false, tokensConsumed: 0, task }
        }
      } else if (input.waitFor === 'session_state' && input.targetSessionId && input.targetState) {
        const sess = this.core.store.getSession(input.targetSessionId)
        if (sess && sess.state === input.targetState) {
          return { matched: true, timedOut: false, tokensConsumed: 0, session: sess }
        }
      } else if (afterSeq > 0) {
        const recent = this.core.store.listEvents(input.runId, { afterSeq })
        const match = recent.find((ev) => this.matchesWaitEvent(ev, input))
        if (match) {
          return { matched: true, timedOut: false, tokensConsumed: 0, event: match }
        }
      }
      return null
    }

    const immediate = checkImmediate()
    if (immediate) return immediate

    if (timeoutMs === 0 || input.signal?.aborted) {
      return { matched: false, timedOut: true, tokensConsumed: 0 }
    }

    return new Promise<WaitResult>((resolveWait, rejectWait) => {
      let settled = false
      let timer: NodeJS.Timeout | undefined

      const cleanup = () => {
        this.core.listeners.delete(onEvent)
        if (timer) clearTimeout(timer)
        input.signal?.removeEventListener('abort', onAbort)
      }

      const finish = (res: WaitResult) => {
        if (settled) return
        settled = true
        cleanup()
        resolveWait(res)
      }

      const fail = (err: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        rejectWait(err)
      }

      const onAbort = () => {
        finish({ matched: false, timedOut: true, tokensConsumed: 0 })
      }

      const onEvent = (event: HarnessEvent) => {
        if (event.runId !== input.runId || event.seq <= afterSeq) return
        if (!this.matchesWaitEvent(event, input)) return
        try {
          if (input.waitFor === 'board_message') {
            if (input.forSessionId) {
              const readRes = this.readBoard({
                runId: input.runId,
                sessionId: input.forSessionId,
                topic: input.topic,
                unackedOnly: true,
              })
              if (readRes.messages.length === 0) {
                if (readRes.redactedCount > 0) {
                  throw new HarnessPolicyError(
                    'taint_violation',
                    'I4',
                    `Board messages blocked by sensitivity ceiling (${readRes.redactedCount} redacted) for session ${input.forSessionId}`,
                  )
                }
                return
              }
              finish({
                matched: true,
                timedOut: false,
                tokensConsumed: 0,
                event,
                boardMessages: readRes.messages,
                redactedCount: readRes.redactedCount,
              })
            } else {
              const msgs = this.core.store.readBoardMessages(input.runId, {
                topic: input.topic,
              })
              finish({ matched: true, timedOut: false, tokensConsumed: 0, event, boardMessages: msgs })
            }
            return
          }
          if ((input.waitFor === 'task_done' || input.waitFor === 'task_update') && input.targetTaskId) {
            finish({
              matched: true,
              timedOut: false,
              tokensConsumed: 0,
              event,
              task: this.core.store.getTask(input.targetTaskId),
            })
            return
          }
          if (input.waitFor === 'session_state' && input.targetSessionId) {
            finish({
              matched: true,
              timedOut: false,
              tokensConsumed: 0,
              event,
              session: this.core.store.getSession(input.targetSessionId),
            })
            return
          }
          finish({ matched: true, timedOut: false, tokensConsumed: 0, event })
        } catch (err) {
          fail(err)
        }
      }

      this.core.listeners.add(onEvent)
      input.signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        finish({ matched: false, timedOut: true, tokensConsumed: 0 })
      }, timeoutMs)
      timer.unref?.()
    })
  }

  private matchesWaitEvent(event: HarnessEvent, input: WaitConditionInput): boolean {
    if (input.waitFor === 'any_event') return true
    if (input.waitFor === 'board_message') {
      if (event.kind !== 'board.posted') return false
      const payload = event.payload as { toSessionId?: string | null; topic?: string } | null
      if (input.forSessionId && payload?.toSessionId && payload.toSessionId !== input.forSessionId) {
        return false
      }
      if (input.topic && payload?.topic !== input.topic) return false
      return true
    }
    if (input.waitFor === 'task_done' || input.waitFor === 'task_update') {
      if (event.kind !== 'task.updated' && event.kind !== 'task.created' && event.kind !== 'task.claimed') {
        return false
      }
      const payload = event.payload as { taskId?: string; status?: string } | null
      if (input.targetTaskId && payload?.taskId !== input.targetTaskId) return false
      if (input.waitFor === 'task_done' && payload?.status !== 'done') return false
      return true
    }
    if (input.waitFor === 'session_state') {
      if (input.targetSessionId && event.sessionId !== input.targetSessionId) return false
      const sess = input.targetSessionId ? this.core.store.getSession(input.targetSessionId) : null
      if (input.targetState && sess?.state !== input.targetState) return false
      return true
    }
    return false
  }

  // ---- 5-Tier Addressing & Anti-Loop Bounded Handoff ----

  resolveAddressingTarget(input: {
    runId: string
    owner: string
    target: string
  }): AddressingResolution | null {
    const trimmed = input.target.trim()
    if (!trimmed) return null
    const lower = trimmed.toLowerCase()
    const runSessions = this.core.store.listSessions({ runId: input.runId }).filter((s) => s.state !== 'stopped')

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
    const directSess = this.core.store.getSession(trimmed)
    if (directSess && directSess.runId === input.runId && directSess.state !== 'stopped') {
      const spec = directSess.agentSpecId ? (this.core.store.getAgentSpec(directSess.agentSpecId) ?? undefined) : undefined
      return { tier: 1, session: directSess, spec }
    }

    // Tier 2: Exact agentSpecId
    const bySpecId = this.core.store.getAgentSpec(trimmed)
    if (bySpecId && bySpecId.owner === input.owner) {
      const matched = runSessions.find((s) => s.agentSpecId === bySpecId.specId)
      return { tier: 2, session: matched, spec: bySpecId }
    }

    // Tier 3: AgentSpec name / case-insensitive specId
    const specs = this.core.store.listAgentSpecs(input.owner)
    const byName = specs.find(
      (sp) => sp.name.toLowerCase() === lower || sp.specId.toLowerCase() === lower,
    )
    if (byName) {
      const matched = runSessions.find((s) => s.agentSpecId === byName.specId)
      return { tier: 3, session: matched, spec: byName }
    }

    // Tier 4: Role match (active session in run, or AgentSpec with matching role)
    const byRoleSess = runSessions.find((s) => s.role.toLowerCase() === lower)
    if (byRoleSess) {
      const spec = byRoleSess.agentSpecId ? (this.core.store.getAgentSpec(byRoleSess.agentSpecId) ?? undefined) : undefined
      return { tier: 4, session: byRoleSess, spec }
    }
    const byRoleSpec = specs.find((sp) => sp.role.toLowerCase() === lower)
    if (byRoleSpec) {
      return { tier: 4, spec: byRoleSpec }
    }

    return null
  }

  async handoffToAgent(input: HandoffInput): Promise<HandoffResult> {
    const run = this.core.store.getRun(input.runId)
    if (!run) {
      throw new HarnessPolicyError('not_found', 'I1', `Run not found: ${input.runId}`)
    }
    const deliveryKey =
      input.deliveryKey?.trim() ||
      `handoff:${input.runId}:${input.fromSessionId}:${input.target}:${sha256Hex(input.reason).slice(0, 12)}`
    const inflightKey = `${input.runId}\0${deliveryKey}`
    const inflight = this.core.inflightHandoffs.get(inflightKey)
    if (inflight) {
      const prev = await inflight
      return { ...prev, deduplicated: true }
    }

    const work = this.executeHandoff(input, run, deliveryKey)
    this.core.inflightHandoffs.set(inflightKey, work)
    try {
      return await work
    } finally {
      if (this.core.inflightHandoffs.get(inflightKey) === work) {
        this.core.inflightHandoffs.delete(inflightKey)
      }
    }
  }

  private async executeHandoff(
    input: HandoffInput,
    run: HarnessRun,
    deliveryKey: string,
  ): Promise<HandoffResult> {
    const now = this.core.nowMs()
    if (run.state === 'stopped' || run.outboxFrozen) {
      throw new HarnessPolicyError('invalid_state', 'I5', `Cannot handoff in stopped/frozen run: ${run.runId}`)
    }

    const priorEvents = this.core.store.listEvents(run.runId, { kind: 'session.handoff', limit: 500 })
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

    const fromSession = this.core.store.getSession(input.fromSessionId)
    if (!fromSession || fromSession.runId !== run.runId) {
      throw new HarnessPolicyError('not_found', 'I1', `Source session not found in run: ${input.fromSessionId}`)
    }
    if (fromSession.state === 'stopped') {
      throw new HarnessPolicyError('invalid_state', 'I1', `Stopped session '${fromSession.sessionId}' cannot initiate handoff`)
    }

    const resolved = this.resolveAddressingTarget({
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
      cursor = this.core.store.getSession(cursor.parentSessionId)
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

    const fromSpec = fromSession.agentSpecId ? this.core.store.getAgentSpec(fromSession.agentSpecId) : null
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
        targetSession = this.core.store.addSessionTaint(
          targetSession.sessionId,
          [
            ...fromSession.taintTags,
            ...(senderSens === 'l4' ? ['l4'] : senderSens === 'unknown' ? ['unknown'] : []),
          ],
          now,
        ) ?? targetSession
      }
    } else if (resolved.spec) {
      if (!this.spawner) {
        throw new HarnessPolicyError('invalid_state', 'I1', 'Spawner not bound to MailboxRouter')
      }
      const spawned = await this.spawner.spawn({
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

    const boardMsg = this.postBoard({
      runId: run.runId,
      fromSessionId: fromSession.sessionId,
      toSessionId: targetSession.sessionId,
      topic: 'handoff',
      body: input.payload !== undefined
        ? `${input.reason}\n\nPayload: ${JSON.stringify(input.payload)}`
        : input.reason,
      trustTag: 'agent_dreamed',
    })

    if (input.autoStart !== false && targetSession.state === 'waiting' && this.runner) {
      const canExecute =
        (targetSession.runtimeId !== 'internal' && Boolean(this.core.resolveRuntimeAdapter(targetSession.runtimeId))) ||
        (targetSession.runtimeId === 'internal' && Boolean(this.core.modelPort))
      if (canExecute) {
        await this.runner.steerSession(targetSession.sessionId, input.reason, 'steer')
      }
    }

    this.core.emitAndRecordEvent({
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
}

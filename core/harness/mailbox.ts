import { canReadSessionText, delegationActor } from './delegation-guard.ts'
import {
  canSessionReadTaint,
  extractCanonicalRuntimeId,
  isExternalCliRuntime,
  mergeTaintTags,
  sensitivityFromTaintTags,
  WITHHELD_RESULT,
  type HarnessSession,
} from './schema.ts'
import { sha256Hex, type HarnessStore, type WakeupQueueItem } from './store.ts'
import {
  HarnessPolicyError,
  type AddressingResolution,
  type HandoffInput,
  type HandoffResult,
  type HarnessCoreState,
  type PostBoardInput,
  type ReadBoardResult,
  type WaitConditionInput,
  type WaitResult,
} from './types.ts'
import { executeMailboxHandoff, resolveAddressingTargetInCore } from './mailbox/handoff.ts'
import type { MailboxRunnerBridge, MailboxSpawnerBridge } from './mailbox/types.ts'
import { waitForMailboxCondition } from './mailbox/wait.ts'

export type { MailboxRunnerBridge, MailboxSpawnerBridge }

export class MailboxRouter {
  private readonly core: HarnessCoreState
  private readonly coalesceTimers = new Map<string, NodeJS.Timeout>()
  private readonly deliveries = new Map<string, Promise<number>>()
  /** Sessions whose wakeups a synchronous caller is collecting; refcounted per hold. */
  private readonly heldSources = new Map<string, number>()
  /** Sessions whose current turn the caller has already been told about, so its late news is stale. */
  private readonly answeredSources = new Set<string>()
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

    this.schedule(input.targetSessionId)
    return item
  }

  private schedule(target: string, delay = this.core.wakeupCoalesceMs): void {
    if (this.core.closed || !this.core.wakeupCoalesceMs || this.coalesceTimers.has(target)) return
    const timer = setTimeout(() => {
      this.coalesceTimers.delete(target)
      void this.flushWakeups(target).catch(() => this.schedule(target, Math.max(1000, delay * 2)))
    }, Math.min(30_000, delay))
    timer.unref?.()
    this.coalesceTimers.set(target, timer)
  }

  recover(): void {
    for (const target of this.core.store.pendingWakeupTargets()) this.schedule(target)
  }

  // deliver() turns a blocked target away, so retry once whatever blocked it is over.
  scheduleFlush(targetSessionId: string): void {
    if (this.core.closed) return
    if (this.core.store.listPendingWakeups(targetSessionId).length) this.schedule(targetSessionId)
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.deliveries.values()])
  }

  listPendingWakeups(targetSessionId?: string): WakeupQueueItem[] {
    return this.core.store.listPendingWakeups(targetSessionId)
  }

  async flushWakeups(targetSessionId?: string): Promise<number> {
    if (this.core.closed) return 0

    const targets = targetSessionId ? [targetSessionId] : this.core.store.pendingWakeupTargets()
    let count = 0
    for (const target of targets) {
      if (this.deliveries.has(target)) continue
      const work = this.deliver(target)
      this.deliveries.set(target, work)
      try {
        count += await work
      } finally {
        this.deliveries.delete(target)
      }
    }
    return count
  }

  async waitForInlineResult(childId: string, timeoutMs: number): Promise<void> {
    this.holdSourceWakeups(childId)
    try {
      await this.runner?.waitForSessionIdle?.(childId, timeoutMs)
    } finally {
      this.releaseSourceWakeups(childId, null, false)
    }
  }

  /**
   * Holds back every wakeup this session raises, so a step of a running workflow cannot steer the
   * caller that is waiting for the workflow's own answer.
   */
  holdSourceWakeups(sessionId: string): void {
    this.heldSources.set(sessionId, (this.heldSources.get(sessionId) ?? 0) + 1)
  }

  /**
   * Ends one hold. With `collected`, whatever is still queued for `targetSessionId` from this
   * session was already in the caller's own reply, so it counts as delivered; otherwise it goes out
   * once, now that nobody is waiting for it.
   */
  releaseSourceWakeups(sessionId: string, targetSessionId: string | null, collected: boolean): void {
    const remaining = (this.heldSources.get(sessionId) ?? 1) - 1
    if (remaining > 0) {
      this.heldSources.set(sessionId, remaining)
      return
    }
    this.heldSources.delete(sessionId)
    if (!targetSessionId) return
    if (collected) {
      const stale = this.core.store.listPendingWakeups(targetSessionId)
        .filter(item => item.sourceSessionId === sessionId)
        .map(item => item.id)
      if (stale.length) this.core.store.markWakeupsDelivered(stale, this.core.nowMs())
      // The caller was told how this turn ended, so what the session says about it later is stale too.
      if (this.isStillWorking(sessionId)) this.answeredSources.add(sessionId)
      return
    }
    this.scheduleFlush(targetSessionId)
  }

  private isStillWorking(sessionId: string): boolean {
    if (this.core.executions.has(sessionId)) return true
    return this.core.store.getSession(sessionId)?.state === 'running'
  }

  /**
   * Marks a child's completion wakeup as delivered because the caller's own reply already carries
   * that result. Returns false when nothing matched, so an abandoned result still wakes the caller.
   */
  collectInlineResult(parentSessionId: string, child: HarnessSession): boolean {
    if (child.parentSessionId !== parentSessionId || child.state !== 'waiting' || !child.summary) return false
    const preview = child.summary.slice(0, 300)
    const completed = this.core.store.listPendingWakeups(parentSessionId).findLast(item =>
      item.kind === 'child_completed' && item.sourceSessionId === child.sessionId && item.payload.summary === preview)
    if (!completed) return false
    return this.core.store.markWakeupsDelivered([completed.id], this.core.nowMs()) > 0
  }

  /** Keeps a private source's own words out of a notice its target may not read. */
  private visiblePayload(target: HarnessSession, item: WakeupQueueItem): Record<string, unknown> {
    const source = item.sourceSessionId ? this.core.store.getSession(item.sourceSessionId) : null
    if (!source || canReadSessionText(delegationActor(target), source)) return item.payload
    const { summary: _summary, preview: _preview, ...rest } = item.payload
    return { ...rest, withheld: WITHHELD_RESULT }
  }

  private async deliver(tid: string): Promise<number> {
    // A child records its result before the execution unwinds. Let a synchronous caller take it first.
    const rawItems = this.core.store.claimWakeupBatch(tid, item => {
      if (!item.sourceSessionId || !this.heldSources.has(item.sourceSessionId)) return true
      this.schedule(tid)
      return false
    })
    if (!rawItems.length) return 0
    const now = this.core.nowMs()
    const answered = rawItems.filter(item => item.sourceSessionId && this.answeredSources.has(item.sourceSessionId))
    if (answered.length) {
      this.core.store.markWakeupsDelivered(answered.map(i => i.id), now)
      for (const item of answered) {
        if (item.sourceSessionId && !this.isStillWorking(item.sourceSessionId)) {
          this.answeredSources.delete(item.sourceSessionId)
        }
      }
      if (answered.length === rawItems.length) {
        if (this.core.store.listPendingWakeups(tid).length) this.schedule(tid)
        return 0
      }
    }
    // Deduplicate items sharing the same dedupeKey while keeping full provenance count
    const seenKeys = new Set<string>()
    const coalesced: WakeupQueueItem[] = []
    for (const it of rawItems.filter(item => !answered.includes(item))) {
      if (it.dedupeKey) {
        if (seenKeys.has(it.dedupeKey)) continue
        seenKeys.add(it.dedupeKey)
      }
      coalesced.push(it)
    }

    if (!this.runner && !this.core.chiefContinuation) return 0
    const target = this.core.store.getSession(tid)
    if (!target || target.state === 'stopped' || target.state === 'blocked') return 0
    const run = this.core.store.getRun(target.runId)
    if (!run || run.state === 'stopped' || run.outboxFrozen) return 0

    const canExecuteTarget =
      (extractCanonicalRuntimeId(target.runtimeId) === 'internal' &&
        !isExternalCliRuntime(target.runtimeId) &&
        Boolean(this.core.modelPort)) ||
      Boolean(this.core.resolveRuntimeAdapter(target.runtimeId))

    const lines = coalesced.map((c) => {
      const src = c.sourceSessionId ? `from=${c.sourceSessionId}` : 'source=system'
      return `- [${c.kind}] (${src}): ${JSON.stringify(this.visiblePayload(target, c))}`
    })
    const notice =
      coalesced.length === 1
        ? `Wakeup event [${coalesced[0]!.kind}]: ${lines[0]}`
        : `Coalesced wakeup batch (${coalesced.length} events):\n${lines.join('\n')}`

    if ((target.kind === 'chief' && this.core.chiefContinuation && target.state === 'running') ||
        (target.state === 'waiting' && this.core.executions.has(tid))) {
      this.schedule(tid)
      return 0
    }
    if (target.state === 'running' && this.runner) {
      await this.runner.steerSession(tid, notice, 'steer')
    } else if (
      target.kind === 'chief' &&
      target.state === 'waiting' &&
      this.core.chiefContinuation &&
      !this.core.executions.has(tid)
    ) {
      await this.core.chiefContinuation(tid, coalesced)
    } else if (target.state === 'waiting' && this.runner && canExecuteTarget && !this.core.executions.has(tid)) {
      await this.runner.launchSession(tid, { prompt: notice })
    } else {
      return 0
    }
    const delivered = this.core.store.markWakeupsDelivered(rawItems.map(i => i.id), now)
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

    if (this.core.store.listPendingWakeups(tid).length) this.schedule(tid)
    return delivered
  }

  close(): void {
    for (const timer of this.coalesceTimers.values()) {
      clearTimeout(timer)
    }
    this.coalesceTimers.clear()
    this.answeredSources.clear()
  }

  // ---- Board & Peer Messaging (I3 + L4 Redaction) ----

  postBoard(input: PostBoardInput): ReturnType<HarnessStore['postBoardMessage']> {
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
      topic: input.topic,
      kind: input.kind,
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

    const recipient = input.wakeRecipient !== false && msg.toSessionId ? this.core.store.getSession(msg.toSessionId) : null
    if (recipient && recipient.sessionId !== input.fromSessionId && canSessionReadTaint(recipient, msg.taintTags)) {
      this.enqueueWakeup({
        targetSessionId: recipient.sessionId,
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

    for (const msg of allMessages) {
      if (!canSessionReadTaint(reader, msg.taintTags)) {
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

  wait(input: WaitConditionInput): Promise<WaitResult> {
    return waitForMailboxCondition(this.core, (req) => this.readBoard(req), input)
  }

  // ---- 5-Tier Addressing & Anti-Loop Bounded Handoff ----

  resolveAddressingTarget(input: {
    runId: string
    owner: string
    target: string
  }): AddressingResolution | null {
    return resolveAddressingTargetInCore(this.core, input)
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

    const work = executeMailboxHandoff(
      {
        core: this.core,
        runner: this.runner,
        spawner: this.spawner,
        postBoard: (req) => this.postBoard(req),
      },
      input,
      run,
      deliveryKey,
    )
    this.core.inflightHandoffs.set(inflightKey, work)
    try {
      return await work
    } finally {
      if (this.core.inflightHandoffs.get(inflightKey) === work) {
        this.core.inflightHandoffs.delete(inflightKey)
      }
    }
  }
}

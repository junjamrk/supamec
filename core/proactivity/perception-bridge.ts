import type { SourceFrame } from '../perception/pipeline.ts'
import { SystemClock, type Clock } from '../clock.ts'
import { attentionTriageBudgetSql } from '../storage/migrations/050-attention.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { VoiceMeetingTranscript } from '../pack-ports.ts'
import type { DatabaseSync } from 'node:sqlite'
import { PerceptionEngine, type IngestResult } from '../perception/engine.ts'
import type {
  AudienceScope,
  FeedbackSignal,
  SituationClaimRecord,
  WorkflowStateKind,
} from '../perception/types.ts'
import { AttentionEngine } from './attention.ts'
import type { DeferredAgencyCoordinator } from './deferred-agency.ts'
import {
  convertInboundToPerceptionEvent,
  createBudgetedModelAdapter,
  collectAssimilatedIds,
  resolveDayBucket,
  writeOwnerVerifiedRecords,
  type BridgeIngestResult,
  type BridgePresenceInput,
  type InboundChangeInput,
  type OwnerVerifiedRegistrationInput,
  type PerceptionBridgeDeps,
  type PerceptionStatsSnapshot,
  type ReleaseBoundaryKind,
} from './perception-bridge-helpers.ts'
import type { UnifiedLoopLedger } from './unified-loops.ts'

export type {
  BridgeIngestResult,
  BridgePresenceInput,
  InboundChangeInput,
  OwnerVerifiedRegistrationInput,
  PerceptionBridgeDeps,
  PerceptionStatsSnapshot,
  ReleaseBoundaryKind,
}

const DEFAULT_TRIAGE_DAILY_BUDGET = 100
const DEFAULT_TRIAGE_BURST_CAPACITY = 25
const DEFAULT_TRIAGE_REFILL_PER_EVENT = 0.1
export class PerceptionBridge {
  readonly engine: PerceptionEngine
  private readonly db: DatabaseSync
  private readonly owner: string
  private readonly openLoops: UnifiedLoopLedger
  private readonly attentionEngine: AttentionEngine
  private readonly deferredAgency?: DeferredAgencyCoordinator
  private readonly clockMs: () => number
  private readonly onSseEvent?: (event: string, data: unknown) => void
  private readonly triageDailyBudget: number
  private readonly triageBurstCapacity: number
  private readonly triageRefillPerEvent: number
  private savepointSeq = 0
  private totalIngestedCount = 0
  private zeroTokenCount = 0
  private triageModelCallsCount = 0
  private lastReleaseBoundary: ReleaseBoundaryKind | undefined

  private readonly clock: Clock
  private readonly batchDelayMs: number
  private readonly onError: (error: unknown) => void
  private readonly pendingTimers = new Map<string, () => void>()
  private readonly flushing = new Map<string, Promise<BridgeIngestResult>>()
  private readonly meetingSegments = new Map<string, Promise<unknown>>()
  private closed = false

  /** Wakes when the gray-zone batch is due or the earliest open sub-thread goes idle, never on a fixed beat. */
  private scheduleFlush(owner: string): void {
    if (this.closed || this.pendingTimers.has(owner)) return
    const now = this.clockMs()
    const due = this.engine.disentangler.nextSettleAt(owner, now)
    if (due === null) return
    const delay = Math.max(this.batchDelayMs, due - now)
    this.pendingTimers.set(owner, this.clock.schedule(delay, async () => {
      this.pendingTimers.delete(owner)
      if (this.closed) return
      try { await this.runFlush(owner, this.clockMs()) } catch (error) { if (!this.closed) this.onError(error) }
    }))
  }

  private ensureBudgetDay(day: string): void {
    this.db.prepare('INSERT OR IGNORE INTO attention_triage_budget(owner,day,used,burst) VALUES(?,?,0,?)')
      .run(this.owner,day,this.triageBurstCapacity)
  }

  constructor(deps: PerceptionBridgeDeps) {
    this.clock = deps.clock ?? new SystemClock()
    this.batchDelayMs = Math.max(1, deps.microBatchDelayMs ?? 2_500)
    this.onError = deps.onError ?? ((error) => console.error(error))
    this.db = deps.db
    this.owner = deps.owner
    this.openLoops = deps.openLoops
    this.attentionEngine = deps.attentionEngine
    this.deferredAgency = deps.deferredAgency
    this.clockMs = deps.clockMs ?? (() => Date.now())
    this.onSseEvent = deps.onSseEvent
    this.triageDailyBudget = Math.max(0, Math.floor(deps.triageDailyBudget ?? DEFAULT_TRIAGE_DAILY_BUDGET))
    this.triageBurstCapacity = Math.max(0, Math.min(this.triageDailyBudget, Math.floor(deps.triageBurstCapacity ?? DEFAULT_TRIAGE_BURST_CAPACITY)))
    this.triageRefillPerEvent = Math.max(0, deps.triageRefillPerEvent ?? DEFAULT_TRIAGE_REFILL_PER_EVENT)
    this.db.exec(attentionTriageBudgetSql)
    const modelPort = deps.triageModel
      ? createBudgetedModelAdapter(deps.triageModel, {
          clockMs: this.clockMs,
          reserveCall: now => {
            const day = resolveDayBucket(now)
            this.ensureBudgetDay(day)
            const reserved = this.db.prepare(`UPDATE attention_triage_budget SET used=used+1,burst=burst-1
              WHERE owner=? AND day=? AND used<? AND burst>=1`).run(this.owner,day,this.triageDailyBudget)
            if (reserved.changes) this.triageModelCallsCount++
            return Boolean(reserved.changes)
          },
        })
      : undefined
    this.engine = new PerceptionEngine({ authorizeSharedMatter: deps.authorizeSharedMatter, vocabulary: deps.vocabulary,
      claimsStore: deps.claimsStore, loopLedger: this.openLoops, db: this.db,
      defaultOwner: this.owner, model: modelPort })

  }

  /** Urgent loops that clear the notification policy ping the inbox; the rest wait in the digest. */
  private deliverUrgent(res: IngestResult): string[] {
    const interrupted: string[] = []
    for (const urgent of res.urgentLoops) {
      if (this.attentionEngine.routeUrgentLoop(urgent, res.workflowState) !== 'interrupt') continue
      const { loop } = urgent
      interrupted.push(loop.loopId)
      this.onSseEvent?.('perception.urgent_loop', {
        owner: loop.owner, loopId: loop.loopId, title: loop.title, priority: loop.priority, isP0: urgent.isP0, timestampMs: urgent.atMs,
      })
    }
    return interrupted
  }

  private runSyncSavepoint<T>(fn: () => T): T {
    if (this.closed) throw new Error('Perception bridge is closed')
    const sp = `sp_pb_${++this.savepointSeq}`
    this.db.exec(`SAVEPOINT ${sp}`)
    try {
      const res = fn()
      this.db.exec(`RELEASE ${sp}`)
      return res
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`)
      } catch {
        // ignore secondary rollback errors
      }
      throw err
    }
  }

  async ingestVoiceTranscript(transcript: VoiceMeetingTranscript): Promise<void> {
    const participants = [...new Set(transcript.participants ?? transcript.segments.map(segment => segment.speaker))]
    const started = Date.parse(transcript.startedAtIso)
    // Older clients permit unparseable dates. Keep their events deterministic across retries.
    const startMs = Number.isFinite(started) ? started : 0
    const segments = [...transcript.segments].sort((a, b) => a.startMs - b.startMs)
    for (const [index, segment] of segments.entries()) {
      if (!segment.text.trim()) continue
      const identity = [transcript.owner, transcript.meetingId, segment.track ?? '', segment.speaker, segment.startMs, segment.seq ?? '', segment.text]
      const eventId = 'voice_segment_' + createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 32)
      const pending = this.meetingSegments.get(eventId)
      if (pending) { await pending; continue }
      const speaker = segment.speaker.trim().toLowerCase()
      const ingestion = this.engine.ingest({
        kind: 'meeting', eventId, owner: transcript.owner, meetingId: transcript.meetingId,
        title: transcript.title, speakerId: segment.speaker, text: segment.text, attendeeIds: participants,
        isSelf: segment.track === 'self' || speaker === (transcript.selfSpeaker ?? transcript.owner).trim().toLowerCase()
          || speaker === 'self' || speaker === 'me',
        timestampMs: startMs + segment.startMs, meetingEnded: index === segments.length - 1,
        audienceScope: `group:meeting:${transcript.meetingId}`,
      }, { runSyncCommit: fn => this.runSyncSavepoint(fn) })
      this.meetingSegments.set(eventId, ingestion)
      try { this.deliverUrgent(await ingestion) } finally { this.meetingSegments.delete(eventId) }
    }
  }

  async ingestInboundChange(input: InboundChangeInput, sourceFrame?: SourceFrame): Promise<BridgeIngestResult> {
    const { event, immediateFlush } = convertInboundToPerceptionEvent(this.owner, input)
    const callsBefore = this.triageModelCallsCount
    const txStartMs = this.clockMs()
    const targetOwner = event.owner || this.owner
    const sinceMs = Math.min(txStartMs, event.timestampMs)
    let projected: { loopIds: string[]; claimIds: string[] } = { loopIds: [], claimIds: [] }
    this.totalIngestedCount += 1
    const day = resolveDayBucket(txStartMs)
    this.ensureBudgetDay(day)
    this.db.prepare('UPDATE attention_triage_budget SET burst=min(?,burst+?) WHERE owner=? AND day=?')
      .run(this.triageBurstCapacity,this.triageRefillPerEvent,this.owner,day)
    const res = await this.engine.ingest(event, {
      immediateFlush, sourceFrame,
      runSyncCommit: (fn) => this.runSyncSavepoint(fn),
      afterSyncCommit: (syncRes) => {
        projected = collectAssimilatedIds({
          engine: this.engine,
          owner: targetOwner,
          res: syncRes,
          sinceMs,
        })
      },
    })
    if (event.kind === 'chat' && this.engine.disentangler.hasPending(targetOwner)) this.scheduleFlush(targetOwner)
    const interruptedLoopIds = this.deliverUrgent(res)
    const zeroToken = this.triageModelCallsCount === callsBefore
    if (zeroToken) this.zeroTokenCount += 1
    return {
      ...res,
      zeroToken,
      disposition: res.disposition ?? 'assimilated',
      projectedLoopIds: projected.loopIds,
      projectedClaimIds: projected.claimIds,
      interruptedLoopIds,
    }
  }

  /** Explicit flush: closes every open sub-thread (shutdown, tests, owner-triggered refresh). */
  flushMicroBatch(owner = this.owner): Promise<BridgeIngestResult> {
    return this.runFlush(owner)
  }

  private runFlush(owner: string, settledAtMs?: number): Promise<BridgeIngestResult> {
    this.pendingTimers.get(owner)?.()
    this.pendingTimers.delete(owner)
    const running = this.flushing.get(owner)
    if (running) return running
    const flush = this.flushPending(owner, settledAtMs).finally(() => {
      this.flushing.delete(owner)
      if (!this.closed && this.engine.disentangler.hasPending(owner)) this.scheduleFlush(owner)
    })
    this.flushing.set(owner, flush)
    return flush
  }

  private async flushPending(owner: string, settledAtMs?: number): Promise<BridgeIngestResult> {
    const callsBefore = this.triageModelCallsCount
    let projected: { loopIds: string[]; claimIds: string[] } = { loopIds: [], claimIds: [] }
    const res = await this.engine.flushWarmMicroBatch(owner, {
      ...(settledAtMs === undefined ? {} : { nowMs: settledAtMs }),
      runSyncCommit: (fn) => this.runSyncSavepoint(fn),
      afterSyncCommit: (syncRes) => {
        projected = collectAssimilatedIds({
          engine: this.engine,
          owner,
          res: syncRes,
          sinceMs: 0,
        })
      },
    })
    const interruptedLoopIds = this.deliverUrgent(res)
    const zeroToken = this.triageModelCallsCount === callsBefore
    return {
      ...res,
      zeroToken,
      disposition: res.disposition ?? 'warm_flush',
      projectedLoopIds: projected.loopIds,
      projectedClaimIds: projected.claimIds,
      interruptedLoopIds,
    }
  }

  registerOwnerVerified(input: OwnerVerifiedRegistrationInput): Promise<{
    situationClaim: SituationClaimRecord | null
    kbClaimId: string | null
    loopId: string | null
  }> {
    const owner = input.owner ?? this.owner
    const now = input.nowMs ?? this.clockMs()
    return Promise.resolve(
      this.runSyncSavepoint(() =>
        writeOwnerVerifiedRecords({
          engine: this.engine,
          input,
          owner,
          now,
        }),
      ),
    )
  }

  async onOutboundSelfReply(input: {
    owner?: string
    stream: string
    conversationId?: string
    situationId?: string
    replyToEventId?: string
    audienceScope?: AudienceScope
    accountId?: string
    msgTs?: number
    messageId?: string
    text?: string
    nowMs?: number
  }): Promise<{ clearedLoopIds: string[]; abortedPreResearchCount: number; elapsedMs: number }> {
    const t0 = Date.now()
    const owner = input.owner ?? this.owner
    const now = input.nowMs ?? input.msgTs ?? this.clockMs()
    const convId = input.conversationId ?? input.stream
    const deferredCancel = this.deferredAgency?.cancelOnOwnerReplyWithDetails({
      owner,
      conversationId: convId,
      stream: input.stream,
      nowMs: now,
    }) ?? { cancelled: false, abortedCount: 0, cancelledCardIds: [] }

    const cleared = input.replyToEventId && input.text?.trim()
      ? this.openLoops.applyThreadMessage({
          owner, stream: input.stream, accountId: input.accountId, direction: 'out', msgTs: input.msgTs ?? now, text: input.text,
          messageId: input.messageId, entityKeys: [input.replyToEventId],
        }).affectedLoops.map(loop => loop.loopId)
      : []
    if (input.text?.trim()) {
      await this.engine.ingest({
        kind: 'chat',
        eventId: input.messageId ?? `self_${randomUUID().slice(0, 12)}`,
        owner,
        streamId: input.stream,
        audienceScope: input.audienceScope ?? 'local_private',
        sensitivity: !input.audienceScope || input.audienceScope === 'local_private' ? 'l4' : 'normal',
        replyToEventId: input.replyToEventId,
        accountId: input.accountId,
        senderId: owner,
        senderKind: 'human',
        isSelf: true,
        text: input.text,
        timestampMs: input.msgTs ?? now,
      }, {
        immediateFlush: true,
        skipModel: true,
        runSyncCommit: (fn) => this.runSyncSavepoint(fn),
      })
    }

    this.runSyncSavepoint(() => {
      return this.openLoops.handleOutboundSelfReply({
        owner,
        stream: input.stream,
        ...(input.situationId ? { situationId: input.situationId } : {}),
        msgTs: input.msgTs ?? now,
        messageId: input.messageId,
        text: input.text,
        nowMs: now,
      })
    })

    this.onSseEvent?.('cancelled_oob', {
      owner,
      stream: input.stream,
      clearedLoopIds: cleared,
      abortedPreResearchCount: deferredCancel.abortedCount,
      timestampMs: now,
    })
    return { clearedLoopIds: cleared, abortedPreResearchCount: deferredCancel.abortedCount, elapsedMs: Date.now() - t0 }
  }

  async recordPresence(input: BridgePresenceInput): Promise<{ workflowState: WorkflowStateKind; triggeredBoundary: ReleaseBoundaryKind | null }> {
    const owner = input.owner ?? this.owner
    const now = input.timestampMs ?? this.clockMs()
    const frontApp = String(input.frontApp ?? input.front_app ?? '').trim()
    const micActive = Boolean(input.micActive ?? input.micBusy ?? false)
    const repoPath = input.repoPath ?? input.activeRepoPath ?? null
    const idleSeconds = Math.max(0, Number(input.idleSeconds ?? 0) || 0)
    const locked = Boolean(input.locked)

    const res = await this.engine.ingest({
      kind: 'presence',
      owner,
      timestampMs: now,
      frontApp,
      windowTitle: input.windowTitle ?? null,
      activeUrl: input.activeUrl ?? null,
      repoPath,
      gitBranch: input.gitBranch ?? null,
      axErrorSnippet: input.axErrorSnippet ?? null,
      idleSeconds,
      micActive,
      inMeeting: Boolean(input.inMeeting || input.inCalendarMeetingId),
      gitChanged: Boolean(input.gitChanged),
      locked,
      inCalendarMeetingId: input.inCalendarMeetingId ?? null,
      focusMode: input.focusMode ?? input.focus ?? null,
    }, {
      runSyncCommit: (fn) => this.runSyncSavepoint(() => {
        this.attentionEngine.recordPresenceSnapshot(owner, {
          frontApp,
          focus: input.focus ?? input.focusMode ?? '',
          inMeeting: Boolean(input.inMeeting || input.inCalendarMeetingId),
          micActive,
          charging: input.charging ?? null,
          batteryPercent: input.batteryPercent ?? null,
          locked,
          idleSeconds,
          canNotify: input.canNotify ?? true,
          source: input.source ?? 'state_probe',
          updatedAt: now,
        }, now)
        return fn()
      }),
    })

    const triggeredBoundary = res.triggeredBoundary ?? null
    if (triggeredBoundary) this.onReleaseBoundary(triggeredBoundary)
    return { workflowState: res.workflowState, triggeredBoundary }
  }

  /** A natural break in the owner's work (commit, agent done, focus change); shown in the perception stats. */
  onReleaseBoundary(boundary: ReleaseBoundaryKind): void {
    this.lastReleaseBoundary = boundary
  }

  recordFeedback(signal: FeedbackSignal): void {
    this.engine.recordFeedback(signal)
  }

  getPerceptionStats(owner = this.owner): PerceptionStatsSnapshot {
    const disStats = this.engine.disentangler.getStats()
    const { workflowState } = this.engine.presence.getCurrentState(owner)
    const total = this.totalIngestedCount
    return {
      phaticCollapsedCount: disStats.phaticFoldedCount,
      stateLabel: workflowState,
      totalIngestedCount: total,
      zeroTokenCount: this.zeroTokenCount,
      triageModelCallsCount: this.triageModelCallsCount,
      deterministicRatio: total > 0 ? Number((this.zeroTokenCount / total).toFixed(4)) : 1,
      ...(this.lastReleaseBoundary ? { releaseBoundary: this.lastReleaseBoundary } : {}),
    }
  }

  close(): void {
    this.closed = true
    for (const cancel of this.pendingTimers.values()) cancel()
    this.pendingTimers.clear()
    this.engine.close()
  }
}

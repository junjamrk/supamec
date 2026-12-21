import type { SourceFrame } from '../perception/pipeline.ts'
import { SystemClock, type Clock } from '../clock.ts'
import type { MatterEvidence } from '../perception/graph/situation-graph.ts'
import { chatEpisodeId, type ChatEvidence } from '../perception/ingest/disentangler.ts'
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
  collectAssimilatedIds,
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

export interface ReadingEvidence extends ChatEvidence {
  owner: string
  isSelf: boolean
  msgTs: number
  replyTo?: string | null
  artifact?: Extract<MatterEvidence, { kind: 'artifact' }>
  sameMatter?: MatterEvidence
  promote?: string
  answered: boolean
}

export class PerceptionBridge {
  readonly engine: PerceptionEngine
  private readonly db: DatabaseSync
  private readonly owner: string
  private readonly openLoops: UnifiedLoopLedger
  private readonly attentionEngine: AttentionEngine
  private readonly deferredAgency?: DeferredAgencyCoordinator
  private readonly clockMs: () => number
  private readonly onSseEvent?: (event: string, data: unknown) => void
  private savepointSeq = 0
  private totalIngestedCount = 0
  private zeroTokenCount = 0
  private lastReleaseBoundary: ReleaseBoundaryKind | undefined

  private readonly clock: Clock
  private readonly batchDelayMs: number
  private readonly onError: (error: unknown) => void
  private readonly pendingTimers = new Map<string, () => void>()
  private readonly flushing = new Map<string, Promise<BridgeIngestResult>>()
  private readonly meetingSegments = new Map<string, Promise<unknown>>()
  private closed = false

  /** Connector events commit immediately. Standalone inputs flush once per configured window. */
  private scheduleFlush(owner: string): void {
    if (this.closed || this.pendingTimers.has(owner)) return
    this.pendingTimers.set(owner, this.clock.schedule(this.batchDelayMs, async () => {
      this.pendingTimers.delete(owner)
      if (this.closed) return
      try { await this.runFlush(owner) } catch (error) { if (!this.closed) this.onError(error) }
    }))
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
    this.engine = new PerceptionEngine({ people: deps.people, authorizeSharedMatter: deps.authorizeSharedMatter, vocabulary: deps.vocabulary,
      claimsStore: deps.claimsStore, loopLedger: this.openLoops, db: this.db,
      defaultOwner: this.owner })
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

  private pendingEvidence(owner: string, source: ChatEvidence): boolean {
    if (this.engine.disentangler.hasEvidence(owner, source)) return true
    if (!source.accountId) return false
    // Archive receipt and projection scheduling are atomic, but a fast judge can finish first.
    return !!this.db.prepare(`SELECT 1 FROM reading_items r JOIN pending_inbound_projections p
      ON p.source=r.source AND p.member=r.member AND p.event=r.event AND p.grant_version=r.version
      WHERE r.owner=? AND r.member=? AND r.stream=? AND r.event=?
        AND NOT EXISTS (SELECT 1 FROM situation_episodes WHERE episode_id=? AND owner=?) LIMIT 1`)
      .get(owner, source.accountId, source.stream, source.eventId, chatEpisodeId(owner, source), owner)
  }

  /** Called only after a complete, authorized reading. An unavailable judgment stays in the reading queue. */
  applyReading(input: ReadingEvidence): 'applied' | 'waiting' {
    const { owner, sameMatter } = input
    const reply = input.answered && input.replyTo
    if ((sameMatter || input.promote || reply) && this.pendingEvidence(owner, input)) return 'waiting'
    if (reply && this.pendingEvidence(owner, { accountId: input.accountId, stream: input.stream, eventId: reply })) return 'waiting'
    if (sameMatter && sameMatter.kind !== 'artifact' && this.pendingEvidence(owner, sameMatter)) return 'waiting'
    this.runSyncSavepoint(() => {
      if (input.replyTo && input.answered) {
        this.openLoops.applyThreadMessage({
          owner, accountId: input.accountId, stream: input.stream, direction: input.isSelf ? 'out' : 'in',
          msgTs: input.msgTs, messageId: input.eventId, entityKeys: [input.replyTo], answered: input.answered,
        })
      }
      if (sameMatter) this.engine.graph.bindReading(owner, input.artifact ?? input, sameMatter, input.msgTs)
      if (input.promote) this.engine.graph.promoteReading(owner, input.artifact ?? input, input.promote)
    })
    return 'applied'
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
    const txStartMs = this.clockMs()
    const targetOwner = event.owner || this.owner
    const sinceMs = Math.min(txStartMs, event.timestampMs)
    let projected: { loopIds: string[]; claimIds: string[] } = { loopIds: [], claimIds: [] }
    this.totalIngestedCount += 1
    const res = await this.engine.ingest(event, {
      immediateFlush: immediateFlush || 'row' in input, sourceFrame,
      runSyncCommit: (fn) => this.runSyncSavepoint(fn),
      afterSyncCommit: (syncRes) => {
        projected = collectAssimilatedIds({
          engine: this.engine,
          owner: targetOwner,
          event,
          res: syncRes,
          sinceMs,
        })
      },
    })
    if (event.kind === 'chat' && this.engine.disentangler.hasPending(targetOwner)) this.scheduleFlush(targetOwner)
    const interruptedLoopIds = this.deliverUrgent(res)
    this.zeroTokenCount += 1
    return {
      ...res,
      zeroToken: true,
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

  private runFlush(owner: string): Promise<BridgeIngestResult> {
    this.pendingTimers.get(owner)?.()
    this.pendingTimers.delete(owner)
    const running = this.flushing.get(owner)
    if (running) return running
    const flush = this.flushPending(owner).finally(() => {
      this.flushing.delete(owner)
      if (!this.closed && this.engine.disentangler.hasPending(owner)) this.scheduleFlush(owner)
    })
    this.flushing.set(owner, flush)
    return flush
  }

  private async flushPending(owner: string): Promise<BridgeIngestResult> {
    let projected: { loopIds: string[]; claimIds: string[] } = { loopIds: [], claimIds: [] }
    const res = await this.engine.flushWarmMicroBatch(owner, {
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
    return {
      ...res,
      zeroToken: true,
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

    // Sending or seeing a reply cancels work in progress. It does not prove that the request was answered.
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
        runSyncCommit: (fn) => this.runSyncSavepoint(fn),
      })
    }

    const { clearedLoopIds: cleared } = this.runSyncSavepoint(() => {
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
    const { workflowState } = this.engine.presence.getCurrentState(owner)
    const total = this.totalIngestedCount
    return {
      phaticCollapsedCount: 0,
      stateLabel: workflowState,
      totalIngestedCount: total,
      zeroTokenCount: this.zeroTokenCount,
      triageModelCallsCount: 0,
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

import { plainText, type Change } from '../domain.ts'
import type { CardRouter, CardRouteOutcome } from '../derive/card-router.ts'
import type { AmbientBatchEvaluationResult, AmbientJudge } from '../proactivity/ambient-judge.ts'
import type { StreamDisentangler } from './ingest/disentangler.ts'
import type { ChatPerceptionEvent, PerceptionEvent, ProactiveProposal, ReleaseBoundaryKind,
  SituationRecord, StructuredModelPort, WorkflowStateKind } from './types.ts'
import type { PerceptionEngine } from './engine.ts'

/** The account receipt is checked by the connector before it supplies this frame. */
export interface SourceFrame {
  row: Change
  owner: string
  receivedAt: number
  grant?: { connector: string; member: string; version: string }
  listening?: string
  cards?: CardRouter
  ambient: AmbientJudge
  cardOutcome?: CardRouteOutcome
  ambientOutcome?: AmbientBatchEvaluationResult
}

function recognize(frame: SourceFrame, suppressed: boolean) {
  const { row, ambient, owner, receivedAt: nowMs } = frame
  const card = frame.cards?.recognize(row)
  if (row.isSelf || row.kind !== 'message.created' || suppressed ||
      !ambient.shouldObserveRoom(owner, row.stream, frame.listening)) return { card, observed: false }

  if (frame.listening === 'every_message' && ambient.getStreamPolicy(owner, row.stream).rawGroupPolicy === 'inherit') {
    ambient.setGroupPolicy(owner, row.stream, { groupPolicy: 'every_message', nowMs })
  }
  const mentions = (row.content?.blocks ?? []).flatMap(block =>
    block.type === 'text' ? block.spans.flatMap(span => span.type === 'mention' ? [span.ref] : []) : [])
  const observation = ambient.observeMessage({
    owner, stream: row.stream, eventId: row.id, senderId: row.author, authorKind: row.authorKind,
    sourceTimeMs: Date.parse(row.occurredAt), text: row.content ? plainText(row.content) : '',
    mentions, replyTo: row.replyTo ?? undefined, nowMs,
    ...(frame.grant ? { grant: frame.grant } : {}),
  })
  return { card, observed: observation.accepted }
}

/** Card recognition is deterministic. Human observations may instead wait for the room batch. */
async function preparePerceptionEvent(event: PerceptionEvent, threads: StreamDisentangler, frame?: SourceFrame) {
  const segment = event.kind === 'chat' ? threads.ingestChat(event) : undefined
  if (!frame) return segment
  const suppressed = frame.row.authorKind === 'human' &&
    (segment?.disposition === 'phatic_folded' || segment?.disposition === 'noise_dropped')
  const { card, observed } = recognize(frame, suppressed)
  if (observed) {
    frame.ambientOutcome = await frame.ambient.evaluateRoom(frame.owner, frame.row.stream, { nowMs: frame.receivedAt })
  }
  if (card) frame.cardOutcome = frame.cards?.dispose(frame.row, card, frame.receivedAt)
  return segment
}

export interface IngestResult {
  workflowState: WorkflowStateKind
  triggeredBoundary?: ReleaseBoundaryKind | null
  assimilatedSituations: SituationRecord[]
  emittedProposals: ProactiveProposal[]
  cancelledProposalIds: string[]
  disposition?: string
}

export interface IngestOptions {
  sourceFrame?: SourceFrame
  immediateFlush?: boolean
  skipModel?: boolean
  runSyncCommit?: <T>(fn: () => T) => T
  afterSyncCommit?: (res: IngestResult) => void
}

type PipelineServices = Pick<PerceptionEngine, 'defaultOwner' | 'disentangler' | 'graph' | 'attention' | 'presence' | 'pullContext'>

export class PerceptionPipeline {
  private readonly host: PipelineServices
  private model?: StructuredModelPort
  private readonly rawChatById = new Map<string, ChatPerceptionEvent>()
  private readonly maxRawChatCacheSize: number
  private closed = false

  constructor(host: PipelineServices, model?: StructuredModelPort, maxRawChatCacheSize = 2000) {
    this.host = host
    this.model = model
    this.maxRawChatCacheSize = Math.max(1, Math.floor(maxRawChatCacheSize))
  }

  setModelPort(model?: StructuredModelPort): void { this.model = model }

  close(): void {
    this.closed = true
    this.rawChatById.clear()
  }

  getRawChatCacheSize(): number {
    return this.rawChatById.size
  }

  private rememberRawChat(event: ChatPerceptionEvent): void {
    const key = JSON.stringify([event.owner, event.accountId, event.streamId, event.eventId])
    this.rawChatById.delete(key)
    this.rawChatById.set(key, event)
    while (this.rawChatById.size > this.maxRawChatCacheSize) {
      const oldestKey = this.rawChatById.keys().next().value
      if (oldestKey === undefined) break
      this.rawChatById.delete(oldestKey)
    }
  }

  private takeRawChat(eventId: string): ChatPerceptionEvent | undefined {
    const found = this.rawChatById.get(eventId)
    if (found !== undefined) {
      this.rawChatById.delete(eventId)
    }
    return found
  }

  async ingest(
    event: PerceptionEvent,
    opts: IngestOptions = {},
  ): Promise<IngestResult> {
    if (this.closed) throw new Error('PerceptionEngine is closed')
    const owner = event.owner || this.host.defaultOwner
    const syncWrap = opts.runSyncCommit ?? (<T>(fn: () => T) => fn())
    const assimilatedSituations: SituationRecord[] = []
    const emittedProposals: ProactiveProposal[] = []
    const cancelledProposalIds: string[] = []

    if (event.kind === 'chat') {
      const grant = opts.sourceFrame?.grant
      if (grant && grant.member === event.accountId && opts.sourceFrame?.row.id === event.eventId) event = { ...event, grantVersion: grant.version }
      this.rememberRawChat(event)
    }
    const segment = await preparePerceptionEvent(event, this.host.disentangler, opts.sourceFrame)

    if (event.kind === 'presence') {
      const result: IngestResult = syncWrap(() => {
        const pres = this.host.presence.ingestPresence(event)
        if (pres.resumedFromCold && pres.contextKey) {
          const ctx = this.host.pullContext({
            owner,
            focusQuery: pres.contextKey,
            gitBranch: event.gitBranch ?? undefined,
            repoPath: event.repoPath ?? undefined,
            caller: 'owner',
          })
          const topSit = ctx.matchedSituations[0] ?? null
          if (topSit) {
            const prop = this.host.attention.emitWorkflowBoundaryProposal({
              owner,
              situationId: topSit.situationId,
              workflowState: pres.workflowState,
              contextKey: pres.contextKey,
              summaryTitle: `切回上下文 [${pres.contextKey}]: ${topSit.title.slice(0, 48)}`,
              rationale: `检测到重返冷态工作分支/文档，关联 ${ctx.openLoops.length} 项未决待办与 ${ctx.activeClaims.length} 条有效结论`,
              evidenceRefs: [topSit.situationId],
              nowMs: event.timestampMs,
            })
            if (prop) emittedProposals.push(prop)
          }
        } else if (pres.workflowState === 'STUCK_THRASHING') {
          const prop = this.host.attention.emitWorkflowBoundaryProposal({
            owner,
            situationId: null,
            workflowState: 'STUCK_THRASHING',
            contextKey: pres.contextKey,
            summaryTitle: `排障辅助就绪${event.axErrorSnippet ? `: ${event.axErrorSnippet.slice(0, 40)}` : ''}`,
            rationale: '检测到高频 IDE/终端/浏览器往返切换与报错特征，已静默聚合排障上下文',
            evidenceRefs: pres.contextKey ? [pres.contextKey] : [],
            nowMs: event.timestampMs,
          })
          if (prop) emittedProposals.push(prop)
        }
        const out: IngestResult = {
          workflowState: pres.workflowState,
          triggeredBoundary: pres.triggeredBoundary,
          assimilatedSituations,
          emittedProposals,
          cancelledProposalIds,
          disposition: 'presence_updated',
        }
        opts.afterSyncCommit?.(out)
        return out
      })
      return result
    }

    const { workflowState, activePostMeetingId } = this.host.presence.getCurrentState(owner)
    const activeModel = opts.skipModel ? undefined : this.model

    if (event.kind === 'chat') {
      if (!segment) throw new Error('Missing chat segment')
      const warmEpisodes = opts.immediateFlush ? await this.host.disentangler.flushAll(activeModel, owner) : []
      const allEpisodes = [...segment.flushedEpisodes, ...warmEpisodes]
      return await this.commitEpisodesSequentially(allEpisodes, activePostMeetingId, workflowState, activeModel, segment.disposition, syncWrap, opts.afterSyncCommit)
    }

    if (event.kind === 'artifact') {
      const preEpisodes = await this.host.disentangler.flushAll(activeModel, owner)
      const preRes = await this.commitEpisodesSequentially(preEpisodes, activePostMeetingId, workflowState, activeModel, 'artifact_assimilated', syncWrap)
      assimilatedSituations.push(...preRes.assimilatedSituations)
      emittedProposals.push(...preRes.emittedProposals)
      cancelledProposalIds.push(...preRes.cancelledProposalIds)

      const preparedArt = await this.host.graph.assimilateArtifact(event, activeModel)
      return syncWrap(() => {
        assimilatedSituations.push(preparedArt.situation)
        const gated = this.host.attention.evaluateAssimilation(preparedArt, workflowState, event.timestampMs)
        emittedProposals.push(...gated.emitted)
        cancelledProposalIds.push(...gated.cancelledProposalIds)
        const out: IngestResult = {
          workflowState,
          assimilatedSituations,
          emittedProposals,
          cancelledProposalIds,
          disposition: 'artifact_assimilated',
        }
        opts.afterSyncCommit?.(out)
        return out
      })
    }

    const prior = this.host.graph.recordedMeeting(event)
    const prepared = prior ? undefined : await this.host.graph.prepareMeeting(event, activeModel)
    return syncWrap(() => {
      const recorded = prior ?? this.host.graph.recordedMeeting(event)
      if (recorded || !prepared) return {
        workflowState, assimilatedSituations: recorded ? [recorded] : [], emittedProposals, cancelledProposalIds,
        disposition: 'meeting_assimilated',
      }
      const assimilatedMtg = this.host.graph.commitPreparedEpisode(prepared)
      assimilatedSituations.push(assimilatedMtg.situation)
      const gated = this.host.attention.evaluateAssimilation(assimilatedMtg, workflowState, event.timestampMs)
      emittedProposals.push(...gated.emitted)
      cancelledProposalIds.push(...gated.cancelledProposalIds)
      const out: IngestResult = {
        workflowState,
        assimilatedSituations,
        emittedProposals,
        cancelledProposalIds,
        disposition: 'meeting_assimilated',
      }
      opts.afterSyncCommit?.(out)
      return out
    })
  }

  async ingestBatch(events: readonly PerceptionEvent[], opts: { flushAtEnd?: boolean } = {}): Promise<IngestResult> {
    const sorted = [...events].sort((a, b) => a.timestampMs - b.timestampMs)
    const assimilatedSituations: SituationRecord[] = []
    const emittedProposals: ProactiveProposal[] = []
    const cancelledProposalIds: string[] = []
    let workflowState: WorkflowStateKind = 'NORMAL_ACTIVE'

    for (const ev of sorted) {
      const r = await this.ingest(ev)
      workflowState = r.workflowState
      assimilatedSituations.push(...r.assimilatedSituations)
      emittedProposals.push(...r.emittedProposals)
      cancelledProposalIds.push(...r.cancelledProposalIds)
    }

    if (opts.flushAtEnd !== false) {
      const flushed = await this.flushWarmMicroBatch()
      workflowState = flushed.workflowState
      assimilatedSituations.push(...flushed.assimilatedSituations)
      emittedProposals.push(...flushed.emittedProposals)
      cancelledProposalIds.push(...flushed.cancelledProposalIds)
    }

    return {
      workflowState,
      assimilatedSituations,
      emittedProposals,
      cancelledProposalIds,
      disposition: 'batch_completed',
    }
  }

  /**
   * Tier 2 Warm Micro-Batch Flush: resolves pending ambiguous DLA+SC batches and
   * assimilates open subthreads into the Situation Graph.
   */
  async flushWarmMicroBatch(
    owner = this.host.defaultOwner,
    opts: { runSyncCommit?: <T>(fn: () => T) => T; afterSyncCommit?: (res: IngestResult) => void } = {},
  ): Promise<IngestResult> {
    const syncWrap = opts.runSyncCommit ?? (<T>(fn: () => T) => fn())
    const { workflowState, activePostMeetingId } = this.host.presence.getCurrentState(owner)
    const episodes = await this.host.disentangler.flushAll(this.model, owner)
    return this.commitEpisodesSequentially(episodes, activePostMeetingId, workflowState, this.model, 'warm_flush', syncWrap, opts.afterSyncCommit)
  }

  private async commitEpisodesSequentially(
    episodes: readonly import('./types.ts').EpisodeRecord[],
    activePostMeetingId: string | null,
    workflowState: WorkflowStateKind,
    model: StructuredModelPort | undefined,
    disposition: string,
    syncWrap: <T>(fn: () => T) => T,
    afterSyncCommit?: (res: IngestResult) => void,
  ): Promise<IngestResult> {
    const assimilatedSituations: SituationRecord[] = []
    const emittedProposals: ProactiveProposal[] = []
    const cancelledProposalIds: string[] = []

    if (episodes.length === 0) {
      const out: IngestResult = { workflowState, assimilatedSituations, emittedProposals, cancelledProposalIds, disposition }
      afterSyncCommit?.(out)
      return out
    }

    for (let i = 0; i < episodes.length; i++) {
      const ep = episodes[i]!
      const rawChats = ep.eventRefs
        .map((id) => this.takeRawChat(JSON.stringify([ep.owner, ep.accountId, ep.streamId, id])))
        .filter((x): x is ChatPerceptionEvent => x !== undefined)
      const prepared = await this.host.graph.prepareEpisodeAssimilation(ep, {
        rawChatEvents: rawChats,
        activePostMeetingId,
        model,
      })
      const isLast = i === episodes.length - 1
      syncWrap(() => {
        const assimilated = this.host.graph.commitPreparedEpisode(prepared)
        const gated = this.host.attention.evaluateAssimilation(assimilated, workflowState, ep.endTs)
        assimilatedSituations.push(assimilated.situation)
        emittedProposals.push(...gated.emitted)
        cancelledProposalIds.push(...gated.cancelledProposalIds)
        if (isLast && afterSyncCommit) {
          afterSyncCommit({ workflowState, assimilatedSituations, emittedProposals, cancelledProposalIds, disposition })
        }
      })
    }

    return { workflowState, assimilatedSituations, emittedProposals, cancelledProposalIds, disposition }
  }
}

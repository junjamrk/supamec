import { ClaimsStore } from '../../knowledge/claims-store.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  ArtifactPerceptionEvent,
  AudienceScope,
  ChatPerceptionEvent,
  EdgeTrustTier,
  EpisodeRecord,
  MeetingPerceptionEvent,
  RelationKind,
  SensitivityLevel,
  SituationClaimRecord,
  SituationEdgeRecord,
  SituationLoopRecord,
  SituationRecord,
  StructuredModelPort,
  TrustTag,
} from '../types.ts'
import { canonicalNodePair } from './situation-mappers.ts'
import { SearchFtsIndex } from '../indexing/cjk-fts.ts'
import type { IdentityMatcher } from '../indexing/identity-matcher.ts'
import { blobToVector, embedText, updateExponentialCentroid, vectorToBlob } from '../indexing/local-vector.ts'
import type { CrossSourceResolver, SituationMatchDecision } from '../ingest/artifact-resolver.ts'
import { ClaimEvidence, extractClaimsFromText } from './claim-evidence.ts'
import { CsrPprGraph } from './csr-ppr.ts'
import type { SituationLoops } from '../../proactivity/loop-ledger/situations.ts'
import { extractChatLoopCandidates, extractArtifactLoopCandidates, type LoopMutationSummary } from './loop-candidates.ts'
import { mapEdgeRow, mapEpisodeRow, mapSituationRow, maxSensitivity } from './situation-mappers.ts'

export interface GraphAssimilationEvent {
  situation: SituationRecord
  episode: EpisodeRecord
  trustTier: EdgeTrustTier
  confidence: number
  mergeRationale: string
  supersededClaims: Array<{ oldClaim: SituationClaimRecord; newClaim: SituationClaimRecord; crossChannelDriftStreams: string[] }>
  contestedClaims: SituationClaimRecord[]
  loopMutations: LoopMutationSummary
  activeMeetingWindowId?: string | null
}

/**
 * Central Situation Graph Orchestrator:
 * - Assimilates clean `EpisodeRecord`s, `ArtifactPerceptionEvent`s, and `MeetingPerceptionEvent`s into unified `SituationRecord`s.
 * - Maintains 4D Bi-Temporal `situation_edges` (`BLOCKS`, `SUPERSEDES`, `CONTRADICTS`, `FULFILLS_LOOP`, `SELF_HEALS`, `CAUSED_BY_MEETING`, `RELATED_CANDIDATE`).
 * - Updates versioned A-MEM style `synthesized_context` without mutating raw `situation_episodes`.
 * - Supports 1-click `unlinkEdge` with permanent `blocked_edge_tombstones` anti-resurrection.
 */
export class SituationGraph {
  private readonly db: DatabaseSync
  readonly fts: SearchFtsIndex
  readonly identity: IdentityMatcher
  readonly resolver: CrossSourceResolver
  readonly claims: ClaimEvidence
  readonly loops: SituationLoops
  readonly ppr: CsrPprGraph

  constructor(opts: {
    db: DatabaseSync
    fts: SearchFtsIndex
    identity: IdentityMatcher
    resolver: CrossSourceResolver
    loops: SituationLoops
    claimsStore?: ClaimsStore
  }) {
    this.db = opts.db
    this.fts = opts.fts
    this.identity = opts.identity
    this.resolver = opts.resolver
    this.claims = new ClaimEvidence(opts.claimsStore ?? new ClaimsStore(opts.db))
    this.loops = opts.loops
    this.ppr = new CsrPprGraph(opts.db)
  }

  async prepareEpisodeAssimilation(
    episode: EpisodeRecord,
    opts: { rawChatEvents?: readonly ChatPerceptionEvent[]; activePostMeetingId?: string | null; model?: StructuredModelPort } = {},
  ): Promise<{
    episode: EpisodeRecord
    decision: SituationMatchDecision
    rawChatEvents?: readonly ChatPerceptionEvent[]
    activePostMeetingId?: string | null
  }> {
    const decision = await this.resolver.resolveEpisodeLinks(episode, opts.model, opts.rawChatEvents?.[0]?.replyToEventId)
    return { episode, decision, rawChatEvents: opts.rawChatEvents, activePostMeetingId: opts.activePostMeetingId }
  }

  commitPreparedEpisode(prepared: {
    episode: EpisodeRecord
    decision: SituationMatchDecision
    rawChatEvents?: readonly ChatPerceptionEvent[]
    activePostMeetingId?: string | null
  }): GraphAssimilationEvent {
    const { episode, decision } = prepared
    const opts = { rawChatEvents: prepared.rawChatEvents, activePostMeetingId: prepared.activePostMeetingId }
    let situation: SituationRecord

    if (decision.situationId && decision.trustTier !== 'candidate_weak') {
      situation = this.updateExistingSituation(decision.situationId, episode)
    } else {
      situation = this.createSituationFromEpisode(episode)
    }

    const persistedEpisode: EpisodeRecord = { ...episode, situationId: situation.situationId }
    this.persistEpisode(persistedEpisode)

    // Primary membership edge
    this.addEdge({
      owner: episode.owner,
      srcNode: `ep:${episode.episodeId}`,
      dstNode: `sit:${situation.situationId}`,
      relationKind: 'BELONGS_TO',
      trustTier: decision.situationId ? decision.trustTier : 'hard_structural',
      confidence: decision.confidence,
      rationale: decision.rationale,
      sourceEpisodeId: episode.episodeId,
      sourceAudienceScope: episode.audienceScope,
      sensitivity: episode.sensitivity,
      validFromMs: episode.startTs,
      createdAtMs: episode.endTs,
    })

    // Gray-zone weak candidate edges (strictly isolated from PPR & auto-close!)
    for (const weakSitId of decision.weakCandidateSituationIds) {
      this.addEdge({
        owner: episode.owner,
        srcNode: `sit:${situation.situationId}`,
        dstNode: `sit:${weakSitId}`,
        relationKind: 'RELATED_CANDIDATE',
        trustTier: 'candidate_weak',
        confidence: decision.confidence,
        rationale: decision.rationale,
        sourceEpisodeId: episode.episodeId,
        sourceAudienceScope: episode.audienceScope,
        sensitivity: episode.sensitivity,
        validFromMs: episode.endTs,
        createdAtMs: episode.endTs,
      })
    }

    // Artifact reference edges
    for (const art of decision.linkedArtifacts) {
      this.addEdge({
        owner: episode.owner,
        srcNode: `sit:${situation.situationId}`,
        dstNode: `art:${art.artifactKey}`,
        relationKind: art.trustTier === 'candidate_weak' ? 'RELATED_CANDIDATE' : 'REFERENCES',
        trustTier: art.trustTier,
        confidence: art.confidence,
        rationale: art.rationale,
        sourceEpisodeId: episode.episodeId,
        sourceAudienceScope: episode.audienceScope,
        sensitivity: episode.sensitivity,
        validFromMs: episode.endTs,
        createdAtMs: episode.endTs,
      })
      if (art.trustTier !== 'candidate_weak') {
        this.db
          .prepare('UPDATE artifacts_index SET situation_id = COALESCE(situation_id, ?) WHERE artifact_key = ?')
          .run(situation.situationId, art.artifactKey)
      }
    }

    // Post-meeting 12-min action window causal edge (`CAUSED_BY_MEETING`)
    if (opts.activePostMeetingId) {
      this.addEdge({
        owner: episode.owner,
        srcNode: `ep:${episode.episodeId}`,
        dstNode: `meeting:${opts.activePostMeetingId}`,
        relationKind: 'CAUSED_BY_MEETING',
        trustTier: 'soft_inferred',
        confidence: 0.9,
        rationale: '会后 12 分钟黄金行动窗内触发的跟进动作',
        sourceEpisodeId: episode.episodeId,
        sourceAudienceScope: episode.audienceScope,
        sensitivity: episode.sensitivity,
        validFromMs: episode.endTs,
        createdAtMs: episode.endTs,
      })
    }

    // Extract & reconcile bi-temporal Claims (`topic_key` single-active supersession + cross-channel drift check!)
    const supersededClaims: GraphAssimilationEvent['supersededClaims'] = []
    const contestedClaims: SituationClaimRecord[] = []
    const extractedClaims = extractClaimsFromText(episode.cleanDigest)

    const claimTrustTag: TrustTag = episode.sourceKind === 'artifact_event' ? 'sor_authoritative' : 'agent_inferred'
    for (const ec of extractedClaims) {
      const res = this.claims.reconcile({
        owner: episode.owner,
        brain: episode.sensitivity === 'l4' ? 'private' : 'work',
        situationId: situation.situationId,
        subjectId: ec.subjectHint ?? situation.situationId,
        predicate: ec.predicate,
        topicKey: ec.topicKey,
        value: ec.value,
        effect: ec.effect,
        trustTag: claimTrustTag,
        sensitivity: episode.sensitivity,
        audienceScope: episode.audienceScope,
        occurredAtMs: episode.endTs,
        recordedAtMs: episode.endTs,
        sourceRef: `ep:${episode.episodeId}`,
        sourceQuote: ec.quote,
      })

      if (res.action === 'SUPERSEDE' && res.claim && res.supersededClaims.length > 0) {
        const distinctStreams = this.listDistinctStreamsInSituation(situation.situationId).filter(
          (s) => s !== episode.streamId,
        )
        for (const oldC of res.supersededClaims) {
          this.addEdge({
            owner: episode.owner,
            srcNode: `claim:${res.claim.claimId}`,
            dstNode: `claim:${oldC.claimId}`,
            relationKind: distinctStreams.length > 0 ? 'CONTRADICTS' : 'SUPERSEDES',
            trustTier: 'hard_structural',
            confidence: 0.96,
            rationale: `议题 "${ec.topicKey}" 由 "${oldC.value}" 更新为 "${res.claim.value}"`,
            sourceEpisodeId: episode.episodeId,
            sourceAudienceScope: episode.audienceScope,
            sensitivity: episode.sensitivity,
            validFromMs: episode.endTs,
            createdAtMs: episode.endTs,
          })
          supersededClaims.push({
            oldClaim: oldC,
            newClaim: res.claim,
            crossChannelDriftStreams: distinctStreams,
          })
        }
        if (ec.predicate === 'owner_of') {
          const resolvedOwner = this.identity.resolveHandleOrId(ec.value) ?? ec.value
          this.db
            .prepare('UPDATE situations SET primary_dri_id = ? WHERE situation_id = ?')
            .run(resolvedOwner, situation.situationId)
        }
      }
      if (res.contestedClaims.length > 0) {
        contestedClaims.push(...res.contestedClaims)
      }
    }

    // Process OpenLoops across the Situation
    const aggregatedLoops: LoopMutationSummary = {
      upsertedLoops: [],
      resolvedLoops: [],
      peerClaimedLoops: [],
      flippedToWaitingLoops: [],
    }
    const allowCrossStream = decision.trustTier === 'hard_structural' || decision.confidence >= 0.82
    const targets = decision.linkedArtifacts.filter(a => a.trustTier !== 'candidate_weak' && a.confidence >= 0.85)

    if (opts.rawChatEvents && opts.rawChatEvents.length > 0) {
      for (const chatEv of opts.rawChatEvents) {
        const ownerActor = [...this.findOwnerIds(episode.owner)]
        const ownerMentionedOrDm =
          chatEv.audienceScope.startsWith('dm:') ||
          (chatEv.mentions ?? []).some((m) => ownerActor.includes(this.identity.resolveHandleOrId(m, chatEv.accountId, chatEv.owner) ?? m)) ||
          Boolean(chatEv.cardMeta)
        const matched = episode.sourceKind === 'meeting_window'
          ? this.loops.attachVoiceEvidence(chatEv, situation.situationId)
          : []
        if (matched.length) {
          const active = matched.filter(loop => loop.state === 'pending_me' || loop.state === 'waiting_other')
          this.mergeLoopSummaries(aggregatedLoops, { upsertedLoops: active, resolvedLoops: [], peerClaimedLoops: [], flippedToWaitingLoops: [] }, episode)
          continue
        }
        const mut = this.loops.apply(extractChatLoopCandidates(chatEv, situation.situationId, this.loops.listLoops(chatEv.owner, { situationId: situation.situationId }), {
          allowCrossStreamFulfillment: allowCrossStream,
          linkedArtifactKey: targets.length === 1 ? targets[0]?.artifactKey : undefined,
          ownerMentionedOrDm,
        }))
        this.mergeLoopSummaries(aggregatedLoops, mut, episode)
      }
    }

    this.refreshSituationLifecycle(situation.situationId, episode.endTs)
    this.ppr.markDirty()

    return {
      situation: this.getSituation(situation.situationId)!,
      episode: persistedEpisode,
      trustTier: decision.trustTier,
      confidence: decision.confidence,
      mergeRationale: decision.rationale,
      supersededClaims,
      contestedClaims,
      loopMutations: aggregatedLoops,
      activeMeetingWindowId: opts.activePostMeetingId,
    }
  }

  async assimilateEpisode(
    episode: EpisodeRecord,
    opts: { rawChatEvents?: readonly ChatPerceptionEvent[]; activePostMeetingId?: string | null; model?: StructuredModelPort } = {},
  ): Promise<GraphAssimilationEvent> {
    return this.commitPreparedEpisode(await this.prepareEpisodeAssimilation(episode, opts))
  }

  async assimilateArtifact(
    event: ArtifactPerceptionEvent,
    model?: StructuredModelPort,
  ): Promise<GraphAssimilationEvent> {
    const { reverseMatchedAnchors, promise } = this.resolver.upsertArtifact(event)
    const syntheticEp: EpisodeRecord = {
      episodeId: `ep_art_${createHash('sha256').update(`${event.owner}|${event.eventId}`).digest('hex').slice(0, 16)}`,
      owner: event.owner,
      situationId: null,
      sourceKind: 'artifact_event',
      streamId: event.artifactKey,
      audienceScope: event.audienceScope,
      sensitivity: event.sensitivity ?? 'normal',
      startTs: event.timestampMs,
      endTs: event.timestampMs,
      participantIds: [
        ...(event.authorId ? [this.identity.resolveHandleOrId(event.authorId) ?? event.authorId] : []),
        ...(event.collaboratorIds ?? []).map((c) => this.identity.resolveHandleOrId(c) ?? c),
      ],
      eventRefs: [event.eventId],
      ackActors: [],
      cleanDigest: `[${event.artifactKind}:${event.state}] ${event.title} ${event.summary ?? ''} ${(event.explicitRefs ?? []).join(' ')}`.trim(),
      disentangleMode: 'hard_anchor',
    }

    // Check if reverse-matched pending promise anchor already points to a Situation!
    let targetSituationId = promise?.situationId ?? reverseMatchedAnchors.find((a) => a.situationId)?.situationId ?? null
    let trustTier: EdgeTrustTier = reverseMatchedAnchors.length > 0 ? 'soft_inferred' : 'hard_structural'
    let rationale =
      reverseMatchedAnchors[0]?.rationale ?? `制品状态变更 ${event.artifactKey} -> ${event.state}`

    if (!targetSituationId) {
      const existingArt = this.db
        .prepare('SELECT situation_id FROM artifacts_index WHERE artifact_key = ?')
        .get(event.artifactKey) as { situation_id?: string | null } | undefined
      if (existingArt?.situation_id) {
        targetSituationId = existingArt.situation_id
      } else {
        const resolved = await this.resolver.resolveEpisodeLinks(syntheticEp, model)
        if (resolved.situationId && resolved.trustTier !== 'candidate_weak') {
          targetSituationId = resolved.situationId
          trustTier = resolved.trustTier
          rationale = resolved.rationale
        }
      }
    }

    const situation = targetSituationId
      ? this.updateExistingSituation(targetSituationId, syntheticEp)
      : this.createSituationFromEpisode(syntheticEp)

    syntheticEp.situationId = situation.situationId
    this.persistEpisode(syntheticEp)
    this.db
      .prepare('UPDATE artifacts_index SET situation_id = ? WHERE artifact_key = ?')
      .run(situation.situationId, event.artifactKey)

    this.addEdge({
      owner: event.owner,
      srcNode: `art:${event.artifactKey}`,
      dstNode: `sit:${situation.situationId}`,
      relationKind: 'BELONGS_TO',
      trustTier,
      confidence: reverseMatchedAnchors[0]?.confidence ?? 0.95,
      rationale,
      sourceEpisodeId: syntheticEp.episodeId,
      sourceAudienceScope: event.audienceScope,
      sensitivity: event.sensitivity ?? 'normal',
      validFromMs: event.timestampMs,
      createdAtMs: event.timestampMs,
    })

    const ownerIds = this.findOwnerIds(event.owner)
    const authorResolved = this.identity.resolveHandleOrId(event.authorId) ?? event.authorId ?? ''
    const isOwnerRelated =
      ownerIds.includes(authorResolved) ||
      (event.collaboratorIds ?? []).some((c) => ownerIds.includes(this.identity.resolveHandleOrId(c) ?? c))

    const loops = this.loops.listLoops(event.owner, { situationId: situation.situationId })
    const loopMutations = this.loops.apply(extractArtifactLoopCandidates(event, situation.situationId, loops, isOwnerRelated, promise?.sourceRef))
    for (const rLoop of loopMutations.resolvedLoops) {
      this.addEdge({
        owner: event.owner,
        srcNode: `art:${event.artifactKey}`,
        dstNode: `loop:${rLoop.loopId}`,
        relationKind: event.state === 'build_ok' || event.state === 'recovered' ? 'SELF_HEALS' : 'FULFILLS_LOOP',
        trustTier,
        confidence: 0.95,
        rationale: `${event.artifactKey} 状态变为 ${event.state}，自动闭环待办 "${rLoop.title}"`,
        sourceEpisodeId: syntheticEp.episodeId,
        sourceAudienceScope: event.audienceScope,
        sensitivity: event.sensitivity ?? 'normal',
        validFromMs: event.timestampMs,
        createdAtMs: event.timestampMs,
      })
    }

    this.refreshSituationLifecycle(situation.situationId, event.timestampMs)
    this.ppr.markDirty()

    return {
      situation: this.getSituation(situation.situationId)!,
      episode: syntheticEp,
      trustTier,
      confidence: reverseMatchedAnchors[0]?.confidence ?? 0.95,
      mergeRationale: rationale,
      supersededClaims: [],
      contestedClaims: [],
      loopMutations,
    }
  }

  recordedMeeting(event: MeetingPerceptionEvent): SituationRecord | null {
    const episodeId = this.meetingEpisodeId(event)
    const row = this.db.prepare('SELECT situation_id FROM situation_episodes WHERE owner=? AND episode_id=?').get(event.owner, episodeId)
    return row?.situation_id ? this.getSituation(String(row.situation_id)) : null
  }

  private meetingEpisodeId(event: MeetingPerceptionEvent): string {
    return 'ep_mtg_' + createHash('sha256').update(`${event.owner}|${event.eventId}`).digest('hex').slice(0, 16)
  }

  async prepareMeeting(
    event: MeetingPerceptionEvent,
    model?: StructuredModelPort,
  ) {
    const speaker = this.identity.resolveHandleOrId(event.speakerId) ?? event.speakerId
    const ep: EpisodeRecord = {
      episodeId: this.meetingEpisodeId(event),
      owner: event.owner,
      situationId: null,
      sourceKind: 'meeting_window',
      streamId: `meeting:${event.meetingId}`,
      audienceScope: event.audienceScope,
      sensitivity: event.sensitivity ?? 'normal',
      startTs: event.timestampMs,
      endTs: event.timestampMs,
      participantIds: [...new Set([speaker, ...event.attendeeIds.map((a) => this.identity.resolveHandleOrId(a) ?? a)])],
      eventRefs: [event.eventId],
      ackActors: [],
      cleanDigest: `[会议:${event.title}][${speaker}] ${event.text.trim()}`,
      disentangleMode: 'hard_anchor',
    }
    const syntheticChat: ChatPerceptionEvent = {
      kind: 'chat',
      eventId: event.eventId,
      owner: event.owner,
      streamId: `meeting:${event.meetingId}`,
      audienceScope: event.audienceScope,
      senderId: speaker,
      senderKind: 'human',
      isSelf: event.isSelf,
      text: event.text,
      timestampMs: event.timestampMs,
      mentions: event.attendeeIds,
      sensitivity: event.sensitivity,
    }
    return this.prepareEpisodeAssimilation(ep, { rawChatEvents: [syntheticChat], model })
  }

  /**
   * 1-Click Unlink Feedback: records permanent anti-resurrection tombstone and invalidates active edges.
   */
  unlinkNodes(owner: string, nodeA: string, nodeB: string, nowMs = Date.now()): void {
    const [a, b] = canonicalNodePair(nodeA, nodeB)
    this.db
      .prepare(
        `INSERT OR REPLACE INTO blocked_edge_tombstones(owner, node_a, node_b, reason, created_at)
         VALUES (?, ?, ?, 'owner_unlinked', ?)`,
      )
      .run(owner, a, b, nowMs)
    this.db
      .prepare(
        `UPDATE situation_edges
         SET t_expired_at = ?, t_valid_to = COALESCE(t_valid_to, ?)
         WHERE owner = ? AND ((src_node = ? AND dst_node = ?) OR (src_node = ? AND dst_node = ?))`,
      )
      .run(nowMs, nowMs, owner, nodeA, nodeB, nodeB, nodeA)

    // If unlinking an episode from a situation, detach episode into its own clean situation
    for (const [epCandidate, sitCandidate] of [
      [nodeA, nodeB],
      [nodeB, nodeA],
    ] as const) {
      if (epCandidate.startsWith('ep:') && sitCandidate.startsWith('sit:')) {
        const epId = epCandidate.slice(3)
        const sitId = sitCandidate.slice(4)
        const epRow = this.db
          .prepare('SELECT * FROM situation_episodes WHERE episode_id = ? AND situation_id = ?')
          .get(epId, sitId) as Record<string, unknown> | undefined
        if (epRow) {
          const detachedEp = mapEpisodeRow(epRow)
          const freshSit = this.createSituationFromEpisode(detachedEp)
          this.db
            .prepare('UPDATE situation_episodes SET situation_id = ? WHERE episode_id = ?')
            .run(freshSit.situationId, epId)
        }
      }
    }
    this.ppr.markDirty()
  }

  pinEdge(owner: string, nodeA: string, nodeB: string): void {
    this.db
      .prepare(
        `UPDATE situation_edges
         SET trust_tier = 'owner_pinned', confidence = 1.0
         WHERE owner = ? AND ((src_node = ? AND dst_node = ?) OR (src_node = ? AND dst_node = ?))`,
      )
      .run(owner, nodeA, nodeB, nodeB, nodeA)
    this.ppr.markDirty()
  }

  addEdge(input: {
    owner: string
    srcNode: string
    dstNode: string
    relationKind: RelationKind
    trustTier: EdgeTrustTier
    confidence: number
    rationale: string
    sourceEpisodeId: string | null
    sourceAudienceScope: AudienceScope
    sensitivity: SensitivityLevel
    validFromMs: number
    createdAtMs: number
  }): SituationEdgeRecord | null {
    if (this.resolver.isTombstoned(input.owner, input.srcNode, input.dstNode)) return null
    const edgeId = `edg_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    this.db
      .prepare(
        `INSERT INTO situation_edges(
          edge_id, owner, src_node, dst_node, relation_kind, trust_tier, confidence,
          rationale, source_episode_id, source_audience_scope, sensitivity,
          t_valid_from, t_valid_to, t_created_at, t_expired_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
      )
      .run(
        edgeId,
        input.owner,
        input.srcNode,
        input.dstNode,
        input.relationKind,
        input.trustTier,
        input.confidence,
        input.rationale,
        input.sourceEpisodeId,
        input.sourceAudienceScope,
        input.sensitivity,
        input.validFromMs,
        input.createdAtMs,
      )
    return {
      edgeId,
      owner: input.owner,
      srcNode: input.srcNode,
      dstNode: input.dstNode,
      relationKind: input.relationKind,
      trustTier: input.trustTier,
      confidence: input.confidence,
      rationale: input.rationale,
      sourceEpisodeId: input.sourceEpisodeId,
      sourceAudienceScope: input.sourceAudienceScope,
      sensitivity: input.sensitivity,
      tValidFrom: input.validFromMs,
      tValidTo: null,
      tCreatedAt: input.createdAtMs,
      tExpiredAt: null,
    }
  }

  getSituation(situationId: string): SituationRecord | null {
    const row = this.db.prepare('SELECT * FROM situations WHERE situation_id = ?').get(situationId) as
      | Record<string, unknown>
      | undefined
    return row ? mapSituationRow(row) : null
  }

  listSituations(owner: string, opts: { lifecycles?: readonly string[]; limit?: number } = {}): SituationRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM situations WHERE owner = ? ORDER BY last_activity_at DESC LIMIT ?')
      .all(owner, opts.limit ?? 50)
      .map((r) => mapSituationRow(r))
    if (opts.lifecycles && opts.lifecycles.length > 0) {
      return rows.filter((s) => opts.lifecycles!.includes(s.lifecycle))
    }
    return rows
  }

  listEpisodesForSituation(situationId: string): EpisodeRecord[] {
    return (
      this.db
        .prepare('SELECT * FROM situation_episodes WHERE situation_id = ? ORDER BY end_ts ASC')
        .all(situationId) as Array<Record<string, unknown>>
    ).map((r) => mapEpisodeRow(r))
  }

  listEdgesForNode(owner: string, nodeId: string, activeOnly = true): SituationEdgeRecord[] {
    const sql = activeOnly
      ? `SELECT * FROM situation_edges
         WHERE owner = ? AND (src_node = ? OR dst_node = ?)
           AND t_valid_to IS NULL AND t_expired_at IS NULL
         ORDER BY confidence DESC`
      : `SELECT * FROM situation_edges
         WHERE owner = ? AND (src_node = ? OR dst_node = ?)
         ORDER BY t_created_at DESC`
    return (this.db.prepare(sql).all(owner, nodeId, nodeId) as Array<Record<string, unknown>>).map(mapEdgeRow)
  }

  /**
   * Tier 3 Cold Path Compaction: collapses resolved situations older than threshold and evicts expired anchors.
   */
  runColdCompaction(owner: string, nowMs = Date.now()): { collapsedSituations: number; purgedAnchors: number } {
    const resolvedRows = this.db
      .prepare(
        `SELECT situation_id, synthesized_context FROM situations
         WHERE owner = ? AND lifecycle = 'resolved' AND last_activity_at <= ?`,
      )
      .all(owner, nowMs - 24 * 3_600_000) as Array<{ situation_id: string; synthesized_context: string }>

    for (const r of resolvedRows) {
      const compactSummary = r.synthesized_context.slice(-600)
      this.db
        .prepare(
          `UPDATE situations
           SET lifecycle = 'collapsed', synthesized_context = ?, context_revision = context_revision + 1
           WHERE situation_id = ?`,
        )
        .run(compactSummary, r.situation_id)
    }

    const delRes = this.db
      .prepare('DELETE FROM pending_intent_anchors WHERE owner = ? AND expires_at < ? AND matched_artifact_key IS NULL')
      .run(owner, nowMs)

    this.ppr.markDirty()
    return {
      collapsedSituations: resolvedRows.length,
      purgedAnchors: Number(delRes.changes ?? 0),
    }
  }

  private createSituationFromEpisode(episode: EpisodeRecord): SituationRecord {
    const sitId = `sit_${createHash('sha256')
      .update(`${episode.owner}|${episode.episodeId}|${episode.startTs}`)
      .digest('hex')
      .slice(0, 16)}`
    const title = episode.cleanDigest.replace(/^\[[^\]]+\]\s*/u, '').slice(0, 88)
    const vec = embedText(episode.cleanDigest, this.fts.conceptGroups)
    const brain = episode.sensitivity === 'l4' && episode.audienceScope === 'local_private' ? 'private' : 'work'

    this.db
      .prepare(
        `INSERT INTO situations(
          situation_id, owner, brain, title, lifecycle, synthesized_context, context_revision,
          primary_dri_id, bottleneck_actor_id, max_sensitivity, project_key, embedding_blob,
          first_seen_at, last_activity_at, resolved_at
        ) VALUES (?, ?, ?, ?, 'active', ?, 1, NULL, NULL, ?, NULL, ?, ?, ?, NULL)`,
      )
      .run(
        sitId,
        episode.owner,
        brain,
        title,
        episode.cleanDigest.slice(0, 900),
        episode.sensitivity,
        vectorToBlob(vec),
        episode.startTs,
        episode.endTs,
      )
    this.fts.upsert(`sit:${sitId}`, 'situation', episode.owner, title, episode.cleanDigest)
    return this.getSituation(sitId)!
  }

  private updateExistingSituation(situationId: string, episode: EpisodeRecord): SituationRecord {
    const row = this.db.prepare('SELECT * FROM situations WHERE situation_id = ?').get(situationId) as Record<
      string,
      unknown
    >
    const curVec = blobToVector(row.embedding_blob) ?? embedText(String(row.title), this.fts.conceptGroups)
    const nextVec = updateExponentialCentroid(curVec, embedText(episode.cleanDigest, this.fts.conceptGroups), 0.32)
    // A-MEM style versioned synthesized_context evolution (raw episodes stay immutable!)
    const prevCtx = String(row.synthesized_context ?? '')
    const evolvedCtx = `${prevCtx}\n→ ${episode.cleanDigest.slice(0, 320)}`.trim().slice(-1800)
    const nextSens = maxSensitivity(String(row.max_sensitivity) as SensitivityLevel, episode.sensitivity)
    const nextLast = Math.max(Number(row.last_activity_at), episode.endTs)

    this.db
      .prepare(
        `UPDATE situations
         SET synthesized_context = ?, context_revision = context_revision + 1,
             max_sensitivity = ?, embedding_blob = ?, last_activity_at = ?
         WHERE situation_id = ?`,
      )
      .run(evolvedCtx, nextSens, vectorToBlob(nextVec), nextLast, situationId)
    this.fts.upsert(`sit:${situationId}`, 'situation', episode.owner, String(row.title), evolvedCtx)
    return this.getSituation(situationId)!
  }

  private persistEpisode(ep: EpisodeRecord): void {
    const vec = embedText(ep.cleanDigest, this.fts.conceptGroups)
    this.db
      .prepare(
        `INSERT OR REPLACE INTO situation_episodes(
          episode_id, owner, situation_id, source_kind, stream_id, audience_scope, sensitivity,
          start_ts, end_ts, participants_json, event_refs_json, ack_actors_json,
          clean_digest, embedding_blob, disentangle_mode, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ep.episodeId,
        ep.owner,
        ep.situationId,
        ep.sourceKind,
        ep.streamId,
        ep.audienceScope,
        ep.sensitivity,
        ep.startTs,
        ep.endTs,
        JSON.stringify(ep.participantIds),
        JSON.stringify(ep.eventRefs),
        JSON.stringify(ep.ackActors),
        ep.cleanDigest,
        vectorToBlob(vec),
        ep.disentangleMode,
        ep.endTs,
      )
    this.fts.upsert(`ep:${ep.episodeId}`, 'episode', ep.owner, ep.streamId, ep.cleanDigest)
  }

  private refreshSituationLifecycle(situationId: string, nowMs: number): void {
    const sit = this.getSituation(situationId)
    if (!sit) return
    const allLoops = this.loops.listLoops(sit.owner, { situationId })
    if (allLoops.length === 0) return
    const hasPending = allLoops.some((l) => l.state === 'pending_me')
    const hasWaiting = allLoops.some((l) => l.state === 'waiting_other')
    const allTerminal = allLoops.every(
      (l) => l.state === 'done' || l.state === 'answered_unverified' || l.state === 'peer_claimed' || l.state === 'ignored',
    )

    if (allTerminal) {
      this.db
        .prepare("UPDATE situations SET lifecycle = 'resolved', resolved_at = COALESCE(resolved_at, ?) WHERE situation_id = ?")
        .run(nowMs, situationId)
    } else if (hasWaiting && !hasPending) {
      const blocker = allLoops.find((l) => l.state === 'waiting_other')?.counterpartyId ?? null
      this.db
        .prepare("UPDATE situations SET lifecycle = 'blocked', bottleneck_actor_id = ?, resolved_at = NULL WHERE situation_id = ?")
        .run(blocker, situationId)
    } else {
      this.db
        .prepare("UPDATE situations SET lifecycle = 'active', resolved_at = NULL WHERE situation_id = ?")
        .run(situationId)
    }
  }

  private mergeLoopSummaries(target: LoopMutationSummary, incoming: LoopMutationSummary, ep: EpisodeRecord): void {
    target.upsertedLoops.push(...incoming.upsertedLoops)
    target.resolvedLoops.push(...incoming.resolvedLoops)
    target.peerClaimedLoops.push(...incoming.peerClaimedLoops)
    target.flippedToWaitingLoops.push(...incoming.flippedToWaitingLoops)

    for (const rLoop of incoming.resolvedLoops) {
      this.addEdge({
        owner: ep.owner,
        srcNode: `ep:${ep.episodeId}`,
        dstNode: `loop:${rLoop.loopId}`,
        relationKind: 'FULFILLS_LOOP',
        trustTier: 'soft_inferred',
        confidence: 0.9,
        rationale: `经情节 ${ep.episodeId} (${ep.streamId}) 达成履约闭环: ${rLoop.resolution ?? 'done'}`,
        sourceEpisodeId: ep.episodeId,
        sourceAudienceScope: ep.audienceScope,
        sensitivity: ep.sensitivity,
        validFromMs: ep.endTs,
        createdAtMs: ep.endTs,
      })
    }
  }

  private listDistinctStreamsInSituation(situationId: string): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT stream_id FROM situation_episodes WHERE situation_id = ?')
      .all(situationId) as Array<{ stream_id: string }>
    return rows.map((r) => String(r.stream_id))
  }

  private findOwnerIds(owner: string): string[] {
    const rows = this.db
      .prepare('SELECT person_id FROM actors WHERE owner = ? AND is_owner = 1')
      .all(owner) as Array<{ person_id: string }>
    return [owner, ...rows.map((r) => String(r.person_id))]
  }
}

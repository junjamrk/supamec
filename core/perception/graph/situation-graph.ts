import type { ClaimsStore } from '../../knowledge/claims-store.ts'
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
} from '../types.ts'
import { canonicalNodePair } from './situation-mappers.ts'
import { SearchFtsIndex } from '../indexing/cjk-fts.ts'
import type { PeopleIdentity } from '../../pack-ports.ts'
import { artifactEpisodeId, chatEpisodeId, type ChatEvidence } from '../episode-ids.ts'
import { ClueFrames } from '../clues/clue-frames.ts'
import type { CrossSourceResolver, SituationMatchDecision } from '../ingest/artifact-resolver.ts'
import { artifactAnchors } from '../clues/linker.ts'
import { ClaimEvidence } from './claim-evidence.ts'
import { CsrPprGraph } from './csr-ppr.ts'
import type { SituationLoops } from '../../proactivity/loop-ledger/situations.ts'
import { extractChatLoopCandidates, extractArtifactLoopCandidates, type LoopMutationSummary } from './loop-candidates.ts'
import { mapEdgeRow, mapEpisodeRow, mapSituationRow, maxSensitivity } from './situation-mappers.ts'

export type MatterEvidence = ChatEvidence | {
  kind: 'artifact'
  stream: string
  eventId: string
  /** Omitted for label-only decisions. A missing score never qualifies as high confidence. */
  confidence?: number
}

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

/** Preserve source evidence and only bind it using direct references or an authorized reading. */
export class SituationGraph {
  private readonly db: DatabaseSync
  readonly fts: SearchFtsIndex
  readonly identity: PeopleIdentity
  readonly resolver: CrossSourceResolver
  readonly claims: ClaimEvidence
  readonly loops: SituationLoops
  readonly ppr: CsrPprGraph

  private readonly frames: ClueFrames

  constructor(opts: {
    db: DatabaseSync
    fts: SearchFtsIndex
    identity: PeopleIdentity
    resolver: CrossSourceResolver
    loops: SituationLoops
    claimsStore: ClaimsStore
  }) {
    this.db = opts.db
    this.fts = opts.fts
    this.identity = opts.identity
    this.resolver = opts.resolver
    this.frames = new ClueFrames(opts.db, opts.resolver.clues.index)
    this.claims = new ClaimEvidence(opts.claimsStore)
    this.loops = opts.loops
    this.ppr = new CsrPprGraph(opts.db)
  }

  prepareEpisodeAssimilation(
    episode: EpisodeRecord,
    opts: { rawChatEvents?: readonly ChatPerceptionEvent[]; activePostMeetingId?: string | null } = {},
  ): {
    episode: EpisodeRecord
    decision: SituationMatchDecision
    rawChatEvents?: readonly ChatPerceptionEvent[]
    activePostMeetingId?: string | null
  } {
    const decision = this.resolver.resolveEpisodeLinks(episode, opts.rawChatEvents?.[0]?.replyToEventId)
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

    if (decision.situationId) {
      situation = this.updateExistingSituation(decision.situationId, episode)
    } else {
      situation = this.createSituationFromEpisode(episode, { pending: this.awaitingReading(episode, opts.rawChatEvents?.[0]) })
    }

    const persistedEpisode: EpisodeRecord = { ...episode, situationId: situation.situationId }
    this.persistEpisode(persistedEpisode)
    this.resolver.clues.commitEpisode(persistedEpisode, situation.situationId, decision.mergeSituationIds)

    // Primary membership edge
    this.addEdge({
      owner: episode.owner,
      srcNode: `ep:${episode.episodeId}`,
      dstNode: `sit:${situation.situationId}`,
      relationKind: 'BELONGS_TO',
      trustTier: 'hard_structural',
      confidence: 1,
      rationale: decision.rationale,
      sourceEpisodeId: episode.episodeId,
      sourceAudienceScope: episode.audienceScope,
      sensitivity: episode.sensitivity,
      validFromMs: episode.startTs,
      createdAtMs: episode.endTs,
    })

    // Process OpenLoops across the Situation
    const aggregatedLoops: LoopMutationSummary = {
      upsertedLoops: [],
      resolvedLoops: [],
      peerClaimedLoops: [],
      flippedToWaitingLoops: [],
    }
    if (opts.rawChatEvents && opts.rawChatEvents.length > 0) {
      for (const chatEv of opts.rawChatEvents) {
        const matched = episode.sourceKind === 'meeting_window'
          ? this.loops.attachVoiceEvidence(chatEv, situation.situationId)
          : []
        if (matched.length) {
          const active = matched.filter(loop => loop.state === 'pending_me' || loop.state === 'waiting_other')
          this.mergeLoopSummaries(aggregatedLoops, { upsertedLoops: active, resolvedLoops: [], peerClaimedLoops: [], flippedToWaitingLoops: [] }, episode)
          continue
        }
        if (!chatEv.cardMeta) continue
        const current = this.loops.listLoops(chatEv.owner, { situationId: situation.situationId })
        const mut = this.loops.apply(extractChatLoopCandidates(chatEv, situation.situationId, current))
        this.mergeLoopSummaries(aggregatedLoops, mut, episode)
      }
    }

    this.refreshSituationLifecycle(situation.situationId, episode.endTs)
    this.ppr.markDirty()

    return {
      situation: this.getSituation(situation.situationId)!,
      episode: persistedEpisode,
      trustTier: 'hard_structural',
      confidence: 1,
      mergeRationale: decision.rationale,
      supersededClaims: [],
      contestedClaims: [],
      loopMutations: aggregatedLoops,
      activeMeetingWindowId: opts.activePostMeetingId,
    }
  }

  assimilateArtifact(event: ArtifactPerceptionEvent): GraphAssimilationEvent {
    this.resolver.upsertArtifact(event)
    const syntheticEp: EpisodeRecord = {
      episodeId: artifactEpisodeId(event.owner, event.eventId),
      owner: event.owner,
      situationId: null,
      sourceKind: 'artifact_event',
      streamId: event.artifactKey,
      audienceScope: event.audienceScope,
      sensitivity: event.sensitivity ?? 'normal',
      startTs: event.timestampMs,
      endTs: event.timestampMs,
      participantIds: [
        ...(event.authorId ? [this.identity.resolveHandleOrId(event.authorId, undefined, event.owner) ?? event.authorId] : []),
        ...(event.collaboratorIds ?? []).map((c) => this.identity.resolveHandleOrId(c, undefined, event.owner) ?? c),
      ],
      eventRefs: [event.eventId],
      ackActors: [],
      cleanDigest: `[${event.artifactKind}:${event.state}] ${event.title} ${event.summary ?? ''} ${(event.explicitRefs ?? []).join(' ')}`.trim(),
      disentangleMode: 'hard_anchor',
      anchors: artifactAnchors(event),
    }
    const { situationId: targetSituationId, mergeSituationIds: merge, rationale } = this.resolver.resolveEpisodeLinks(syntheticEp)
    const trustTier = 'hard_structural'
    const situation = targetSituationId
      ? this.updateExistingSituation(targetSituationId, syntheticEp)
      : this.createSituationFromEpisode(syntheticEp)

    syntheticEp.situationId = situation.situationId
    this.persistEpisode(syntheticEp)
    this.resolver.clues.commitEpisode(syntheticEp, situation.situationId, merge)
    this.db
      .prepare('UPDATE artifacts_index SET situation_id = ? WHERE artifact_key = ? AND owner = ?')
      .run(situation.situationId, event.artifactKey, event.owner)
    this.frames.placeArtifact(event.owner, event.artifactKey)

    this.addEdge({
      owner: event.owner,
      srcNode: `art:${event.artifactKey}`,
      dstNode: `sit:${situation.situationId}`,
      relationKind: 'BELONGS_TO',
      trustTier,
      confidence: 1,
      rationale,
      sourceEpisodeId: syntheticEp.episodeId,
      sourceAudienceScope: event.audienceScope,
      sensitivity: event.sensitivity ?? 'normal',
      validFromMs: event.timestampMs,
      createdAtMs: event.timestampMs,
    })

    const ownerIds = this.findOwnerIds(event.owner)
    const authorResolved = this.identity.resolveHandleOrId(event.authorId, undefined, event.owner) ?? event.authorId ?? ''
    const isOwnerRelated =
      ownerIds.includes(authorResolved) ||
      (event.collaboratorIds ?? []).some((c) => ownerIds.includes(this.identity.resolveHandleOrId(c, undefined, event.owner) ?? c))

    const loops = this.loops.listLoops(event.owner, { situationId: situation.situationId })
    const loopMutations = this.loops.apply(extractArtifactLoopCandidates(event, situation.situationId, loops, isOwnerRelated))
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
      confidence: 1,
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

  prepareMeeting(event: MeetingPerceptionEvent) {
    const speaker = this.identity.resolveHandleOrId(event.speakerId, undefined, event.owner) ?? event.speakerId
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
      participantIds: [...new Set([speaker, ...event.attendeeIds.map((a) => this.identity.resolveHandleOrId(a, undefined, event.owner) ?? a)])],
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
    return this.prepareEpisodeAssimilation(ep, { rawChatEvents: [syntheticChat] })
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
          .prepare('SELECT * FROM situation_episodes WHERE episode_id = ? AND situation_id = ? AND owner = ?')
          .get(epId, sitId, owner) as Record<string, unknown> | undefined
        if (epRow) {
          const detachedEp = mapEpisodeRow(epRow)
          const freshSit = this.createSituationFromEpisode(detachedEp, { split: true })
          this.db
            .prepare('UPDATE situation_episodes SET situation_id = ? WHERE episode_id = ?')
            .run(freshSit.situationId, epId)
          for (const event of detachedEp.eventRefs) this.frames.placeEvent(owner, event)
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

  /** An absent episode is possible for events without a graph projection. Never infer a match by text or sender. */
  private readingNode(owner: string, ref: MatterEvidence) {
    const isArtifact = ref.kind === 'artifact'
    const id = isArtifact ? artifactEpisodeId(owner, ref.eventId) : chatEpisodeId(owner, ref)
    const row = this.db.prepare(`SELECT * FROM situation_episodes
      WHERE owner=? AND episode_id=? AND stream_id=? AND source_kind=?
        AND json_extract(event_refs_json,'$[0]')=?`)
      .get(owner, id, ref.stream, isArtifact ? 'artifact_event' : 'im_subthread', ref.eventId)
    if (typeof row?.situation_id !== 'string') return null
    const situation = this.getSituation(this.resolver.clues.index.find(owner, row.situation_id))
    return situation?.owner === owner ? { situation, episode: mapEpisodeRow(row) } : null
  }

  /** The caller owns the transaction and has rechecked access to both event references. */
  bindReading(owner: string, source: MatterEvidence, match: MatterEvidence, at: number): void {
    const from = this.readingNode(owner, source)
    const into = this.readingNode(owner, match)
    if (!from || !into) return
    const preserveVisible = from.situation.lifecycle !== 'emerging' && into.situation.lifecycle === 'emerging'
    const keep = preserveVisible ? from.situation.situationId : into.situation.situationId
    const drop = preserveVisible ? into.situation.situationId : from.situation.situationId
    const id = from.episode.episodeId
    if (this.resolver.isTombstoned(owner, `ep:${id}`, `sit:${into.situation.situationId}`) ||
        this.resolver.isTombstoned(owner, `ep:${into.episode.episodeId}`, `sit:${from.situation.situationId}`)) return
    // Respect per-frame owner exclusions ("not in THIS clue", C4/C7).
    const hasExclusions = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='clue_frame_exclusions'").get(),
    )
    if (hasExclusions && (
      this.db.prepare('SELECT 1 FROM clue_frame_exclusions WHERE owner=? AND item_id IN (?,?) AND frame_id IN (?,?) LIMIT 1')
        .get(owner, id, source.eventId, keep, drop)
      || this.db.prepare('SELECT 1 FROM clue_frame_exclusions WHERE owner=? AND item_id IN (?,?) AND frame_id IN (?,?) LIMIT 1')
        .get(owner, into.episode.episodeId, match.eventId, keep, drop)
    )) return
    const hasMatters = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matters'").get(),
    )
    if (hasMatters && this.db.prepare(`
      SELECT 1 FROM matters
      WHERE owner = ?
        AND (matter_id IN (?,?,?,?) OR legacy_id IN (?,?,?,?)
             OR EXISTS(SELECT 1 FROM json_each(entity_refs_json) WHERE value IN (?,?,?,?)))
        AND EXISTS(SELECT 1 FROM clue_frame_exclusions x WHERE x.owner=matters.owner AND x.item_id=matters.matter_id AND x.frame_id IN (?,?))
      LIMIT 1
    `).get(
      owner,
      id, source.eventId, into.episode.episodeId, match.eventId,
      id, source.eventId, into.episode.episodeId, match.eventId,
      id, source.eventId, into.episode.episodeId, match.eventId,
      keep, drop,
    )) return
    if (keep !== drop) {
      if (!this.resolver.clues.index.union(owner, keep, drop, `same_matter via ${id}`, at)) return
      this.loops.reassignSituation(drop, keep)
      this.db.prepare('UPDATE situations SET max_sensitivity=? WHERE owner=? AND situation_id=?')
        .run(maxSensitivity(from.situation.maxSensitivity, into.situation.maxSensitivity), owner, keep)
      this.refreshSituationLifecycle(keep, at)
    }
    // The alias already records a discrete match. Only a reported score can create a scored reference.
    if (match.kind === 'artifact' && match.confidence !== undefined && match.confidence >= 0 && match.confidence <= 1
        && !this.db.prepare(`SELECT 1 FROM situation_edges
      WHERE owner=? AND source_episode_id=? AND dst_node=? AND relation_kind='REFERENCES' AND t_expired_at IS NULL`)
      .get(owner, id, `art:${match.stream}`)) {
      this.addEdge({
        owner, srcNode: `sit:${keep}`, dstNode: `art:${match.stream}`, relationKind: 'REFERENCES',
        trustTier: 'soft_inferred', confidence: match.confidence,
        rationale: 'same_matter', sourceEpisodeId: id, sourceAudienceScope: from.episode.audienceScope,
        sensitivity: maxSensitivity(from.episode.sensitivity, into.episode.sensitivity), validFromMs: at, createdAtMs: at,
      })
    }
    this.ppr.markDirty()
  }

  /** Only the installed account's exact, queued event is provisional. Manual seeds never enter this lane. */
  private awaitingReading(episode: EpisodeRecord, chat?: ChatPerceptionEvent): boolean {
    if (episode.sourceKind !== 'im_subthread' || !episode.accountId || !chat) return false
    return !!this.db.prepare(`SELECT 1 FROM reading_items
      WHERE owner=? AND member=? AND stream=? AND event=? AND (? IS NULL OR version=?) LIMIT 1`)
      .get(episode.owner, episode.accountId, episode.streamId, chat.eventId, chat.grantVersion ?? null, chat.grantVersion ?? null)
  }

  /** Promote once, against the exact, authorized evidence. Never overwrite an existing clue's title. */
  promoteReading(owner: string, source: MatterEvidence, heading: string): void {
    const title = [...heading.trim().replace(/\s+/gu, ' ')].slice(0, 88).join('')
    if (!title) return
    const node = this.readingNode(owner, source)
    if (!node || node.situation.lifecycle !== 'emerging') return
    const { situationId, synthesizedContext } = node.situation
    this.db.prepare(`UPDATE situations SET lifecycle='active', title=?, context_revision=context_revision+1
      WHERE owner=? AND situation_id=? AND lifecycle='emerging'`).run(title, owner, situationId)
    this.fts.upsert(`sit:${situationId}`, 'situation', owner, title, synthesizedContext)
    this.ppr.markDirty()
  }

  private createSituationFromEpisode(episode: EpisodeRecord, opts: { split?: boolean, pending?: boolean } = {}): SituationRecord {
    const sitId = opts.split ? 'sit_' + randomUUID() : `sit_${createHash('sha256')
      .update(`${episode.owner}|${episode.episodeId}|${episode.startTs}`)
      .digest('hex')
      .slice(0, 16)}`
    const title = episode.cleanDigest.replace(/^\[[^\]]+\]\s*/u, '').slice(0, 88)
    const brain = episode.sensitivity === 'l4' && episode.audienceScope === 'local_private' ? 'private' : 'work'

    this.db
      .prepare(
        `INSERT INTO situations(
          situation_id, owner, brain, title, lifecycle, synthesized_context, context_revision,
          primary_dri_id, bottleneck_actor_id, max_sensitivity, project_key, embedding_blob,
          first_seen_at, last_activity_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, NULL, NULL, ?, NULL, ?, ?, ?, NULL)`,
      )
      .run(
        sitId,
        episode.owner,
        brain,
        title,
        opts.pending ? 'emerging' : 'active',
        episode.cleanDigest.slice(0, 900),
        episode.sensitivity,
        null,
        episode.startTs,
        episode.endTs,
      )
    this.fts.upsert(`sit:${sitId}`, 'situation', episode.owner, title, episode.cleanDigest)
    return this.getSituation(sitId)!
  }

  private updateExistingSituation(situationId: string, episode: EpisodeRecord): SituationRecord {
    const current = this.getSituation(situationId)
    if (!current || current.owner !== episode.owner) throw new Error('Missing owner situation')
    const prevCtx = current.synthesizedContext
    const evolvedCtx = `${prevCtx}\n→ ${episode.cleanDigest.slice(0, 320)}`.trim().slice(-1800)
    const nextSens = maxSensitivity(current.maxSensitivity, episode.sensitivity)
    const nextLast = Math.max(current.lastActivityAt, episode.endTs)

    this.db
      .prepare(
        `UPDATE situations
         SET synthesized_context = ?, context_revision = context_revision + 1,
             max_sensitivity = ?, embedding_blob = NULL, last_activity_at = ?
         WHERE situation_id = ?`,
      )
      .run(evolvedCtx, nextSens, nextLast, situationId)
    this.fts.upsert(`sit:${situationId}`, 'situation', episode.owner, current.title, evolvedCtx)
    return this.getSituation(situationId)!
  }

  private persistEpisode(ep: EpisodeRecord): void {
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
        null,
        ep.disentangleMode,
        ep.endTs,
      )
    this.fts.upsert(`ep:${ep.episodeId}`, 'episode', ep.owner, ep.streamId, ep.cleanDigest)
    for (const event of ep.eventRefs) this.frames.placeEvent(ep.owner, event)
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

  private findOwnerIds(owner: string): string[] {
    return [owner, ...this.identity.ownerPersonIds(owner)]
  }
}

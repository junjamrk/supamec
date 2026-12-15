import type {
  AudienceScope,
  EdgeTrustTier,
  EpisodeRecord,
  RelationKind,
  SensitivityLevel,
  SituationEdgeRecord,
  SituationRecord,
} from '../types.ts'

export function maxSensitivity(a: SensitivityLevel, b: SensitivityLevel): SensitivityLevel {
  if (a === 'l4' || b === 'l4') return 'l4'
  if (a === 'unknown' || b === 'unknown') return 'unknown'
  return 'normal'
}

export function mapSituationRow(r: Record<string, unknown>): SituationRecord {
  return {
    situationId: String(r.situation_id),
    owner: String(r.owner),
    brain: String(r.brain) as 'private' | 'work',
    title: String(r.title),
    lifecycle: String(r.lifecycle) as SituationRecord['lifecycle'],
    synthesizedContext: String(r.synthesized_context),
    contextRevision: Number(r.context_revision),
    primaryDriId: r.primary_dri_id == null ? null : String(r.primary_dri_id),
    bottleneckActorId: r.bottleneck_actor_id == null ? null : String(r.bottleneck_actor_id),
    maxSensitivity: String(r.max_sensitivity) as SensitivityLevel,
    projectKey: r.project_key == null ? null : String(r.project_key),
    firstSeenAt: Number(r.first_seen_at),
    lastActivityAt: Number(r.last_activity_at),
    resolvedAt: r.resolved_at == null ? null : Number(r.resolved_at),
  }
}

export function mapEpisodeRow(r: Record<string, unknown>): EpisodeRecord {
  return {
    episodeId: String(r.episode_id),
    owner: String(r.owner),
    situationId: r.situation_id == null ? null : String(r.situation_id),
    sourceKind: String(r.source_kind) as EpisodeRecord['sourceKind'],
    streamId: String(r.stream_id),
    audienceScope: String(r.audience_scope) as AudienceScope,
    sensitivity: String(r.sensitivity) as SensitivityLevel,
    startTs: Number(r.start_ts),
    endTs: Number(r.end_ts),
    participantIds: JSON.parse(String(r.participants_json ?? '[]')) as string[],
    eventRefs: JSON.parse(String(r.event_refs_json ?? '[]')) as string[],
    ackActors: JSON.parse(String(r.ack_actors_json ?? '[]')) as EpisodeRecord['ackActors'],
    cleanDigest: String(r.clean_digest),
    disentangleMode: String(r.disentangle_mode) as EpisodeRecord['disentangleMode'],
  }
}

export function mapEdgeRow(r: Record<string, unknown>): SituationEdgeRecord {
  return {
    edgeId: String(r.edge_id),
    owner: String(r.owner),
    srcNode: String(r.src_node),
    dstNode: String(r.dst_node),
    relationKind: String(r.relation_kind) as RelationKind,
    trustTier: String(r.trust_tier) as EdgeTrustTier,
    confidence: Number(r.confidence),
    rationale: String(r.rationale),
    sourceEpisodeId: r.source_episode_id == null ? null : String(r.source_episode_id),
    sourceAudienceScope: String(r.source_audience_scope) as AudienceScope,
    sensitivity: String(r.sensitivity) as SensitivityLevel,
    tValidFrom: Number(r.t_valid_from),
    tValidTo: r.t_valid_to == null ? null : Number(r.t_valid_to),
    tCreatedAt: Number(r.t_created_at),
    tExpiredAt: r.t_expired_at == null ? null : Number(r.t_expired_at),
  }
}

export function canonicalNodePair(a: string, b: string): [string, string] {
  return a <= b ? [a, b] : [b, a]
}

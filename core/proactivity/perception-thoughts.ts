import type { AudienceScope, ProactiveKind } from '../perception/types.ts'
import type { GraphAssimilationEvent } from '../perception/graph/situation-graph.ts'

export interface CandidateThought {
  owner: string
  situationId: string | null
  kind: ProactiveKind
  title: string
  rationale: string
  suggestedDraft: string | null
  targetAudienceScope: AudienceScope | null
  evidenceRefs: string[]
  softEdgeTainted: boolean
  redlineFlags: string[]
  relevance: number       // 1..5
  informationGap: number  // 1..5 (Does the user NOT already see this in their current window/stream?)
  urgencyImpact: number   // 1..5
  isStrictP0: boolean
  timestampMs: number
}

export function collectPerceptionThoughts(ev: GraphAssimilationEvent, nowMs: number): CandidateThought[] {
  const candidates: CandidateThought[] = []

  // Emergence Type A: Cross-Channel Contradiction & Drift Alert (`SUPERSEDES` across distinct streams)
  for (const sup of ev.supersededClaims) {
    if (sup.crossChannelDriftStreams.length > 0) {
      const softTainted = ev.trustTier === 'soft_inferred'
      candidates.push({
        owner: ev.situation.owner,
        situationId: ev.situation.situationId,
        kind: 'contradiction_drift_alert',
        title: `跨会话口径变更预警: ${sup.newClaim.topicKey}`,
        rationale: `结论已由 "${sup.oldClaim.value}" 更新为 "${sup.newClaim.value}"（${ev.mergeRationale}），关联会话 [${sup.crossChannelDriftStreams.join(', ')}] 仍存在旧假设信息差`,
        suggestedDraft: `同步一下最新变更：${sup.newClaim.topicKey} 刚调整为 ${sup.newClaim.value}，请按新口径对齐。`,
        targetAudienceScope: null,
        evidenceRefs: [sup.oldClaim.sourceRef, sup.newClaim.sourceRef],
        softEdgeTainted: softTainted,
        redlineFlags: softTainted ? ['cross_audience_soft_edge'] : [],
        relevance: 4.6,
        informationGap: 4.8,
        urgencyImpact: 4.3,
        isStrictP0: false,
        timestampMs: nowMs,
      })
    }
  }

  // Emergence Type B: Cross-Source Artifact Fulfillment -> Pre-staged Reply Draft (only if non-self artifact closed a peer's request)
  if (
    ev.episode.sourceKind === 'artifact_event' &&
    ev.loopMutations.resolvedLoops.some((l) => l.category === 'request')
  ) {
    const reqLoop = ev.loopMutations.resolvedLoops.find((l) => l.category === 'request')!
    const softTainted = ev.trustTier === 'soft_inferred'
    candidates.push({
      owner: ev.situation.owner,
      situationId: ev.situation.situationId,
      kind: 'cross_source_reconciliation',
      title: `跨系统履约闭环备稿: ${reqLoop.title.slice(0, 48)}`,
      rationale: `检测到 ${ev.episode.streamId} 已完结（${ev.mergeRationale}），自动关联核销 ${reqLoop.streamId} 待办并备好回复草稿`,
      suggestedDraft: `这个问题已经通过 ${ev.episode.streamId} 处理完毕，麻烦确认一下。`,
      targetAudienceScope: reqLoop.audienceScope,
      evidenceRefs: [ev.episode.episodeId, reqLoop.sourceRef],
      softEdgeTainted: softTainted,
      redlineFlags: softTainted ? ['cross_audience_soft_edge'] : [],
      relevance: 4.4,
      informationGap: 4.2,
      urgencyImpact: 3.8,
      isStrictP0: false,
      timestampMs: nowMs,
    })
  }

  // Emergence Type C: Genuine Urgent P0 / Actionable Direct Obligation (skip if already cleared in same episode!)
  const clearedInSameBatch = new Set(
    [
      ...ev.loopMutations.resolvedLoops,
      ...ev.loopMutations.peerClaimedLoops,
      ...ev.loopMutations.flippedToWaitingLoops,
    ].map((l) => l.loopId),
  )
  for (const newLoop of ev.loopMutations.upsertedLoops) {
    if (clearedInSameBatch.has(newLoop.loopId)) continue
    if (newLoop.state === 'pending_me' && (newLoop.priority === 'P0' || newLoop.priority === 'P1')) {
      const isP0 =
        newLoop.priority === 'P0' &&
        (newLoop.category === 'alert' ||
          newLoop.category === 'security' ||
          newLoop.category === 'incident' ||
          newLoop.category === 'request')
      candidates.push({
        owner: ev.situation.owner,
        situationId: ev.situation.situationId,
        kind: 'urgent_obligation_interrupt',
        title: `[${newLoop.priority}] 待你处理: ${newLoop.title.slice(0, 60)}`,
        rationale: `来自 ${newLoop.streamId} 的高优待办诉求（${ev.mergeRationale}）`,
        suggestedDraft: null,
        targetAudienceScope: newLoop.audienceScope,
        evidenceRefs: [newLoop.sourceRef],
        softEdgeTainted: false,
        redlineFlags: [],
        relevance: isP0 ? 4.9 : 3.9,
        informationGap: 3.7,
        urgencyImpact: isP0 ? 4.9 : 3.6,
        isStrictP0: isP0,
        timestampMs: nowMs,
      })
    }
  }

  return candidates
}

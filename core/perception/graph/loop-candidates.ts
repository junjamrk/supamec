import type { ArtifactPerceptionEvent, AudienceScope, ChatPerceptionEvent, LoopState, SituationLoopRecord } from '../types.ts'

export interface LoopMutationSummary {
  upsertedLoops: SituationLoopRecord[]
  resolvedLoops: SituationLoopRecord[]
  peerClaimedLoops: SituationLoopRecord[]
  flippedToWaitingLoops: SituationLoopRecord[]
}

export interface SituationLoopCandidate {
  owner: string
  accountId?: string
  grantVersion?: string
  sensitivity?: ChatPerceptionEvent['sensitivity']
  situationId: string | null
  streamId: string
  audienceScope: AudienceScope
  dedupeKey: string
  state: LoopState
  direction: 'i_owe' | 'waiting_on'
  priority?: 'P0' | 'P1' | 'P2' | 'P3'
  category?: string
  title: string
  sourceQuote: string
  sourceRef: string
  counterpartyId?: string | null
  dueAt?: number | null
  entityKey?: string | null
  originSource?: string
  timestampMs: number
}

export type LoopCandidate =
  | { effect: 'upsertedLoops' | 'flippedToWaitingLoops'; input: SituationLoopCandidate }
  | { effect: 'resolvedLoops' | 'flippedToWaitingLoops' | 'peerClaimedLoops'; loop: SituationLoopRecord;
      state: LoopState; at: number; resolution?: string; claimedBy?: string }

function closeMatching(loops: SituationLoopRecord[], timestampMs: number, resolution: string): LoopCandidate[] {
  return loops.filter(loop => (loop.state === 'pending_me' || loop.state === 'waiting_other')
    && timestampMs > loop.updatedAt)
    .map(loop => ({ effect: 'resolvedLoops', loop, state: 'done', at: timestampMs, resolution }))
}

export function extractChatLoopCandidates(
  event: ChatPerceptionEvent, situationId: string, loops: SituationLoopRecord[],
): LoopCandidate[] {
  const text = event.text.trim()
  const scope = event.accountId ? JSON.stringify([event.accountId, event.streamId, event.audienceScope]) : event.streamId
  const visibility = { accountId: event.accountId, grantVersion: event.grantVersion, sensitivity: event.sensitivity ?? 'normal' as const }
  const cardKey = (id: string) => event.accountId ? `card:${scope}:${id}` : `card:${id}`
  loops = loops.filter(l => l.owner === event.owner && l.accountId === event.accountId && l.streamId === event.streamId
    && l.audienceScope === event.audienceScope && l.grantVersion === event.grantVersion)
  const cm = event.cardMeta
  if (cm) {
    if (cm.terminalState && ['recovered', 'build_ok', 'resolved', 'auto_approved'].includes(cm.terminalState)) {
      const entityKey = cm.entityKey
      if (!entityKey) return []
      return closeMatching(loops.filter(l => l.dedupeKey === cardKey(entityKey)), event.timestampMs, 'card_' + cm.terminalState)
    }
    if (cm.actionableForOwner === true && (!cm.terminalState || cm.terminalState === 'open' || cm.terminalState === 'build_failed')) {
      return [{ effect: 'upsertedLoops', input: {
        owner: event.owner,
        situationId,
        streamId: event.streamId,
        audienceScope: event.audienceScope,
        ...visibility, dedupeKey: cardKey(cm.entityKey ?? event.eventId), entityKey: cm.entityKey,
        state: 'pending_me',
        direction: 'i_owe',
        priority: cm.isP0 ? 'P0' : 'P1',
        category: cm.category ?? 'card',
        title: (text || cm.entityKey || event.eventId).slice(0, 120),
        sourceQuote: text.slice(0, 240),
        sourceRef: event.eventId,
        counterpartyId: event.senderId,
        timestampMs: event.timestampMs,
      } }]
    }
  }
  return []
}

export function extractArtifactLoopCandidates(
  event: ArtifactPerceptionEvent, situationId: string, loops: SituationLoopRecord[], isOwnerRelated: boolean,
): LoopCandidate[] {
  const matched = loops.filter(l => l.owner === event.owner && (l.streamId === event.artifactKey || l.entityKey === event.artifactKey))
  if (event.state === 'build_ok' || event.state === 'recovered') {
    return closeMatching(matched, event.timestampMs, `self_healed_by:${event.artifactKey}:${event.state}`)
  }
  if (event.state === 'merged' || event.state === 'closed') {
    return closeMatching(matched, event.timestampMs, `fulfilled_by_artifact:${event.artifactKey}:${event.state}`)
  }
  if (isOwnerRelated && (event.state === 'build_failed' || event.state === 'alert_firing')) {
    return [{ effect: 'upsertedLoops', input: {
      owner: event.owner,
      situationId,
      streamId: event.artifactKey,
      audienceScope: event.audienceScope,
      sensitivity: event.sensitivity ?? 'normal', dedupeKey: `art_fail:${event.artifactKey}`,
      state: 'pending_me',
      direction: 'i_owe',
      priority: event.state === 'alert_firing' ? 'P1' : 'P2',
      category: event.artifactKind,
      title: `${event.title} (${event.state})`,
      sourceQuote: event.summary ?? event.title,
      sourceRef: event.eventId,
      timestampMs: event.timestampMs,
    } }]
  }
  return []
}

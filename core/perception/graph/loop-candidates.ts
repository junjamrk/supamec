import type { ArtifactPerceptionEvent, AudienceScope, ChatPerceptionEvent, LoopState, SituationLoopRecord } from '../types.ts'
import { classifyThreadReply } from '../../proactivity/loop-ledger/thread-classification.ts'

const REQUEST_TO_OWNER_RE =
  /(?:帮我|帮忙|麻烦|需要你|请.{0,18}(?:帮|确认|核对|审批|看|处理|评审|排查|部署|合入|修复)|有进展吗|好了吗|修好了吗|能帮忙|please\s+(?:check|review|approve|deploy|fix|handle)|could\s+you)/iu

const OWNER_COMMITMENT_RE =
  /(?:我(?:明天|今天|下午|今晚|稍后|待会|下班前|马上)(?:问问|看下|处理|修|发你|同步|跟进|搞定)|我来(?:查|跟进|问))(?![完了好])/iu

const OWNER_COUNTER_QUESTION_RE =
  /(?:review\s*完了吗|评审完了吗|哪个\s*ppe|发我一下|提供一下|你先确认|再跑一轮看看|好了没[？?]?|[？?]\s*$)/iu

const PEER_TAKEOVER_RE =
  /(?:这次这个我先帮改|我先帮改了|这个我来改|我来跟进吧|我来对话触发吧|我接手处理|交给我来修|我先顶上|i['’]?ll\s+take\s+(?:this|it)\s+over)/iu

const COUNTERPARTY_BALL_TAKE_RE =
  /(?:我继续再跑一次|那我先试下|我再测一下|已并入技术方案|我这边先改)/iu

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
  opts: { allowCrossStreamFulfillment: boolean; ownerMentionedOrDm: boolean; linkedArtifactKey?: string },
): LoopCandidate[] {
  const text = event.text.trim()
  if (!text) return []
  const scope = event.accountId ? JSON.stringify([event.accountId, event.streamId, event.audienceScope]) : event.streamId
  const visibility = { accountId: event.accountId, grantVersion: event.grantVersion, sensitivity: event.sensitivity ?? 'normal' as const }
  const cardKey = (id: string) => event.accountId ? `card:${scope}:${id}` : `card:${id}`
  loops = loops.filter(l => l.accountId === event.accountId && (!event.accountId || l.audienceScope === event.audienceScope))
  const cm = event.cardMeta
  if (cm) {
    if (cm.terminalState && ['recovered', 'build_ok', 'resolved', 'auto_approved'].includes(cm.terminalState)) {
      if (!cm.entityKey) return []
      return closeMatching(loops.filter(l => l.dedupeKey === cardKey(cm.entityKey!)), event.timestampMs, 'card_' + cm.terminalState)
    }
    if (cm.actionableForOwner !== false && (!cm.terminalState || cm.terminalState === 'open' || cm.terminalState === 'build_failed')) {
      return [{ effect: 'upsertedLoops', input: {
        owner: event.owner,
        situationId,
        streamId: event.streamId,
        audienceScope: event.audienceScope,
        ...visibility, dedupeKey: cardKey(cm.entityKey ?? event.eventId),
        state: 'pending_me',
        direction: 'i_owe',
        priority: cm.isP0 ? 'P0' : 'P1',
        category: cm.category ?? 'card',
        title: text.slice(0, 120),
        sourceQuote: text.slice(0, 240),
        sourceRef: event.eventId,
        counterpartyId: event.senderId,
        timestampMs: event.timestampMs,
      } }]
    }
  }
  const local = loops.filter(l => l.streamId === event.streamId && (!event.replyToEventId || l.sourceRef === event.replyToEventId))
  const pending = local.filter(l => l.state === 'pending_me')
  if (event.isSelf) {
    if (classifyThreadReply(text, 'out') === 'substantive_clear') {
      if (pending.length !== 1) return []
      const resolution = 'owner_delivery:' + event.eventId
      if (event.replyToEventId) return closeMatching(pending, event.timestampMs, resolution)
      // A linked DM request and a single card from the same sender corroborate
      // each other. A bare reply or a shared situation alone is insufficient.
      const request = pending[0]!
      if (event.accountId || !opts.allowCrossStreamFulfillment || !event.audienceScope.startsWith('dm:')
        || request.category !== 'request' || !request.counterpartyId) return []
      const cards = loops.filter(l => l.dedupeKey.startsWith('card:') && l.state === 'pending_me'
        && l.counterpartyId === request.counterpartyId && l.streamId !== event.streamId)
      if (cards.length !== 1 || event.timestampMs <= Math.max(request.updatedAt, cards[0]!.updatedAt)) return []
      return closeMatching([request, cards[0]!], event.timestampMs, resolution)
    }
    if (OWNER_COMMITMENT_RE.test(text)) {
      return [{ effect: 'upsertedLoops', input: {
        owner: event.owner,
        situationId,
        streamId: event.streamId,
        audienceScope: event.audienceScope,
        ...visibility, dedupeKey: `self_commit:${situationId}:${event.eventId}`,
        state: 'pending_me',
        direction: 'i_owe',
        priority: 'P1',
        category: 'commitment',
        title: text.slice(0, 120),
        sourceQuote: text,
        sourceRef: event.eventId,
        timestampMs: event.timestampMs,
      } }]
    }
    if (!OWNER_COUNTER_QUESTION_RE.test(text)) return []
    if (pending.length > 1) return []
    if (pending.length) return pending.filter(loop => event.timestampMs >= loop.updatedAt)
      .map(loop => ({ effect: 'flippedToWaitingLoops', loop, state: 'waiting_other', at: event.timestampMs }))
    return [{ effect: 'flippedToWaitingLoops', input: {
      owner: event.owner,
      situationId,
      streamId: event.streamId,
      audienceScope: event.audienceScope,
      ...visibility, dedupeKey: `owner_wait:${scope}:${situationId}`,
      state: 'waiting_other',
      direction: 'waiting_on',
      priority: 'P2',
      category: 'waiting_for',
      title: text.slice(0, 120),
      sourceQuote: text,
      sourceRef: event.eventId,
      timestampMs: event.timestampMs,
    } }]
  }

  if (event.senderKind !== 'bot' && PEER_TAKEOVER_RE.test(text)) {
    if (pending.length !== 1) return []
    return pending.filter(loop => event.timestampMs > loop.updatedAt)
      .map(loop => ({ effect: 'peerClaimedLoops', loop, state: 'peer_claimed', claimedBy: event.senderId,
        at: event.timestampMs, resolution: 'peer_claimed_by:' + event.senderId }))
  }
  if (event.replyToEventId && pending.length === 1 && pending[0]!.counterpartyId === event.senderId && COUNTERPARTY_BALL_TAKE_RE.test(text)) {
    return closeMatching(pending, event.timestampMs, 'counterparty_took_next_step')
  }
  if (opts.ownerMentionedOrDm && (REQUEST_TO_OWNER_RE.test(text) || /[？?]$/u.test(text))) {
    return [{ effect: 'upsertedLoops', input: {
      owner: event.owner,
      situationId,
      streamId: event.streamId,
      audienceScope: event.audienceScope,
      ...visibility, dedupeKey: `req:${scope}:${event.eventId}`,
      entityKey: opts.linkedArtifactKey,
      state: 'pending_me',
      direction: 'i_owe',
      priority:
        event.cardMeta?.isP0 ||
        (event.audienceScope.startsWith('dm:') && /(?:\b(?:p0|sev0|sev1)\b|生产故障|线上故障|紧急故障|高危漏洞)/iu.test(text))
          ? 'P0'
          : 'P1',
      category: 'request',
      title: text.slice(0, 120),
      sourceQuote: text,
      sourceRef: event.eventId,
      counterpartyId: event.senderId,
      timestampMs: event.timestampMs,
    } }]
  }
  return []
}

export function extractArtifactLoopCandidates(
  event: ArtifactPerceptionEvent, situationId: string, loops: SituationLoopRecord[], isOwnerRelated: boolean,
  promisedBy?: string,
): LoopCandidate[] {
  const matched = loops.filter(l => l.streamId === event.artifactKey || l.entityKey === event.artifactKey
    || (l.sourceRef === promisedBy && l.entityKey === situationId && l.category === 'request'))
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

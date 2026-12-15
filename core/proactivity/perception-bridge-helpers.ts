import { z } from 'zod'
import type { IngestResult, PerceptionEngine } from '../perception/engine.ts'
import type {
  AudienceScope,
  ClaimPredicate,
  PerceptionEvent,
  ProactiveProposal,
  ReleaseBoundaryKind,
  SituationClaimRecord,
  StructuredModelPort,
  WorkflowStateKind,
} from '../perception/types.ts'
import { plainText, type Change, type Ref } from '../domain.ts'
import { ClaimsStore } from '../knowledge/claims-store.ts'
import type { TrustTag as KbTrustTag } from '../knowledge/trust.ts'
import type { ModelPort } from '../ports.ts'
import { AttentionEngine, formatAttentionDay } from './attention.ts'
import type { DeferredAgencyCoordinator } from './deferred-agency.ts'
import type { UnifiedLoopLedger } from './unified-loops.ts'

export type { ReleaseBoundaryKind }

export interface PerceptionStatsSnapshot {
  phaticCollapsedCount: number
  deepFlowBufferedCount: number
  stateLabel: WorkflowStateKind
  totalIngestedCount: number
  zeroTokenCount: number
  triageModelCallsCount: number
  deterministicRatio: number
  releaseBoundary?: ReleaseBoundaryKind
}

export interface PerceptionBridgeDeps {
  authorizeSharedMatter?: import('../perception/shared-matter.ts').AuthorizeSharedMatter
  vocabulary?: import('../pack-ports.ts').PerceptionVocabulary
  clock?: import('../clock.ts').Clock
  microBatchDelayMs?: number
  onError?: (error: unknown) => void
  db: import('node:sqlite').DatabaseSync
  owner: string
  openLoops: UnifiedLoopLedger
  attentionEngine: AttentionEngine
  deferredAgency?: DeferredAgencyCoordinator
  claimsStore?: ClaimsStore
  triageModel?: ModelPort
  triageDailyBudget?: number
  triageBurstCapacity?: number
  triageRefillPerEvent?: number
  clockMs?: () => number
  onSseEvent?: (event: string, data: unknown) => void
}

export type InboundChangeInput =
  | PerceptionEvent
  | {
      source: string
      member?: Ref
      row: Change
      at: number
      isBoss?: boolean
      isP0?: boolean
      immediateFlush?: boolean
      sensitivity?: 'normal' | 'l4' | 'unknown'
      projectHint?: string | null
      cardMeta?: NonNullable<Extract<PerceptionEvent, { kind: 'chat' }>['cardMeta']>
    }

export interface BridgeIngestResult extends IngestResult {
  zeroToken: boolean
  disposition: string
  projectedLoopIds: string[]
  projectedClaimIds: string[]
  bufferedForDeepFlow: number
  p0BreakthroughIds: string[]
}

export interface BridgePresenceInput {
  owner?: string
  timestampMs?: number
  frontApp?: string
  front_app?: string
  windowTitle?: string | null
  activeUrl?: string | null
  repoPath?: string | null
  activeRepoPath?: string | null
  gitBranch?: string | null
  axErrorSnippet?: string | null
  idleSeconds?: number
  micActive?: boolean
  micBusy?: boolean
  locked?: boolean
  inMeeting?: boolean
  gitChanged?: boolean
  inCalendarMeetingId?: string | null
  focusMode?: string | null
  focus?: string | null
  charging?: boolean | null
  batteryPercent?: number | null
  canNotify?: boolean
  source?: 'state_probe' | 'osascript' | 'manual'
}

export interface OwnerVerifiedRegistrationInput {
  owner?: string
  brain?: 'work' | 'private'
  kind?: 'memory' | 'todo' | 'claim'
  subjectId: string
  predicate?: ClaimPredicate
  topicKey?: string
  value: string
  title?: string
  streamId?: string
  sourceRef?: string
  audienceScope?: AudienceScope
  nowMs?: number
}

export function mapTrustTagToKb(tag: SituationClaimRecord['trustTag']): KbTrustTag {
  switch (tag) {
    case 'owner_verified': return 'owner_verified'
    case 'sor_authoritative':
    case 'repo_declared': return 'repo_declared'
    case 'agent_inferred': return 'agent_dreamed'
    case 'third_party_untrusted': return 'third_party_untrusted'
  }
}

export function chatAudienceScope(row: Pick<Change, 'conversationKind' | 'stream'>): AudienceScope {
  // Native ids are opaque. No cross-room disclosure when the source lacks an audience.
  return row.conversationKind === 'dm' ? `dm:${row.stream}`
    : row.conversationKind === 'group' || row.conversationKind === 'topic' ? `group:${row.stream}`
    : 'local_private'
}

export function convertInboundToPerceptionEvent(
  owner: string,
  input: InboundChangeInput,
): { event: PerceptionEvent; immediateFlush: boolean; isBossUrgent: boolean } {
  if ('kind' in input && (input.kind === 'chat' || input.kind === 'artifact' || input.kind === 'meeting' || input.kind === 'presence')) {
    return { event: input, immediateFlush: input.kind !== 'chat', isBossUrgent: false }
  }
  const row = input.row
  const text = row.content ? plainText(row.content) : ''
  const mentions: string[] = []
  for (const b of row.content?.blocks ?? []) {
    if (b.type === 'text') {
      for (const s of b.spans) {
        if (s.type === 'mention') {
          mentions.push(s.ref)
          if (s.ref === owner || s.ref.endsWith(`/${encodeURIComponent(owner)}`)) {
            if (!mentions.includes(owner)) mentions.push(owner)
          }
        }
      }
    }
  }
  const audienceScope = chatAudienceScope(row)
  const cardMeta = input.cardMeta ?? (input.isP0 ? { isP0: true, category: 'alert' as const, actionableForOwner: true } : undefined)
  return {
    immediateFlush: input.immediateFlush ?? false,
    isBossUrgent: Boolean(input.isBoss && input.isP0),
    event: {
      kind: 'chat',
      eventId: row.id,
      owner,
      streamId: row.stream,
      audienceScope,
      senderId: row.author,
      ...(input.member ? { accountId: input.member } : {}),
      senderKind: row.authorKind === 'bot' || row.authorKind === 'agent' ? 'bot' : 'human',
      isSelf: row.isSelf,
      text,
      timestampMs: input.at,
      ...(row.replyTo ? { replyToEventId: row.replyTo } : {}),
      ...(row.thread ? { threadRootId: row.thread } : {}),
      mentions,
      sensitivity: audienceScope === 'local_private' ? 'l4' : input.sensitivity ?? 'normal',
      projectHint: input.projectHint ?? null,
      ...(cardMeta ? { cardMeta } : {}),
    },
  }
}

export function collectAssimilatedIds(params: {
  engine: PerceptionEngine
  owner: string
  res: IngestResult
  sinceMs: number
}): { loopIds: string[]; claimIds: string[] } {
  const { engine, owner, res, sinceMs } = params
  const loopIds: string[] = []
  const claimIds: string[] = []
  const sitIds = res.assimilatedSituations.map((s) => s.situationId)
  if (sitIds.length === 0) return { loopIds, claimIds }

  for (const loop of engine.graph.loops.listLoops(owner, { situationIds: sitIds })) loopIds.push(loop.loopId)
  const claims = engine.graph.claims.queryClaims({ owner, situationIds: sitIds })
  for (const sc of claims) {
    if (sc.tRecordedAt < sinceMs && sc.tValidFrom < sinceMs) continue
    claimIds.push(sc.claimId)
  }
  return { loopIds, claimIds }
}

export function createBudgetedModelAdapter(
  port: ModelPort,
  quota: { reserveCall: (nowMs: number) => boolean; clockMs: () => number },
): StructuredModelPort {
  return {
    providerName: port.model,
    isLiveModel: true,
    generateStructured: async <T>(req: Parameters<StructuredModelPort['generateStructured']>[0]): Promise<T> => {
      const now = quota.clockMs()
      if (!quota.reserveCall(now)) {
        throw new Error('perception_triage_quota_exhausted')
      }

      const out = await port.generate({
        purpose: 'classify',
        promptVersion: 'perception-bridge-v1',
        sensitivity: req.sensitivity ?? 'normal',
        instructions: req.systemPrompt,
        context: req.userPrompt,
        schemaName: req.schemaName,
        output: z.unknown() as z.ZodType<T>,
      })
      return req.parse(out) as T
    },
  }
}

export function resolveDayBucket(nowMs: number): string {
  return formatAttentionDay(nowMs)
}

export function writeOwnerVerifiedRecords(params: {
  engine: PerceptionEngine
  input: OwnerVerifiedRegistrationInput
  owner: string
  now: number
}): { situationClaim: SituationClaimRecord | null; kbClaimId: string | null; loopId: string | null } {
  const { engine, input, owner, now } = params
  const brain = input.brain ?? 'work'
  const predicate: ClaimPredicate = input.predicate ?? (input.kind === 'todo' ? 'commitment' : 'decision')
  const topicKey = (input.topicKey ?? input.subjectId).trim().toLowerCase() || 'default'
  const sourceRef = input.sourceRef ?? `owner_ui:${now}`
  const audienceScope: AudienceScope = input.audienceScope ?? (brain === 'private' ? 'local_private' : 'system:owner_ui')
  const sensitivity = brain === 'private' ? 'l4' : 'normal'

  const sitRes = engine.graph.claims.reconcile({
    owner,
    brain,
    situationId: null,
    subjectId: input.subjectId,
    predicate,
    topicKey,
    value: input.value,
    trustTag: 'owner_verified',
    sensitivity,
    audienceScope,
    occurredAtMs: now,
    recordedAtMs: now,
    sourceRef,
    sourceQuote: input.value,
    confidence: 1.0,
  })
  const kbClaimId = sitRes.claim?.claimId ?? null
  let loopId: string | null = null
  if (input.kind === 'todo') {
    const streamId = input.streamId ?? input.subjectId
    const sl = engine.graph.loops.upsertLoop({
      owner,
      situationId: null,
      streamId,
      audienceScope,
      dedupeKey: `owner_todo:${owner}:${streamId}:${topicKey}`,
      state: 'pending_me',
      direction: 'i_owe',
      priority: 'P1',
      category: 'commitment',
      title: input.title ?? input.value,
      sourceQuote: input.value,
      sourceRef,
      entityKey: input.subjectId,
      originSource: 'owner_verified',
      timestampMs: now,
    })
    loopId = sl.loopId
  }
  return { situationClaim: sitRes.claim, kbClaimId, loopId }
}

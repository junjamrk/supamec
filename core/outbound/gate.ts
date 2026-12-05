import { opSchema, participantRefSchema, streamSchema } from '../domain.ts'
import type { Op, Ref, SendMode } from '../domain.ts'
import { writeResultSchema } from '../ports.ts'
import type { Clock, UserSessionConnector, WriteResult } from '../ports.ts'
import type { DraftRepository } from '../intents/drafts.ts'
import {
  evaluateAntiPingPong,
  type AntiPingPongDecision,
  type AntiPingPongInput,
  type ConversationTurnSample,
} from '../proactivity/anti-pingpong.ts'
import { DEFAULT_BREAKER_STREAM, P1_GATE, P1_INITIATIVE } from './breaker.ts'
import type { AutoSendBreaker, BreakerState, StreamBreakerDetails } from './breaker.ts'
import { OutboundEchoRegistry } from './echo.ts'
import {
  bindingOf,
  bindingsMatch,
  computeIntentIdempotencyKey,
  evaluateGroupAudience,
  evaluateRedLines,
  extractOpText,
  normalizeBinding,
  OutboundError,
} from './intents.ts'
import type {
  ApprovalBinding,
  IntentFilter,
  OutboundActionKind,
  OutboundIntentRecord,
  OutboundStore,
  ProvenanceItem,
  StopState,
  TargetKind,
} from './intents.ts'
import {
  applyAiCloneSuffix,
  applyAiCloneSuffixToOp,
  assertSendModeAllowed,
  GLOBAL_DEFAULT_INITIATIVE,
  GLOBAL_DEFAULT_SEND_MODE,
  LARKX_AUTO_BAN_RISK_WARNING,
  LARKX_AUTO_MIN_JITTER_MS,
  resolveSendPolicy,
  SendModeStore,
} from './send-mode.ts'
import type {
  Initiative,
  PromotionEventRecord,
  RecordPromotionEventInput,
  SendModePolicyRecord,
  SendTransportPlan,
  SetSendModePolicyInput,
} from './send-mode.ts'

export { P1_GATE, P1_INITIATIVE }
export const RECOVERY_APPROVAL_TTL_MS = 300_000

export type OutboundConnector = Pick<UserSessionConnector, 'write' | 'reconcile'>
export type DraftInitiator = 'owner' | 'agent' | 'background' | 'rule' | (string & {})
export type UnknownResolutionAction = 'mark_sent' | 'abandon' | 'resend'

export type SnapshotProvider = (
  intent: OutboundIntentRecord,
) => ApprovalBinding | null | Promise<ApprovalBinding | null>

export type ContextRevProvider = (owner: string, scopeKey: string) => number

export interface OutboundGateDeps {
  store: OutboundStore
  connector: OutboundConnector
  clock: Clock
  breaker: AutoSendBreaker
  drafts?: DraftRepository
  snapshotProvider?: SnapshotProvider
  contextRevProvider?: ContextRevProvider
  approvalTtlMs?: number
  sendModes?: SendModeStore
  echoRegistry?: OutboundEchoRegistry
  autoSendConnector?: OutboundConnector
  sleep?: (ms: number) => Promise<void>
}

export interface CreateDraftInput {
  owner: string
  initiatedBy: DraftInitiator
  project: string
  sourceRef: string
  draftId?: string
  draftRevision?: number
  target: Ref
  targetKind: TargetKind
  op: Op
  knowledgeRevisions: readonly string[]
  audience: readonly Ref[]
  grantVersion: string
  provenance?: readonly ProvenanceItem[]
  actionKind?: OutboundActionKind
  contextScopeKey?: string
  contextRev?: number
  ownerHasSentToTarget?: boolean
  ownerHasPostedInTarget?: boolean
  sourceMembers?: readonly Ref[]
  ownerTenant?: string
  externalMembers?: readonly Ref[]
  contactRef?: string
  category?: string
  isChildSession?: boolean
  requestedSendMode?: SendMode
  memoryTrustTags?: readonly string[]
  hasMentionAll?: boolean
  requestedJitterMs?: number
  inboundMessageId?: string
  inboundReplyTo?: string
  inboundAuthorKind?: 'human' | 'bot' | 'agent'
  inboundIsSelf?: boolean
  inboundText?: string
  recentTurns?: readonly ConversationTurnSample[]
  consecutiveBotTurns?: number
  maxConsecutiveBotTurns?: number
}

export interface ExecuteAutoSendResult {
  executed: boolean
  intent: OutboundIntentRecord
  transportPlan: SendTransportPlan
}

export interface ApprovalInput {
  draftRevision: number
  knowledgeRevisions: readonly string[]
  audience: readonly Ref[]
  grantVersion: string
  expectedContextRev?: number
  acknowledgedRedLines?: boolean
}

export type ResolveUnknownResult =
  | { action: 'mark_sent', intent: OutboundIntentRecord }
  | { action: 'abandon', intent: OutboundIntentRecord }
  | { action: 'resend', intent: OutboundIntentRecord, previous: OutboundIntentRecord }

export interface RecoveryReport {
  reconciled: OutboundIntentRecord[]
  submitted: OutboundIntentRecord[]
  reverted: OutboundIntentRecord[]
  paused: OutboundIntentRecord[]
}

function validateParticipants(refs: readonly Ref[] | undefined, label: string): Ref[] | undefined {
  if (refs === undefined) return undefined
  const validated: Ref[] = []
  for (const ref of refs) {
    const parsed = participantRefSchema.safeParse(ref)
    if (!parsed.success) {
      throw new OutboundError(400, 'invalid_state', `Invalid participant ref in ${label}`)
    }
    validated.push(parsed.data)
  }
  return validated
}

function draftBodyForOp(op: Op): string {
  if ((op.kind === 'send' || op.kind === 'reply' || op.kind === 'edit') && op.text.trim().length > 0) {
    return op.text
  }
  return JSON.stringify(op)
}

export class OutboundGate {
  private readonly store: OutboundStore
  private readonly connector: OutboundConnector
  private readonly autoSendConnector: OutboundConnector
  private readonly clock: Clock
  private readonly breaker: AutoSendBreaker
  private readonly drafts?: DraftRepository
  private readonly snapshotProvider?: SnapshotProvider
  private readonly contextRevProvider?: ContextRevProvider
  private readonly sendModes?: SendModeStore
  private readonly echoRegistry?: OutboundEchoRegistry
  private readonly approvalTtlMs: number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly inFlight = new Map<string, Promise<OutboundIntentRecord>>()

  constructor(deps: OutboundGateDeps) {
    const ttl = deps.approvalTtlMs ?? RECOVERY_APPROVAL_TTL_MS
    if (!Number.isSafeInteger(ttl) || ttl < 0) {
      throw new RangeError('approvalTtlMs must be a non-negative safe integer')
    }
    this.store = deps.store
    this.connector = deps.connector
    this.autoSendConnector = deps.autoSendConnector ?? deps.connector
    this.clock = deps.clock
    this.breaker = deps.breaker
    this.drafts = deps.drafts
    this.snapshotProvider = deps.snapshotProvider
    this.contextRevProvider = deps.contextRevProvider
    this.sendModes = deps.sendModes ?? (deps.store.hasV2Schema() ? new SendModeStore(deps.store.rawDb) : undefined)
    this.echoRegistry = deps.echoRegistry ?? (deps.store.hasV2Schema() ? new OutboundEchoRegistry(deps.store.rawDb) : undefined)
    this.approvalTtlMs = ttl
    this.sleep = deps.sleep ?? ((ms: number) => (ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve()))
  }

  private nowMs(): number {
    return this.clock.now().getTime()
  }

  private async safeReconcile(idempotencyKey: string, connector: OutboundConnector = this.connector): Promise<WriteResult> {
    try {
      const raw = await connector.reconcile(idempotencyKey)
      return writeResultSchema.parse(raw)
    } catch {
      return { state: 'unknown' }
    }
  }

  private recordOutcome(
    owner: string,
    key: string,
    result: WriteResult,
    echoMeta?: { sendChannel: 'lark_cli_auto' | 'larkx_manual' | 'larkx_auto_risk', textOverride?: string },
  ): OutboundIntentRecord {
    const at = this.nowMs()
    const saved = this.store.markOutcome(owner, key, result, at)
    if (saved.state === 'confirmed' && saved.receipt !== undefined && this.echoRegistry) {
      const bodyText = echoMeta?.textOverride ?? saved.effectiveText ?? extractOpText(saved.op)
      if (bodyText.trim().length > 0) {
        this.echoRegistry.record({
          owner: saved.owner,
          messageId: saved.receipt,
          stream: saved.target,
          text: bodyText,
          sourceIntentId: saved.idempotencyKey,
          sendChannel: echoMeta?.sendChannel ?? saved.sendChannel ?? 'larkx_manual',
          createdAt: at,
        })
      }
    }
    if (saved.state === 'confirmed' && saved.receipt !== undefined && saved.draftId !== undefined && this.drafts) {
      const linked = this.drafts.getAt(saved.owner, saved.draftId, at)
      if (linked && linked.project === saved.project && linked.revision >= saved.draftRevision && at >= linked.recordedAt) {
        this.drafts.recordConfirmed(
          {
            owner: saved.owner,
            project: saved.project,
            id: saved.idempotencyKey,
            receipt: saved.receipt,
            draftId: saved.draftId,
            draftRevision: saved.draftRevision,
          },
          at,
        )
      }
    }
    return saved
  }

  private async dispatchSubmitted(
    intent: OutboundIntentRecord,
    options?: {
      connector?: OutboundConnector
      opOverride?: Op
      sendChannel?: 'lark_cli_auto' | 'larkx_manual' | 'larkx_auto_risk'
    },
  ): Promise<OutboundIntentRecord> {
    const conn = options?.connector ?? this.connector
    const op = options?.opOverride ?? intent.op
    let result: WriteResult
    try {
      const raw = await conn.write(intent.target, op, intent.idempotencyKey, intent.grantVersion)
      result = writeResultSchema.parse(raw)
    } catch {
      result = await this.safeReconcile(intent.idempotencyKey, conn)
    }
    return this.recordOutcome(intent.owner, intent.idempotencyKey, result, {
      sendChannel: options?.sendChannel ?? intent.sendChannel ?? 'larkx_manual',
      ...(options?.opOverride !== undefined ? { textOverride: extractOpText(options.opOverride) } : {}),
    })
  }

  private isLinkedDraftStale(intent: OutboundIntentRecord, expectedRevision: number, at: number): boolean {
    if (!this.drafts || intent.draftId === undefined) return false
    const draft = this.drafts.getAt(intent.owner, intent.draftId, at)
    if (!draft) return true
    return draft.revision !== expectedRevision || draft.staleRefs.length > 0
  }

  private evaluateAutoSendAntiPingPong(params: {
    owner: string
    target: Ref
    sourceRef: string
    op: Op
    at: number
    inboundMessageId?: string
    inboundReplyTo?: string
    inboundAuthorKind?: 'human' | 'bot' | 'agent'
    inboundIsSelf?: boolean
    inboundText?: string
    recentTurns?: readonly ConversationTurnSample[]
    consecutiveBotTurns?: number
    maxConsecutiveBotTurns?: number
  }): AntiPingPongDecision {
    const inferredMessageId =
      params.inboundMessageId
      ?? (params.sourceRef.startsWith('ref:') && params.sourceRef.includes('/message/') ? params.sourceRef : undefined)
    const inferredReplyTo =
      params.inboundReplyTo
      ?? (params.op.kind === 'reply' && params.op.target !== undefined ? params.op.target : undefined)
    const inferredAuthorKind =
      params.inboundAuthorKind
      ?? (params.op.kind === 'reply' && params.op.target !== undefined && params.inboundMessageId === undefined
        ? 'agent'
        : 'human')
    const antiInput: AntiPingPongInput = {
      owner: params.owner,
      stream: params.target,
      ...(inferredMessageId !== undefined ? { messageId: inferredMessageId } : {}),
      ...(inferredReplyTo !== undefined ? { replyTo: inferredReplyTo } : {}),
      authorKind: inferredAuthorKind,
      ...(params.inboundIsSelf !== undefined ? { isSelf: params.inboundIsSelf } : {}),
      text: params.inboundText ?? '',
      nowMs: params.at,
      ...(params.recentTurns !== undefined ? { recentTurns: params.recentTurns } : {}),
      ...(params.consecutiveBotTurns !== undefined ? { consecutiveBotTurns: params.consecutiveBotTurns } : {}),
      ...(params.maxConsecutiveBotTurns !== undefined ? { maxConsecutiveBotTurns: params.maxConsecutiveBotTurns } : {}),
    }
    const db = this.store.hasV2Schema() ? this.store.rawDb : undefined
    return evaluateAntiPingPong(antiInput, db)
  }

  private resolveDraftTransportPlan(params: {
    owner: string
    target: Ref
    sourceRef: string
    op: Op
    idempotencyKey: string
    redLines: ReturnType<typeof evaluateRedLines>
    contactRef?: string
    category?: string
    isChildSession?: boolean
    requestedSendMode?: SendMode
    memoryTrustTags?: readonly string[]
    requestedJitterMs?: number
    inboundMessageId?: string
    inboundReplyTo?: string
    inboundAuthorKind?: 'human' | 'bot' | 'agent'
    inboundIsSelf?: boolean
    inboundText?: string
    recentTurns?: readonly ConversationTurnSample[]
    consecutiveBotTurns?: number
    maxConsecutiveBotTurns?: number
    at: number
  }): SendTransportPlan {
    if (params.requestedSendMode !== undefined) {
      assertSendModeAllowed(params.requestedSendMode)
    }
    const contactRef = params.contactRef ?? params.target
    const category = params.category ?? 'general'
    const policy = this.sendModes
      ? this.sendModes.getPolicy(params.owner, contactRef, category, params.at)
      : {
        initiative: GLOBAL_DEFAULT_INITIATIVE,
        sendMode: GLOBAL_DEFAULT_SEND_MODE,
        autoSilentEligible: false,
      }
    const breakerDecision = this.breaker.canAutoSend(params.owner, params.target)
    const allowLarkxAutoSend = this.store.getAllowLarkxAutoSend(params.owner)
    const text = extractOpText(params.op)
    const plan = resolveSendPolicy({
      policy,
      ...(params.requestedSendMode !== undefined ? { requestedSendMode: params.requestedSendMode } : {}),
      ...(params.isChildSession !== undefined ? { isChildSession: params.isChildSession } : {}),
      redLines: params.redLines,
      ...(params.memoryTrustTags !== undefined ? { memoryTrustTags: params.memoryTrustTags } : {}),
      breakerAllowed: breakerDecision.allowed,
      allowLarkxAutoSend,
      ...(params.requestedJitterMs !== undefined ? { requestedJitterMs: params.requestedJitterMs } : {}),
      idempotencyKey: params.idempotencyKey,
      chatId: params.target,
      ...(params.op.kind === 'reply' && params.op.target !== undefined ? { replyMessageId: params.op.target } : {}),
      text,
    })
    if (plan.effectiveSendMode === 'auto-silent') {
      const antiPingPong = this.evaluateAutoSendAntiPingPong(params)
      if (!antiPingPong.allowAutoReply) {
        return {
          effectiveSendMode: 'default',
          requiresHumanApproval: true,
          channel: 'larkx_manual',
          command: 'larkx',
          appendAiCloneSuffix: false,
          suffix: '',
          jitterMs: 0,
          downgradedFrom: 'auto-silent',
          downgradedReason: `anti_pingpong_${antiPingPong.reason}`,
        }
      }
    }
    return plan
  }

  evaluateDraftPlan(input: CreateDraftInput): SendTransportPlan {
    const parsedTarget = streamSchema.parse(input.target)
    const parsedOp = opSchema.parse(input.op)
    const audience = validateParticipants(input.audience, 'audience')!
    const externalMembers = validateParticipants(input.externalMembers, 'externalMembers')
    const draftRevision = input.draftRevision ?? 1
    const provenance: readonly ProvenanceItem[] =
      input.provenance && input.provenance.length > 0
        ? input.provenance
        : [{ kind: 'entity', ref: input.sourceRef || 'unknown', sensitivity: 'unknown' }]
    const idempotencyKey = computeIntentIdempotencyKey({
      owner: input.owner,
      sourceRef: input.sourceRef,
      target: parsedTarget,
      op: parsedOp,
      draftRevision,
      resendIndex: 0,
    })
    const redLines = evaluateRedLines({
      target: parsedTarget,
      targetKind: input.targetKind,
      provenance,
      op: parsedOp,
      audience,
      ...(input.actionKind !== undefined ? { actionKind: input.actionKind } : {}),
      ...(input.ownerHasSentToTarget !== undefined ? { ownerHasSentToTarget: input.ownerHasSentToTarget } : {}),
      ...(input.ownerHasPostedInTarget !== undefined ? { ownerHasPostedInTarget: input.ownerHasPostedInTarget } : {}),
      ...(externalMembers !== undefined ? { externalMembers } : {}),
      ...(input.ownerTenant !== undefined ? { ownerTenant: input.ownerTenant } : {}),
      ...(input.hasMentionAll !== undefined ? { hasMentionAll: input.hasMentionAll } : {}),
    })
    return this.resolveDraftTransportPlan({
      owner: input.owner,
      target: parsedTarget,
      sourceRef: input.sourceRef,
      op: parsedOp,
      idempotencyKey,
      redLines,
      ...(input.contactRef !== undefined ? { contactRef: input.contactRef } : {}),
      ...(input.category !== undefined ? { category: input.category } : {}),
      ...(input.isChildSession !== undefined ? { isChildSession: input.isChildSession } : {}),
      ...(input.requestedSendMode !== undefined ? { requestedSendMode: input.requestedSendMode } : {}),
      ...(input.memoryTrustTags !== undefined ? { memoryTrustTags: input.memoryTrustTags } : {}),
      ...(input.requestedJitterMs !== undefined ? { requestedJitterMs: input.requestedJitterMs } : {}),
      ...(input.inboundMessageId !== undefined ? { inboundMessageId: input.inboundMessageId } : {}),
      ...(input.inboundReplyTo !== undefined ? { inboundReplyTo: input.inboundReplyTo } : {}),
      ...(input.inboundAuthorKind !== undefined ? { inboundAuthorKind: input.inboundAuthorKind } : {}),
      ...(input.inboundIsSelf !== undefined ? { inboundIsSelf: input.inboundIsSelf } : {}),
      ...(input.inboundText !== undefined ? { inboundText: input.inboundText } : {}),
      ...(input.recentTurns !== undefined ? { recentTurns: input.recentTurns } : {}),
      ...(input.consecutiveBotTurns !== undefined ? { consecutiveBotTurns: input.consecutiveBotTurns } : {}),
      ...(input.maxConsecutiveBotTurns !== undefined ? { maxConsecutiveBotTurns: input.maxConsecutiveBotTurns } : {}),
      at: this.nowMs(),
    })
  }

  private buildAndSaveDraft(
    input: CreateDraftInput,
    options: { allowNonOwnerWhenDowngraded?: boolean } = {},
  ): { saved: OutboundIntentRecord, transportPlan: SendTransportPlan } {
    if (input.requestedSendMode !== undefined) {
      assertSendModeAllowed(input.requestedSendMode)
    }
    const parsedTarget = streamSchema.safeParse(input.target)
    if (!parsedTarget.success) {
      throw new OutboundError(400, 'invalid_state', 'Invalid target conversation ref')
    }
    const parsedOp = opSchema.safeParse(input.op)
    if (!parsedOp.success) {
      throw new OutboundError(400, 'invalid_state', 'Unsupported outbound operation')
    }
    const audience = validateParticipants(input.audience, 'audience')!
    const sourceMembers = validateParticipants(input.sourceMembers, 'sourceMembers')
    const externalMembers = validateParticipants(input.externalMembers, 'externalMembers')
    const draftRevision = input.draftRevision ?? 1
    // Fail closed: missing or empty provenance is treated as 'unknown' sensitivity.
    const provenance: readonly ProvenanceItem[] =
      input.provenance && input.provenance.length > 0
        ? input.provenance
        : [{ kind: 'entity', ref: input.sourceRef || 'unknown', sensitivity: 'unknown' }]

    const idempotencyKey = computeIntentIdempotencyKey({
      owner: input.owner,
      sourceRef: input.sourceRef,
      target: parsedTarget.data,
      op: parsedOp.data,
      draftRevision,
      resendIndex: 0,
    })

    const redLines = evaluateRedLines({
      target: parsedTarget.data,
      targetKind: input.targetKind,
      provenance,
      op: parsedOp.data,
      audience,
      ...(input.actionKind !== undefined ? { actionKind: input.actionKind } : {}),
      ...(input.ownerHasSentToTarget !== undefined ? { ownerHasSentToTarget: input.ownerHasSentToTarget } : {}),
      ...(input.ownerHasPostedInTarget !== undefined ? { ownerHasPostedInTarget: input.ownerHasPostedInTarget } : {}),
      ...(externalMembers !== undefined ? { externalMembers } : {}),
      ...(input.ownerTenant !== undefined ? { ownerTenant: input.ownerTenant } : {}),
      ...(input.hasMentionAll !== undefined ? { hasMentionAll: input.hasMentionAll } : {}),
    })
    const at = this.nowMs()
    const transportPlan = this.resolveDraftTransportPlan({
      owner: input.owner,
      target: parsedTarget.data,
      sourceRef: input.sourceRef,
      op: parsedOp.data,
      idempotencyKey,
      redLines,
      ...(input.contactRef !== undefined ? { contactRef: input.contactRef } : {}),
      ...(input.category !== undefined ? { category: input.category } : {}),
      ...(input.isChildSession !== undefined ? { isChildSession: input.isChildSession } : {}),
      ...(input.requestedSendMode !== undefined ? { requestedSendMode: input.requestedSendMode } : {}),
      ...(input.memoryTrustTags !== undefined ? { memoryTrustTags: input.memoryTrustTags } : {}),
      ...(input.requestedJitterMs !== undefined ? { requestedJitterMs: input.requestedJitterMs } : {}),
      ...(input.inboundMessageId !== undefined ? { inboundMessageId: input.inboundMessageId } : {}),
      ...(input.inboundReplyTo !== undefined ? { inboundReplyTo: input.inboundReplyTo } : {}),
      ...(input.inboundAuthorKind !== undefined ? { inboundAuthorKind: input.inboundAuthorKind } : {}),
      ...(input.inboundIsSelf !== undefined ? { inboundIsSelf: input.inboundIsSelf } : {}),
      ...(input.inboundText !== undefined ? { inboundText: input.inboundText } : {}),
      ...(input.recentTurns !== undefined ? { recentTurns: input.recentTurns } : {}),
      ...(input.consecutiveBotTurns !== undefined ? { consecutiveBotTurns: input.consecutiveBotTurns } : {}),
      ...(input.maxConsecutiveBotTurns !== undefined ? { maxConsecutiveBotTurns: input.maxConsecutiveBotTurns } : {}),
      at,
    })

    if (
      input.initiatedBy !== 'owner'
      && transportPlan.effectiveSendMode !== 'auto-silent'
      && !options.allowNonOwnerWhenDowngraded
    ) {
      throw new OutboundError(403, 'p1_manual_only', 'P1 allows owner-initiated drafts only')
    }

    const contextScopeKey = input.contextScopeKey
    const contextRev =
      input.contextRev !== undefined
        ? input.contextRev
        : contextScopeKey !== undefined && this.contextRevProvider
          ? this.contextRevProvider(input.owner, contextScopeKey)
          : undefined
    const audienceWarnings = evaluateGroupAudience({
      targetKind: input.targetKind,
      targetMembers: audience,
      ...(sourceMembers !== undefined ? { sourceMembers } : {}),
      ...(input.ownerTenant !== undefined ? { ownerTenant: input.ownerTenant } : {}),
      ...(externalMembers !== undefined ? { externalMembers } : {}),
    })

    const rawText = extractOpText(parsedOp.data)
    const effectiveText =
      rawText.length > 0 && transportPlan.appendAiCloneSuffix ? applyAiCloneSuffix(rawText) : undefined

    const saved = this.store.saveDraftIntent(
      {
        owner: input.owner,
        idempotencyKey,
        project: input.project,
        sourceRef: input.sourceRef,
        ...(input.draftId !== undefined ? { draftId: input.draftId } : {}),
        draftRevision,
        resendIndex: 0,
        target: parsedTarget.data,
        targetKind: input.targetKind,
        op: parsedOp.data,
        knowledgeRevisions: input.knowledgeRevisions,
        audience,
        grantVersion: input.grantVersion,
        provenance,
        redLines,
        audienceWarnings,
        ...(input.actionKind !== undefined ? { actionKind: input.actionKind } : {}),
        ...(contextScopeKey !== undefined ? { contextScopeKey } : {}),
        ...(contextRev !== undefined ? { contextRev } : {}),
        ...(input.contactRef !== undefined ? { contactRef: input.contactRef } : {}),
        ...(input.category !== undefined ? { category: input.category } : {}),
        ...(input.contactRef !== undefined || input.category !== undefined || input.requestedSendMode !== undefined
          ? { sendMode: transportPlan.effectiveSendMode, sendChannel: transportPlan.channel }
          : {}),
        ...(input.isChildSession !== undefined ? { isChildSession: input.isChildSession } : {}),
        ...(input.memoryTrustTags !== undefined ? { memoryTrustTags: input.memoryTrustTags } : {}),
        ...(effectiveText !== undefined ? { effectiveText } : {}),
        ...(transportPlan.jitterMs > 0 ? { jitterMs: transportPlan.jitterMs } : {}),
        ...(transportPlan.banRiskWarning !== undefined ? { banRiskWarning: transportPlan.banRiskWarning } : {}),
      },
      at,
    )

    if (this.drafts && saved.draftId !== undefined && draftRevision === 1) {
      if (!this.drafts.getAt(saved.owner, saved.draftId, at)) {
        this.drafts.recordManual(
          {
            owner: saved.owner,
            project: saved.project,
            id: saved.draftId,
            target: saved.target,
            body: draftBodyForOp(saved.op),
            knowledgeRefs: saved.knowledgeRevisions,
          },
          at,
        )
      }
    }

    return { saved, transportPlan }
  }

  createDraft(input: CreateDraftInput): OutboundIntentRecord {
    return this.buildAndSaveDraft(input).saved
  }

  async executeAutoSend(input: CreateDraftInput): Promise<ExecuteAutoSendResult> {
    if (this.store.isStopped(input.owner)) {
      throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
    }
    const { saved, transportPlan } = this.buildAndSaveDraft(input, { allowNonOwnerWhenDowngraded: true })
    if (transportPlan.requiresHumanApproval || transportPlan.effectiveSendMode !== 'auto-silent') {
      return { executed: false, intent: saved, transportPlan }
    }
    if (saved.state === 'confirmed' || saved.state === 'unknown' || saved.state === 'denied') {
      return { executed: false, intent: saved, transportPlan }
    }

    const at = this.nowMs()
    const breakerDecision = this.breaker.canAutoSend(saved.owner, saved.target)
    if (!breakerDecision.allowed) {
      return {
        executed: false,
        intent: saved,
        transportPlan: {
          ...transportPlan,
          effectiveSendMode: 'default',
          requiresHumanApproval: true,
          channel: 'larkx_manual',
          command: 'larkx',
          appendAiCloneSuffix: false,
          suffix: '',
          jitterMs: 0,
          downgradedFrom: 'auto-silent',
          downgradedReason: breakerDecision.reason,
        },
      }
    }

    const antiPingPong = this.evaluateAutoSendAntiPingPong({
      owner: saved.owner,
      target: saved.target,
      sourceRef: saved.sourceRef,
      op: saved.op,
      at,
      ...(input.inboundMessageId !== undefined ? { inboundMessageId: input.inboundMessageId } : {}),
      ...(input.inboundReplyTo !== undefined ? { inboundReplyTo: input.inboundReplyTo } : {}),
      ...(input.inboundAuthorKind !== undefined ? { inboundAuthorKind: input.inboundAuthorKind } : {}),
      ...(input.inboundIsSelf !== undefined ? { inboundIsSelf: input.inboundIsSelf } : {}),
      ...(input.inboundText !== undefined ? { inboundText: input.inboundText } : {}),
      ...(input.recentTurns !== undefined ? { recentTurns: input.recentTurns } : {}),
      ...(input.consecutiveBotTurns !== undefined ? { consecutiveBotTurns: input.consecutiveBotTurns } : {}),
      ...(input.maxConsecutiveBotTurns !== undefined ? { maxConsecutiveBotTurns: input.maxConsecutiveBotTurns } : {}),
    })
    if (!antiPingPong.allowAutoReply) {
      return {
        executed: false,
        intent: saved,
        transportPlan: {
          ...transportPlan,
          effectiveSendMode: 'default',
          requiresHumanApproval: true,
          channel: 'larkx_manual',
          command: 'larkx',
          appendAiCloneSuffix: false,
          suffix: '',
          jitterMs: 0,
          downgradedFrom: 'auto-silent',
          downgradedReason: `anti_pingpong_${antiPingPong.reason}`,
        },
      }
    }

    const rawJitter = Number.isFinite(transportPlan.jitterMs) ? Math.floor(transportPlan.jitterMs) : 0
    const effectiveJitterMs =
      transportPlan.channel === 'larkx_auto_risk'
        ? Math.max(LARKX_AUTO_MIN_JITTER_MS, rawJitter)
        : Math.max(0, rawJitter)
    if (effectiveJitterMs > 0) {
      await this.sleep(effectiveJitterMs)
      if (this.store.isStopped(saved.owner)) {
        throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
      }
      const postSleepBreaker = this.breaker.canAutoSend(saved.owner, saved.target)
      if (!postSleepBreaker.allowed) {
        return {
          executed: false,
          intent: saved,
          transportPlan: {
            ...transportPlan,
            effectiveSendMode: 'default',
            requiresHumanApproval: true,
            channel: 'larkx_manual',
            command: 'larkx',
            appendAiCloneSuffix: false,
            suffix: '',
            jitterMs: 0,
            downgradedFrom: 'auto-silent',
            downgradedReason: postSleepBreaker.reason,
          },
        }
      }
    }

    const sendAt = this.nowMs()
    const expected: ApprovalBinding = {
      draftRevision: saved.draftRevision,
      knowledgeRevisions: saved.knowledgeRevisions,
      audience: saved.audience,
      grantVersion: saved.grantVersion,
    }
    this.store.markApproved(saved.owner, saved.idempotencyKey, expected, sendAt, false)
    this.breaker.recordAutoSend(saved.owner, sendAt, saved.target)
    const submitted = this.store.markSubmitted(saved.owner, saved.idempotencyKey, this.nowMs())
    const suffixedOp = transportPlan.appendAiCloneSuffix ? applyAiCloneSuffixToOp(submitted.op) : submitted.op
    const outcome = await this.dispatchSubmitted(submitted, {
      connector: this.autoSendConnector,
      opOverride: suffixedOp,
      sendChannel: transportPlan.channel,
    })
    if (outcome.state !== 'confirmed') {
      this.breaker.recordFailure(saved.owner, this.nowMs(), saved.target)
    }
    return { executed: true, intent: outcome, transportPlan }
  }

  getIntent(owner: string, key: string): OutboundIntentRecord | null {
    return this.store.getIntent(owner, key)
  }

  listIntents(owner: string, filter?: IntentFilter): OutboundIntentRecord[] {
    return this.store.listIntents(owner, filter)
  }

  approveAndSubmit(owner: string, key: string, approval: ApprovalInput): Promise<OutboundIntentRecord> {
    const flightKey = `${owner}\0${key}`
    const active = this.inFlight.get(flightKey)
    if (active) return active
    const task = this.runApproveAndSubmit(owner, key, approval).finally(() => {
      this.inFlight.delete(flightKey)
    })
    this.inFlight.set(flightKey, task)
    return task
  }

  private async runApproveAndSubmit(
    owner: string,
    key: string,
    approval: ApprovalInput,
  ): Promise<OutboundIntentRecord> {
    if (this.store.isStopped(owner)) {
      throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
    }
    const existing = this.store.getIntent(owner, key)
    if (!existing) {
      throw new OutboundError(404, 'not_found', 'Outbound intent not found')
    }
    if (
      existing.state === 'confirmed' ||
      existing.state === 'unknown' ||
      existing.state === 'denied' ||
      existing.state === 'unsupported'
    ) {
      return existing
    }
    if (existing.state === 'submitted') {
      const reconciled = await this.safeReconcile(existing.idempotencyKey)
      return this.recordOutcome(owner, existing.idempotencyKey, reconciled)
    }

    const expected = normalizeBinding({
      draftRevision: approval.draftRevision,
      knowledgeRevisions: approval.knowledgeRevisions,
      audience: approval.audience,
      grantVersion: approval.grantVersion,
    })

    const now = this.nowMs()
    let stale = !bindingsMatch(bindingOf(existing), expected) || this.isLinkedDraftStale(existing, expected.draftRevision, now)
    if (!stale && existing.contextScopeKey !== undefined && existing.contextRev !== undefined) {
      const liveRev = this.contextRevProvider ? this.contextRevProvider(owner, existing.contextScopeKey) : existing.contextRev
      if (liveRev !== existing.contextRev) {
        stale = true
      } else if (approval.expectedContextRev !== undefined && approval.expectedContextRev !== liveRev) {
        stale = true
      }
    } else if (!stale && approval.expectedContextRev !== undefined && existing.contextRev !== undefined && approval.expectedContextRev !== existing.contextRev) {
      stale = true
    }
    if (!stale && this.snapshotProvider) {
      const live = await this.snapshotProvider(existing)
      if (live === null || !bindingsMatch(live, expected)) {
        stale = true
      }
    }
    if (stale) {
      if (existing.state === 'approved') {
        this.store.revertToDraft(owner, key, 'stale_approval', this.nowMs())
      }
      throw new OutboundError(409, 'stale_approval', 'Approval binding is stale; review before sending')
    }
    if (this.store.isStopped(owner)) {
      throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
    }
    if (existing.redLines.length > 0 && approval.acknowledgedRedLines !== true) {
      throw new OutboundError(409, 'conflict', 'Confirm triggered red lines before sending')
    }

    const approvedAt = this.nowMs()
    this.store.markApproved(owner, key, expected, approvedAt, approval.acknowledgedRedLines)
    this.breaker.recordHumanIntervention(owner, approvedAt, existing.target)

    // WAL pre-write: commit `submitted` before invoking the external connector.
    const submitted = this.store.markSubmitted(owner, key, this.nowMs())
    return this.dispatchSubmitted(submitted, { sendChannel: 'larkx_manual' })
  }

  /**
   * Resolves an `unknown` intent manually.
   * For `resend`, atomically transitions the prior `unknown` intent to `denied` (`resolution: 'resend'`,
   * linked via `resubmittedAs`) so it cannot be resolved twice, and creates a new `draft` intent
   * with `resendIndex + 1` and a brand-new `idempotencyKey` requiring fresh owner approval.
   */
  resolveUnknown(
    owner: string,
    key: string,
    action: UnknownResolutionAction,
    note?: string,
  ): ResolveUnknownResult {
    const at = this.nowMs()
    if (action === 'mark_sent' || action === 'abandon') {
      const intent = this.store.resolveUnknown(owner, key, action, at, note)
      this.breaker.recordHumanIntervention(owner, at, intent.target)
      return { action, intent }
    }
    const existing = this.store.getIntent(owner, key)
    if (!existing) {
      throw new OutboundError(404, 'not_found', 'Outbound intent not found')
    }
    if (existing.state !== 'unknown') {
      throw new OutboundError(409, 'invalid_state', `Cannot resolve intent in state ${existing.state}`)
    }
    const nextResendIndex = existing.resendIndex + 1
    const newKey = computeIntentIdempotencyKey({
      owner: existing.owner,
      sourceRef: existing.sourceRef,
      target: existing.target,
      op: existing.op,
      draftRevision: existing.draftRevision,
      resendIndex: nextResendIndex,
    })
    const { previous, next } = this.store.resubmitUnknown(
      owner,
      key,
      {
        owner: existing.owner,
        idempotencyKey: newKey,
        project: existing.project,
        sourceRef: existing.sourceRef,
        ...(existing.draftId !== undefined ? { draftId: existing.draftId } : {}),
        draftRevision: existing.draftRevision,
        resendIndex: nextResendIndex,
        target: existing.target,
        targetKind: existing.targetKind,
        op: existing.op,
        knowledgeRevisions: existing.knowledgeRevisions,
        audience: existing.audience,
        grantVersion: existing.grantVersion,
        provenance: existing.provenance,
        redLines: existing.redLines,
        audienceWarnings: existing.audienceWarnings,
      },
      at,
      note,
    )
    this.breaker.recordHumanIntervention(owner, at, existing.target)
    return { action: 'resend', intent: next, previous }
  }

  async recoverOnStartup(
    owner: string,
    deps?: { currentSnapshot?: SnapshotProvider },
  ): Promise<RecoveryReport> {
    const report: RecoveryReport = { reconciled: [], submitted: [], reverted: [], paused: [] }

    for (const intent of this.store.listIntents(owner, { state: 'submitted' })) {
      const conn =
        intent.sendChannel === 'lark_cli_auto' || intent.sendChannel === 'larkx_auto_risk'
          ? this.autoSendConnector
          : this.connector
      const result = await this.safeReconcile(intent.idempotencyKey, conn)
      report.reconciled.push(this.recordOutcome(owner, intent.idempotencyKey, result))
    }

    const resolver = deps?.currentSnapshot ?? this.snapshotProvider
    for (const intent of this.store.listIntents(owner, { state: 'approved' })) {
      if (this.store.isStopped(owner)) {
        report.paused.push(intent)
        continue
      }
      const now = this.nowMs()
      if (intent.approvedAt === null || now < intent.approvedAt || now - intent.approvedAt > this.approvalTtlMs) {
        report.reverted.push(this.store.revertToDraft(owner, intent.idempotencyKey, 'approval_expired', now))
        continue
      }
      if (intent.redLines.length > 0 && intent.acknowledgedRedLines !== true) {
        report.reverted.push(this.store.revertToDraft(owner, intent.idempotencyKey, 'red_lines_unacknowledged', now))
        continue
      }
      let dependencyChanged = this.isLinkedDraftStale(intent, intent.draftRevision, now)
      if (!dependencyChanged && intent.contextScopeKey !== undefined && intent.contextRev !== undefined && this.contextRevProvider) {
        if (this.contextRevProvider(owner, intent.contextScopeKey) !== intent.contextRev) {
          dependencyChanged = true
        }
      }
      if (!dependencyChanged && resolver) {
        const current = await resolver(intent)
        if (current === null || !bindingsMatch(current, bindingOf(intent))) {
          dependencyChanged = true
        }
      }
      if (dependencyChanged) {
        report.reverted.push(this.store.revertToDraft(owner, intent.idempotencyKey, 'dependency_changed', this.nowMs()))
        continue
      }
      if (this.store.isStopped(owner)) {
        report.paused.push(intent)
        continue
      }
      const submitted = this.store.markSubmitted(owner, intent.idempotencyKey, this.nowMs())
      report.submitted.push(await this.dispatchSubmitted(submitted))
    }

    return report
  }

  setStop(owner: string, stopped: boolean, reason?: string): StopState {
    return this.store.setStopped(owner, stopped, this.nowMs(), reason)
  }

  getStop(owner: string): StopState {
    return this.store.getStopState(owner)
  }

  confirmedToday(owner: string, dayStartMs: number, dayEndMs: number): number {
    return this.store.confirmedCountInWindow(owner, dayStartMs, dayEndMs)
  }

  getBreakerState(owner: string, stream = DEFAULT_BREAKER_STREAM): BreakerState {
    return this.breaker.getState(owner, stream)
  }

  getBreakerDetails(owner: string, stream = DEFAULT_BREAKER_STREAM): StreamBreakerDetails {
    return this.breaker.getStreamDetails(owner, stream)
  }

  getAllowLarkxAutoSend(owner: string): boolean {
    return this.store.getAllowLarkxAutoSend(owner)
  }

  setAllowLarkxAutoSend(
    owner: string,
    allow: boolean,
  ): { owner: string, allowLarkxAutoSend: boolean, updatedAt: number, warning?: string } {
    const saved = this.store.setAllowLarkxAutoSend(owner, allow, this.nowMs())
    return {
      ...saved,
      ...(allow ? { warning: LARKX_AUTO_BAN_RISK_WARNING } : {}),
    }
  }

  getSendModePolicy(owner: string, contactRef: string, category: string): SendModePolicyRecord {
    if (!this.sendModes) {
      return {
        owner,
        contactRef,
        category,
        initiative: GLOBAL_DEFAULT_INITIATIVE,
        sendMode: GLOBAL_DEFAULT_SEND_MODE,
        unmodified14dCount: 0,
        autoSilentEligible: false,
        updatedAt: 0,
      }
    }
    return this.sendModes.getPolicy(owner, contactRef, category, this.nowMs())
  }

  listSendModePolicies(owner: string): SendModePolicyRecord[] {
    if (!this.sendModes) return []
    return this.sendModes.listPolicies(owner, this.nowMs())
  }

  setSendModePolicy(
    owner: string,
    input: Omit<SetSendModePolicyInput, 'owner' | 'at'> & { initiative?: Initiative },
  ): SendModePolicyRecord {
    assertSendModeAllowed(input.sendMode)
    if (!this.sendModes) {
      throw new OutboundError(409, 'invalid_state', 'SendMode store requires migration 027-outbound-v2')
    }
    return this.sendModes.setPolicy({
      owner,
      contactRef: input.contactRef,
      category: input.category,
      ...(input.initiative !== undefined ? { initiative: input.initiative } : {}),
      sendMode: input.sendMode,
      at: this.nowMs(),
    })
  }

  recordPromotionEvent(
    owner: string,
    input: Omit<RecordPromotionEventInput, 'owner' | 'at'>,
  ): { event: PromotionEventRecord, unmodified14dCount: number, autoSilentEligible: boolean } {
    if (!this.sendModes) {
      throw new OutboundError(409, 'invalid_state', 'SendMode store requires migration 027-outbound-v2')
    }
    return this.sendModes.recordPromotionEvent({
      ...input,
      owner,
      at: this.nowMs(),
    })
  }
}

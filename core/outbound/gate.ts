import { actionIntentSchema, opSchema, participantRefSchema, streamSchema } from '../domain.ts'
import type { ActionIntent, ExtensibleSendChannel, Op, Ref, SendMode } from '../domain.ts'
import type { HookBus } from '../hooks/bus.ts'
import { writeResultSchema } from '../ports.ts'
import type { Clock, UserSessionConnector, WriteResult } from '../ports.ts'
import type { DraftRepository } from '../intents/drafts.ts'
import { levelToInitiative, UnifiedPolicyGate, type ScopeKey } from '../policy/gate.ts'
import type { OpenLoopsEngine } from '../proactivity/open-loops.ts'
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
  AUTO_60S_WINDOW_MS,
  DEFAULT_RISK_AUTO_BAN_WARNING,
  DEFAULT_RISK_AUTO_MIN_JITTER_MS,
  GLOBAL_DEFAULT_INITIATIVE,
  GLOBAL_DEFAULT_SEND_MODE,
  resolveSendPolicy,
  SendModeStore,
} from './send-mode.ts'
import type { OutboundChannelRouter } from './router.ts'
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

export interface KnowledgeRevisionSnapshot {
  claimRevisions?: Readonly<Record<string, string>> | readonly string[]
  kbPageShas?: Readonly<Record<string, string>> | readonly string[]
  dreamReverted?: boolean
}

export type KnowledgeRevisionProvider = (
  intent: OutboundIntentRecord,
) => KnowledgeRevisionSnapshot | null | Promise<KnowledgeRevisionSnapshot | null>

export interface OutboundGateDeps {
  store: OutboundStore
  connector: OutboundConnector
  clock: Clock
  breaker: AutoSendBreaker
  drafts?: DraftRepository
  snapshotProvider?: SnapshotProvider
  contextRevProvider?: ContextRevProvider
  knowledgeRevisionProvider?: KnowledgeRevisionProvider
  approvalTtlMs?: number
  sendModes?: SendModeStore
  echoRegistry?: OutboundEchoRegistry
  policyGate?: UnifiedPolicyGate
  channelRouter?: OutboundChannelRouter
  hookBus?: HookBus
  openLoops?: OpenLoopsEngine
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
  runId?: string
  kbPageShas?: Readonly<Record<string, string>> | readonly string[]
  claimRevisions?: Readonly<Record<string, string>> | readonly string[]
  actionIntent?: ActionIntent
  sendChannel?: ExtensibleSendChannel
  scopeChain?: readonly ScopeKey[]
}

export interface ExecuteAutoSendResult {
  executed: boolean
  intent: OutboundIntentRecord
  transportPlan: SendTransportPlan
}

export interface ExecuteAuto60sResult {
  executed: boolean
  reason?: string
  remainingMs?: number
  intent: OutboundIntentRecord
}

export interface ApprovalInput {
  draftRevision: number
  knowledgeRevisions: readonly string[]
  audience: readonly Ref[]
  grantVersion: string
  expectedContextRev?: number
  acknowledgedRedLines?: boolean
  edited?: boolean
  disclosureCorrected?: boolean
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

function toRevisionMap(
  value: Readonly<Record<string, string>> | readonly string[] | undefined,
): Readonly<Record<string, string>> {
  if (!value || Array.isArray(value)) return {}
  return value as Readonly<Record<string, string>>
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
  private readonly knowledgeRevisionProvider?: KnowledgeRevisionProvider
  private readonly sendModes?: SendModeStore
  private readonly echoRegistry?: OutboundEchoRegistry
  private readonly policyGate?: UnifiedPolicyGate
  private readonly channelRouter?: OutboundChannelRouter
  private readonly hookBus?: HookBus
  private readonly openLoops?: OpenLoopsEngine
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
    this.knowledgeRevisionProvider = deps.knowledgeRevisionProvider
    this.sendModes = deps.sendModes ?? (deps.store.hasV2Schema() ? new SendModeStore(deps.store.rawDb) : undefined)
    this.echoRegistry = deps.echoRegistry ?? (deps.store.hasV2Schema() ? new OutboundEchoRegistry(deps.store.rawDb) : undefined)
    this.policyGate = deps.policyGate ?? (deps.store.hasV3Schema() ? new UnifiedPolicyGate(deps.store.rawDb, { nowMs: () => this.nowMs() }) : undefined)
    this.channelRouter = deps.channelRouter
    this.hookBus = deps.hookBus
    this.openLoops = deps.openLoops
    this.approvalTtlMs = ttl
    this.sleep = deps.sleep ?? ((ms: number) => (ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve()))
    if (this.channelRouter && this.store.hasV3Schema()) {
      for (const ch of this.channelRouter.listChannels()) {
        const cfg = this.channelRouter.getChannelConfig(ch)
        if (!this.store.getChannel(ch)) {
          this.store.registerChannel({
            channelId: ch,
            packId: 'pack',
            kind: cfg?.kind ?? 'im',
            displayName: ch,
            requiresRedlineCheck: cfg?.requiresHumanApproval ?? true,
          })
        }
      }
    }
  }

  getChannelRouter(): OutboundChannelRouter | undefined {
    return this.channelRouter
  }

  private defaultManualChannel(): ExtensibleSendChannel {
    return this.channelRouter?.getDefaults().manualChannel ?? 'manual'
  }

  private defaultAutoChannel(): ExtensibleSendChannel {
    return this.channelRouter?.getDefaults().autoChannel ?? 'auto'
  }

  private downgradePlanToManual(
    downgradedReason: string,
    downgradedFrom?: SendMode,
    basePlan?: Partial<SendTransportPlan>,
  ): SendTransportPlan {
    return {
      ...(basePlan ?? {}),
      effectiveSendMode: 'default',
      requiresHumanApproval: true,
      channel: this.defaultManualChannel(),
      command: 'pack',
      appendAiCloneSuffix: false,
      suffix: '',
      jitterMs: 0,
      ...(downgradedFrom !== undefined ? { downgradedFrom } : {}),
      downgradedReason,
    }
  }

  getPolicyGate(): UnifiedPolicyGate | undefined {
    return this.policyGate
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
    echoMeta?: { sendChannel: ExtensibleSendChannel, textOverride?: string },
  ): OutboundIntentRecord {
    const at = this.nowMs()
    const saved = this.store.markOutcome(owner, key, result, at)
    const resolvedChannel = echoMeta?.sendChannel ?? saved.sendChannel ?? this.defaultManualChannel()
    if (saved.state === 'confirmed' && saved.receipt !== undefined && this.echoRegistry) {
      const bodyText = echoMeta?.textOverride ?? saved.effectiveText ?? extractOpText(saved.op)
      const isEchoTracked = this.channelRouter
        ? this.channelRouter.isEchoTrackedChannel(resolvedChannel)
        : true
      if (isEchoTracked && bodyText.trim().length > 0) {
        this.echoRegistry.record({
          owner: saved.owner,
          messageId: saved.receipt,
          stream: saved.target,
          text: bodyText,
          sourceIntentId: saved.idempotencyKey,
          sendChannel: resolvedChannel,
          createdAt: at,
        })
      }
    }
    if (saved.state === 'confirmed' && this.openLoops) {
      this.openLoops.handleOutboundSelfReply({
        owner: saved.owner,
        stream: saved.target,
        msgTs: saved.resolvedAt ?? at,
        ...(saved.receipt !== undefined ? { messageId: saved.receipt } : {}),
        text: saved.effectiveText ?? extractOpText(saved.op),
        nowMs: at,
      })
    }
    if (this.hookBus) {
      void this.hookBus
        .emit('afterOutboundSend', {
          owner: saved.owner,
          idempotencyKey: saved.idempotencyKey,
          channel: resolvedChannel,
          target: saved.target,
          state: saved.state,
          ...(saved.receipt !== undefined ? { receipt: saved.receipt } : {}),
        })
        .catch(() => {})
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
      sendChannel?: ExtensibleSendChannel
    },
  ): Promise<OutboundIntentRecord> {
    const conn = options?.connector ?? this.connector
    const op = options?.opOverride ?? intent.op
    const sendChannel = options?.sendChannel ?? intent.sendChannel ?? this.defaultManualChannel()
    let result: WriteResult
    try {
      if (this.channelRouter?.hasWriter(sendChannel)) {
        result = await this.channelRouter.dispatch(intent, {
          opOverride: op,
          channelOverride: sendChannel,
          fallbackConnector: conn,
        })
      } else {
        const raw = await conn.write(intent.target, op, intent.idempotencyKey, intent.grantVersion)
        result = writeResultSchema.parse(raw)
      }
    } catch {
      if (this.channelRouter?.hasWriter(sendChannel)) {
        result = await this.channelRouter.reconcile(
          { ...intent, sendChannel },
          { fallbackConnector: conn },
        ).catch(() => ({ state: 'unknown' as const }))
      } else {
        result = await this.safeReconcile(intent.idempotencyKey, conn)
      }
    }
    return this.recordOutcome(intent.owner, intent.idempotencyKey, result, {
      sendChannel,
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

  private buildScopeChain(params: {
    target: Ref
    contactRef?: string
    category?: string
    sendChannel?: ExtensibleSendChannel
    scopeChain?: readonly ScopeKey[]
  }): ScopeKey[] {
    if (params.scopeChain && params.scopeChain.length > 0) {
      return [...params.scopeChain]
    }
    const chain: ScopeKey[] = []
    if (params.contactRef) chain.push(`contact:${params.contactRef}`)
    if (params.category) chain.push(`category:${params.category}`)
    if (params.sendChannel) chain.push(`channel:${params.sendChannel}`)
    chain.push(params.contactRef ?? params.target)
    return chain
  }

  private async isKnowledgeStale(intent: OutboundIntentRecord): Promise<boolean> {
    if (!this.knowledgeRevisionProvider) return false
    const hasClaims = Array.isArray(intent.claimRevisions)
      ? intent.claimRevisions.length > 0
      : Boolean(intent.claimRevisions && Object.keys(intent.claimRevisions).length > 0)
    const hasPages = Array.isArray(intent.kbPageShas)
      ? intent.kbPageShas.length > 0
      : Boolean(intent.kbPageShas && Object.keys(intent.kbPageShas).length > 0)
    const hasBindings = hasClaims || hasPages
    const live = await this.knowledgeRevisionProvider(intent)
    if (!live) return hasBindings
    if (live.dreamReverted) return true
    if (intent.claimRevisions) {
      if (Array.isArray(intent.claimRevisions)) {
        const liveArr = Array.isArray(live.claimRevisions)
          ? new Set(live.claimRevisions)
          : new Set(Object.entries(live.claimRevisions ?? {}).map(([k, v]) => `${k}@${v}`))
        for (const rev of intent.claimRevisions) {
          if (!liveArr.has(rev)) return true
        }
      } else {
        const liveMap = toRevisionMap(live.claimRevisions)
        for (const [claimId, expectedRev] of Object.entries(intent.claimRevisions)) {
          if (liveMap[claimId] !== expectedRev) return true
        }
      }
    }
    if (intent.kbPageShas) {
      if (Array.isArray(intent.kbPageShas)) {
        const liveArr = Array.isArray(live.kbPageShas)
          ? new Set(live.kbPageShas)
          : new Set(Object.entries(toRevisionMap(live.kbPageShas)).map(([k, v]) => `${k}:${v}`))
        for (const sha of intent.kbPageShas) {
          if (!liveArr.has(sha)) return true
        }
      } else {
        const liveMap = toRevisionMap(live.kbPageShas)
        for (const [slug, expectedSha] of Object.entries(intent.kbPageShas)) {
          if (liveMap[slug] !== expectedSha) return true
        }
      }
    }
    return false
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
    sendChannel?: ExtensibleSendChannel
    scopeChain?: readonly ScopeKey[]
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
    const contactRef = params.contactRef ?? params.target
    const category = params.category ?? 'general'
    const scopeChain = this.buildScopeChain({
      target: params.target,
      contactRef,
      category,
      sendChannel: params.sendChannel,
      scopeChain: params.scopeChain,
    })
    const dials = this.policyGate?.resolveDials(params.owner, scopeChain)
    const allowAuto60s = dials?.allowAuto60s.value ?? false

    if (params.requestedSendMode !== undefined) {
      assertSendModeAllowed(params.requestedSendMode, { allowAuto60s })
    }
    const basePolicy = this.sendModes
      ? this.sendModes.getPolicy(params.owner, contactRef, category, params.at, { allowAuto60s })
      : {
        initiative: GLOBAL_DEFAULT_INITIATIVE,
        sendMode: GLOBAL_DEFAULT_SEND_MODE,
        autoSilentEligible: false,
        updatedAt: 0,
      }
    const baseUpdatedAt = 'updatedAt' in basePolicy ? basePolicy.updatedAt : 0
    const dialOverridesInitiative =
      dials !== undefined
      && dials.initiative.source !== 'factory'
      && (baseUpdatedAt === 0 || (dials.initiative.updatedAt ?? 0) >= baseUpdatedAt || dials.initiative.source !== 'owner')
    const dialOverridesSendMode =
      dials !== undefined
      && dials.sendMode.source !== 'factory'
      && (baseUpdatedAt === 0 || (dials.sendMode.updatedAt ?? 0) >= baseUpdatedAt || dials.sendMode.source !== 'owner')
    const dialAutoSilentEligible =
      dialOverridesSendMode
      && dials!.sendMode.value === 'auto-silent'
      && Boolean(this.policyGate?.hasAcceptedPromotion(params.owner, dials!.sendMode.source))
    const policy = {
      initiative: dialOverridesInitiative ? levelToInitiative(dials!.initiative.value) : basePolicy.initiative,
      sendMode: dialOverridesSendMode ? dials!.sendMode.value : basePolicy.sendMode,
      autoSilentEligible: basePolicy.autoSilentEligible || dialAutoSilentEligible,
    }

    const breakerDecision = this.breaker.canAutoSend(params.owner, params.target)
    const allowRiskAutoSend = this.store.getAllowRiskAutoSend(params.owner)
    const text = extractOpText(params.op)
    const plan = resolveSendPolicy({
      policy,
      allowAuto60s,
      ...(this.channelRouter !== undefined ? { channelRouter: this.channelRouter } : {}),
      ...(params.sendChannel !== undefined ? { channel: params.sendChannel } : {}),
      ...(params.requestedSendMode !== undefined ? { requestedSendMode: params.requestedSendMode } : {}),
      ...(params.isChildSession !== undefined ? { isChildSession: params.isChildSession } : {}),
      redLines: params.redLines,
      ...(params.memoryTrustTags !== undefined ? { memoryTrustTags: params.memoryTrustTags } : {}),
      breakerAllowed: breakerDecision.allowed,
      allowRiskAutoSend,
      ...(params.requestedJitterMs !== undefined ? { requestedJitterMs: params.requestedJitterMs } : {}),
      idempotencyKey: params.idempotencyKey,
      chatId: params.target,
      ...(params.op.kind === 'reply' && params.op.target !== undefined ? { replyMessageId: params.op.target } : {}),
      text,
    })
    if ((plan.effectiveSendMode === 'auto-silent' || plan.effectiveSendMode === 'auto-60s') && !params.sendChannel) {
      const antiPingPong = this.evaluateAutoSendAntiPingPong(params)
      if (!antiPingPong.allowAutoReply) {
        return this.downgradePlanToManual(
          `anti_pingpong_${antiPingPong.reason}`,
          plan.effectiveSendMode,
        )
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
    const requestedChannel = input.sendChannel ?? input.actionIntent?.channel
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
      ...(requestedChannel !== undefined ? { sendChannel: requestedChannel } : {}),
      ...(input.scopeChain !== undefined ? { scopeChain: input.scopeChain } : {}),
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
    const requestedChannel = input.sendChannel ?? input.actionIntent?.channel
    const scopeChain = this.buildScopeChain({
      target: input.target,
      contactRef: input.contactRef ?? input.target,
      category: input.category ?? 'general',
      sendChannel: requestedChannel,
      scopeChain: input.scopeChain,
    })
    const allowAuto60s = this.policyGate?.resolveDials(input.owner, scopeChain).allowAuto60s.value ?? false
    if (input.requestedSendMode !== undefined) {
      assertSendModeAllowed(input.requestedSendMode, { allowAuto60s })
    }
    const parsedTarget = streamSchema.safeParse(input.target)
    if (!parsedTarget.success) {
      throw new OutboundError(400, 'invalid_state', 'Invalid target conversation ref')
    }
    const parsedOp = opSchema.safeParse(input.op)
    if (!parsedOp.success) {
      throw new OutboundError(400, 'invalid_state', 'Unsupported outbound operation')
    }
    const parsedActionIntent = input.actionIntent !== undefined ? actionIntentSchema.parse(input.actionIntent) : undefined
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
    if (parsedActionIntent) {
      for (const code of parsedActionIntent.redLines) {
        if (!redLines.some(r => r.code === code)) {
          redLines.push({ code, reason: `ActionIntent declared red line ${code}`, refs: [parsedActionIntent.target] })
        }
      }
    }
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
      ...(requestedChannel !== undefined ? { sendChannel: requestedChannel } : {}),
      ...(input.scopeChain !== undefined ? { scopeChain: input.scopeChain } : {}),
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
      && transportPlan.effectiveSendMode !== 'auto-60s'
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
    const v3 = this.store.hasV3Schema()
    const resolvedChannel = requestedChannel ?? transportPlan.channel
    const includeModeAndChannel =
      input.contactRef !== undefined
      || input.category !== undefined
      || input.requestedSendMode !== undefined
      || requestedChannel !== undefined
      || transportPlan.effectiveSendMode === 'auto-60s'
      || transportPlan.effectiveSendMode === 'auto-silent'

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
        ...(includeModeAndChannel
          ? { sendMode: transportPlan.effectiveSendMode, sendChannel: resolvedChannel }
          : {}),
        ...(input.isChildSession !== undefined ? { isChildSession: input.isChildSession } : {}),
        ...(input.memoryTrustTags !== undefined ? { memoryTrustTags: input.memoryTrustTags } : {}),
        ...(effectiveText !== undefined ? { effectiveText } : {}),
        ...(transportPlan.jitterMs > 0 ? { jitterMs: transportPlan.jitterMs } : {}),
        ...(transportPlan.banRiskWarning !== undefined ? { banRiskWarning: transportPlan.banRiskWarning } : {}),
        ...(v3 && rawText.length > 0 ? { originalBody: rawText } : {}),
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        ...(input.kbPageShas !== undefined ? { kbPageShas: input.kbPageShas } : {}),
        ...(input.claimRevisions !== undefined ? { claimRevisions: input.claimRevisions } : {}),
        ...(parsedActionIntent !== undefined ? { actionIntent: parsedActionIntent } : {}),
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

  async createDraftAsync(input: CreateDraftInput): Promise<OutboundIntentRecord> {
    let resolvedInput = input
    if (this.hookBus) {
      const text = extractOpText(input.op)
      const decision = await this.hookBus.emitBeforeDraftCreate({
        owner: input.owner,
        target: input.target,
        targetKind: input.targetKind,
        text,
        sourceRef: input.sourceRef,
        ...(input.actionKind !== undefined ? { actionKind: input.actionKind } : {}),
      })
      if (decision.blocked) {
        throw new OutboundError(403, 'conflict', decision.reason ?? 'Blocked by beforeDraftCreate hook')
      }
      if (
        decision.text !== text
        && (input.op.kind === 'send' || input.op.kind === 'reply' || input.op.kind === 'edit')
      ) {
        resolvedInput = { ...input, op: { ...input.op, text: decision.text } }
      }
    }
    return this.buildAndSaveDraft(resolvedInput).saved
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
        transportPlan: this.downgradePlanToManual(breakerDecision.reason, 'auto-silent', transportPlan),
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
        transportPlan: this.downgradePlanToManual(`anti_pingpong_${antiPingPong.reason}`, 'auto-silent', transportPlan),
      }
    }

    const rawJitter = Number.isFinite(transportPlan.jitterMs) ? Math.floor(transportPlan.jitterMs) : 0
    const isRiskChannel =
      this.channelRouter?.getChannelConfig(transportPlan.channel)?.isRiskChannel
      ?? transportPlan.banRiskWarning !== undefined
    const effectiveJitterMs = isRiskChannel
      ? Math.max(DEFAULT_RISK_AUTO_MIN_JITTER_MS, rawJitter)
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
          transportPlan: this.downgradePlanToManual(postSleepBreaker.reason, 'auto-silent', transportPlan),
        }
      }
    }

    let opToSend = saved.op
    if (this.hookBus) {
      const hookRes = await this.hookBus.emitBeforeOutboundSubmit({
        owner: saved.owner,
        target: saved.target,
        targetKind: saved.targetKind,
        text: extractOpText(opToSend),
        sourceRef: saved.sourceRef,
        actionKind: saved.actionKind,
        intent: saved,
      })
      if (hookRes.blocked) {
        return {
          executed: false,
          intent: saved,
          transportPlan: this.downgradePlanToManual(hookRes.reason ?? 'blocked_by_hook', 'auto-silent', transportPlan),
        }
      }
      if (
        hookRes.text !== extractOpText(opToSend)
        && (opToSend.kind === 'send' || opToSend.kind === 'reply' || opToSend.kind === 'edit')
      ) {
        opToSend = { ...opToSend, text: hookRes.text }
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
    const suffixedOp = transportPlan.appendAiCloneSuffix ? applyAiCloneSuffixToOp(opToSend) : opToSend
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
    if (!stale && await this.isKnowledgeStale(existing)) {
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

    const currentText = extractOpText(existing.op)
    let opOverride: Op | undefined
    let disclosureRedacted = false
    if (this.policyGate && currentText.length > 0) {
      const scopeChain = this.buildScopeChain({
        target: existing.target,
        contactRef: existing.contactRef,
        category: existing.category,
        sendChannel: existing.sendChannel,
      })
      const disclosure = this.policyGate.checkDisclosureRules(owner, currentText, scopeChain)
      if (disclosure.blocked) {
        const labels = disclosure.hits.filter(h => h.action === 'hard_block').map(h => h.label).join(', ')
        throw new OutboundError(403, 'conflict', `Blocked by disclosure_rules (${labels})`)
      }
      if (disclosure.redacted && (existing.op.kind === 'send' || existing.op.kind === 'reply' || existing.op.kind === 'edit')) {
        opOverride = { ...existing.op, text: disclosure.redactedText }
        disclosureRedacted = true
      }
    }

    if (this.hookBus) {
      const candidateOp = opOverride ?? existing.op
      const hookText = extractOpText(candidateOp)
      const hookDecision = await this.hookBus.emitBeforeOutboundSubmit({
        owner,
        target: existing.target,
        targetKind: existing.targetKind,
        text: hookText,
        sourceRef: existing.sourceRef,
        actionKind: existing.actionKind,
        intent: existing,
      })
      if (hookDecision.blocked) {
        throw new OutboundError(403, 'conflict', hookDecision.reason ?? 'Blocked by beforeOutboundSubmit hook')
      }
      if (
        hookDecision.text !== hookText
        && (candidateOp.kind === 'send' || candidateOp.kind === 'reply' || candidateOp.kind === 'edit')
      ) {
        opOverride = { ...candidateOp, text: hookDecision.text }
      }
    }

    const approvedAt = this.nowMs()
    this.store.markApproved(owner, key, expected, approvedAt, approval.acknowledgedRedLines)
    this.breaker.recordHumanIntervention(owner, approvedAt, existing.target)

    // WAL pre-write: commit `submitted` before invoking the external connector.
    const submitted = this.store.markSubmitted(owner, key, this.nowMs())
    const actualChannel = existing.sendChannel ?? this.defaultManualChannel()
    const outcome = await this.dispatchSubmitted(submitted, {
      sendChannel: actualChannel,
      ...(opOverride !== undefined ? { opOverride } : {}),
    })

    // Record learning signals & promotion progress
    const wasEdited =
      (existing.originalBody !== undefined && currentText !== existing.originalBody)
      || approval.edited === true
    const scopeKey = existing.contextScopeKey ?? existing.contactRef ?? existing.target
    if (this.sendModes) {
      this.sendModes.recordPromotionEvent({
        owner,
        contactRef: existing.contactRef ?? existing.target,
        category: existing.category ?? 'general',
        modified: wasEdited,
        at: approvedAt,
      })
    }
    if (this.policyGate) {
      if (wasEdited) {
        this.policyGate.recordLearningSignal({
          owner,
          kind: 'draft_edited',
          scopeKey,
          payload: {
            idempotencyKey: existing.idempotencyKey,
            originalBody: existing.originalBody ?? null,
            editedBody: currentText,
          },
          nowMs: approvedAt,
        })
      }
      if (
        disclosureRedacted
        || approval.disclosureCorrected === true
        || (wasEdited && existing.redLines.some(r => r.code === 'sensitive_disclosure'))
      ) {
        this.policyGate.recordLearningSignal({
          owner,
          kind: 'disclosure_corrected',
          scopeKey,
          payload: { idempotencyKey: existing.idempotencyKey, redacted: disclosureRedacted },
          nowMs: approvedAt,
        })
      }
      if (!wasEdited) {
        this.policyGate.recordLearningSignal({
          owner,
          kind: 'draft_approved_unmodified',
          scopeKey,
          payload: { idempotencyKey: existing.idempotencyKey },
          nowMs: approvedAt,
        })
        this.policyGate.checkAndEmitPromotionProposal(owner, scopeKey, approvedAt)
      }
    }

    return outcome
  }

  markVisible(owner: string, key: string): OutboundIntentRecord {
    return this.store.markVisible(owner, key, this.nowMs())
  }

  editDraft(owner: string, key: string, newOp: Op): OutboundIntentRecord {
    return this.store.editDraftBody(owner, key, newOp, this.nowMs())
  }

  rejectDraft(owner: string, key: string, reason = 'rejected_explicit'): OutboundIntentRecord {
    const at = this.nowMs()
    const denied = this.store.markRejectedExplicit(owner, key, at, reason)
    if (this.policyGate) {
      const scopeKey = denied.contextScopeKey ?? denied.contactRef ?? denied.target
      this.policyGate.recordExplicitRejection(owner, scopeKey, at, {
        idempotencyKey: denied.idempotencyKey,
        reason,
        redlineIncident: denied.redLines.length > 0,
      })
    }
    return denied
  }

  expireUnattended(owner: string, ttlMs?: number): OutboundIntentRecord[] {
    const now = this.nowMs()
    if (this.policyGate) {
      return this.policyGate.expireUnattendedIntents(owner, now, ttlMs)
    }
    const cutoff = now - (ttlMs ?? 30 * 60 * 1000)
    const candidates = this.store.listUnattendedExpiredCandidates(owner, cutoff)
    return candidates.map(c => this.store.markExpired(owner, c.idempotencyKey, now))
  }

  freezeRun(owner: string, runId: string, reason = 'run_stopped'): number {
    return this.store.freezeRunIntents(owner, runId, reason, this.nowMs())
  }

  async tryExecuteAuto60s(
    owner: string,
    key: string,
    opts: { windowMs?: number; maxWaitWithoutVisibleMs?: number } = {},
  ): Promise<ExecuteAuto60sResult> {
    if (this.store.isStopped(owner)) {
      throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
    }
    const intent = this.store.getIntent(owner, key)
    if (!intent) {
      throw new OutboundError(404, 'not_found', 'Outbound intent not found')
    }
    if (intent.state !== 'draft' || intent.sendMode !== 'auto-60s') {
      return { executed: false, reason: 'not_auto_60s_draft', intent }
    }

    const now = this.nowMs()
    const windowMs = opts.windowMs ?? AUTO_60S_WINDOW_MS
    const maxWaitWithoutVisibleMs = opts.maxWaitWithoutVisibleMs ?? AUTO_60S_WINDOW_MS
    const scopeChain = this.buildScopeChain({
      target: intent.target,
      contactRef: intent.contactRef,
      category: intent.category,
      sendChannel: intent.sendChannel,
    })
    const allowAuto60s = this.policyGate?.resolveDials(owner, scopeChain).allowAuto60s.value ?? false
    if (!allowAuto60s) {
      const downgraded = this.store.downgradeSendModeToDefault(owner, key, 'auto_60s_disabled', now)
      return { executed: false, reason: 'auto_60s_disabled', intent: downgraded }
    }
    if (intent.redLines.length > 0) {
      const downgraded = this.store.downgradeSendModeToDefault(owner, key, 'red_line_requires_owner_confirmation', now)
      return { executed: false, reason: 'red_line_requires_owner_confirmation', intent: downgraded }
    }
    if (this.isLinkedDraftStale(intent, intent.draftRevision, now) || await this.isKnowledgeStale(intent)) {
      const downgraded = this.store.downgradeSendModeToDefault(owner, key, 'stale_knowledge', now)
      return { executed: false, reason: 'stale_knowledge', intent: downgraded }
    }

    // visible_at starts ONLY when undo UI reports visibility; if missed (sleep/lock), fall back to 'default'
    if (intent.visibleAt == null) {
      if (now - intent.createdAt >= maxWaitWithoutVisibleMs) {
        const downgraded = this.store.downgradeSendModeToDefault(owner, key, 'visibility_window_missed_fallback_default', now)
        return { executed: false, reason: 'visibility_window_missed_fallback_default', intent: downgraded }
      }
      return { executed: false, reason: 'awaiting_visible_at', intent }
    }

    const elapsedVisible = now - intent.visibleAt
    if (elapsedVisible < windowMs) {
      return { executed: false, reason: 'undo_window_active', remainingMs: windowMs - elapsedVisible, intent }
    }

    const breakerDecision = this.breaker.canAutoSend(owner, intent.target)
    if (!breakerDecision.allowed) {
      const downgraded = this.store.downgradeSendModeToDefault(owner, key, breakerDecision.reason, now)
      return { executed: false, reason: breakerDecision.reason, intent: downgraded }
    }

    const rawText = extractOpText(intent.op)
    let baseOp = intent.op
    if (this.policyGate && rawText.length > 0) {
      const disclosure = this.policyGate.checkDisclosureRules(owner, rawText, scopeChain)
      if (disclosure.blocked) {
        const downgraded = this.store.downgradeSendModeToDefault(owner, key, 'disclosure_rule_blocked', now)
        return { executed: false, reason: 'disclosure_rule_blocked', intent: downgraded }
      }
      if (disclosure.redacted && (baseOp.kind === 'send' || baseOp.kind === 'reply' || baseOp.kind === 'edit')) {
        baseOp = { ...baseOp, text: disclosure.redactedText }
      }
    }

    if (this.hookBus) {
      const hookDecision = await this.hookBus.emitBeforeOutboundSubmit({
        owner,
        target: intent.target,
        targetKind: intent.targetKind,
        text: extractOpText(baseOp),
        sourceRef: intent.sourceRef,
        actionKind: intent.actionKind,
        intent,
      })
      if (hookDecision.blocked) {
        const downgraded = this.store.downgradeSendModeToDefault(owner, key, hookDecision.reason ?? 'blocked_by_hook', now)
        return { executed: false, reason: hookDecision.reason ?? 'blocked_by_hook', intent: downgraded }
      }
      if (
        hookDecision.text !== extractOpText(baseOp)
        && (baseOp.kind === 'send' || baseOp.kind === 'reply' || baseOp.kind === 'edit')
      ) {
        baseOp = { ...baseOp, text: hookDecision.text }
      }
    }

    const expected: ApprovalBinding = {
      draftRevision: intent.draftRevision,
      knowledgeRevisions: intent.knowledgeRevisions,
      audience: intent.audience,
      grantVersion: intent.grantVersion,
    }
    this.store.markApproved(owner, key, expected, now, false)
    this.breaker.recordAutoSend(owner, now, intent.target)
    const submitted = this.store.markSubmitted(owner, key, this.nowMs())
    const suffixedOp = applyAiCloneSuffixToOp(baseOp)
    const outcome = await this.dispatchSubmitted(submitted, {
      connector: this.autoSendConnector,
      opOverride: suffixedOp,
      sendChannel: intent.sendChannel ?? this.defaultAutoChannel(),
    })
    if (outcome.state !== 'confirmed') {
      this.breaker.recordFailure(owner, this.nowMs(), intent.target)
    }
    return { executed: true, intent: outcome }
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
      const isAutoChannel =
        intent.sendMode === 'auto-silent'
        || intent.sendMode === 'auto-60s'
        || (intent.sendChannel !== undefined && (
          intent.sendChannel === this.defaultAutoChannel()
          || intent.sendChannel === this.channelRouter?.getDefaults().riskAutoChannel
        ))
      const conn = isAutoChannel ? this.autoSendConnector : this.connector
      const result = intent.sendChannel && this.channelRouter?.hasWriter(intent.sendChannel)
        ? await this.channelRouter.reconcile(intent, { fallbackConnector: conn }).catch(() => ({ state: 'unknown' as const }))
        : await this.safeReconcile(intent.idempotencyKey, conn)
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

  getAllowRiskAutoSend(owner: string): boolean {
    return this.store.getAllowRiskAutoSend(owner)
  }

  setAllowRiskAutoSend(
    owner: string,
    allow: boolean,
  ): { owner: string, allowRiskAutoSend: boolean, allowLarkxAutoSend: boolean, updatedAt: number, warning?: string } {
    const saved = this.store.setAllowRiskAutoSend(owner, allow, this.nowMs())
    return {
      ...saved,
      ...(allow ? { warning: DEFAULT_RISK_AUTO_BAN_WARNING } : {}),
    }
  }

  getAllowLarkxAutoSend(owner: string): boolean {
    return this.getAllowRiskAutoSend(owner)
  }

  setAllowLarkxAutoSend(
    owner: string,
    allow: boolean,
  ): { owner: string, allowLarkxAutoSend: boolean, updatedAt: number, warning?: string } {
    const saved = this.store.setAllowLarkxAutoSend(owner, allow, this.nowMs())
    return {
      ...saved,
      ...(allow ? { warning: DEFAULT_RISK_AUTO_BAN_WARNING } : {}),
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

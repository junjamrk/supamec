import { isMemoryPausedInDb } from '../knowledge/claims-store/read.ts'
import { showAiLabel } from '../sessions/state.ts'
import { participantRefSchema, streamSchema } from '../domain.ts'
import type { ExtensibleSendChannel, OutboundOp, Ref } from '../domain.ts'
import { isAutoLevel, outboundAutonomyAction, outboundAutonomyAudience, resolveAutonomy, stricterLevel, type AutonomyLevel } from '../policy/autonomy.ts'
import type { ChannelWriter } from '../pack-ports.ts'
import type { HookBus } from '../hooks/bus.ts'
import type { DraftRepository } from '../intents/drafts.ts'
import { normalizeDialInitiative, type ScopeKey, type UnifiedPolicyGate } from '../policy/gate.ts'
import { writeResultSchema } from '../ports.ts'
import type { WriteResult } from '../ports.ts'
import {
  evaluateAntiPingPong,
  type AntiPingPongDecision,
  type AntiPingPongInput,
  type ConversationTurnSample,
} from '../proactivity/anti-pingpong.ts'
import type { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { capPlanByAutonomy } from './autonomy-cap.ts'
import type { OutboundRuntimeDefaults } from './settings.ts'
import { isSourceIntent } from './intent-policy.ts'
import type { SourceAutoContext, TargetKind } from './intent-types.ts'
import type { AutoSendBreaker } from './breaker.ts'
import type { OutboundEchoRegistry } from './echo.ts'
import type {
  ApprovalInput,
  CreateDraftInput,
  OutboundGateDeps,
  KnowledgeRevisionProvider,
  OutboundConnector,
} from './gate-types.ts'
import { evaluateRedLines, extractOpText } from './intent-policy.ts'
import { OutboundError, type OutboundIntentRecord } from './intent-types.ts'
import { type OutboundStore } from './intents.ts'
import type { OutboundChannelRouter } from './router.ts'
import { DEFAULT_SEND_LEVEL, resolveSendPolicy, type SendTransportPlan } from './send-plan.ts'

export interface GateContext {
  store: OutboundStore
  connector: OutboundConnector
  autoSendConnector: OutboundConnector
  breaker: AutoSendBreaker
  drafts?: DraftRepository
  sessionAllowed?: OutboundGateDeps['sessionAllowed']
  sourceRecovering?: (channel: string) => boolean
  snapshotProvider?: import('./gate-types.ts').SnapshotProvider
  contextRevProvider?: import('./gate-types.ts').ContextRevProvider
  knowledgeRevisionProvider?: KnowledgeRevisionProvider
  echoRegistry?: OutboundEchoRegistry
  policyGate?: UnifiedPolicyGate
  channelRouter?: OutboundChannelRouter
  hookBus?: HookBus
  openLoops?: UnifiedLoopLedger
  approvalTtlMs: number
  independentReviewer?: import('../contracts/plan-to-nine.ts').IndependentReviewerPort
  requireIndependentReview?: boolean
  observeOnly?: boolean
  observeByDefault?: boolean
  /** Keys of drafts at a channel right now. Any other submitted draft lost its answer. */
  sending: Set<string>
  sleep: (ms: number) => Promise<void>
  nowMs: () => number
}

/** An explicit observe-only start is a lock; an observing default yields to the owner's saved choice. */
export function runtimeDefaults(ctx: Pick<GateContext, 'observeOnly' | 'observeByDefault' | 'breaker'>): OutboundRuntimeDefaults {
  return {
    defaultLiveWrites: !ctx.observeOnly && !ctx.observeByDefault,
    observeLocked: ctx.observeOnly === true,
    ...(ctx.breaker ? ctx.breaker.defaultThresholds : {}),
  }
}

export function validateParticipants(refs: readonly Ref[] | undefined, label: string): Ref[] | undefined {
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

export function draftBodyForOp(op: OutboundOp): string {
  if ((op.kind === 'send' || op.kind === 'reply' || op.kind === 'edit') && op.text.trim().length > 0) {
    return op.text
  }
  return JSON.stringify(op)
}

export function toRevisionMap(
  value: Readonly<Record<string, string>> | readonly string[] | undefined,
): Readonly<Record<string, string>> {
  if (!value || Array.isArray(value)) return {}
  return value as Readonly<Record<string, string>>
}

export function defaultManualChannel(ctx: Pick<GateContext, 'channelRouter'>): ExtensibleSendChannel {
  return ctx.channelRouter?.getDefaults().manualChannel ?? 'manual'
}

export function labelForSend(ctx: GateContext, intent: OutboundIntentRecord) {
  const channel = intent.sendChannel ?? defaultAutoChannel(ctx)
  return ctx.channelRouter?.getChannelConfig(channel)?.appendAiCloneSuffix !== false
    && (!intent.sourceAuto || showAiLabel(ctx.store.rawDb, intent.owner, intent.project))
}

export function defaultAutoChannel(ctx: Pick<GateContext, 'channelRouter'>): ExtensibleSendChannel {
  return ctx.channelRouter?.getDefaults().autoChannel ?? 'auto'
}

export function downgradePlanToManual(
  ctx: Pick<GateContext, 'channelRouter'>,
  downgradedReason: string,
  downgradedFrom?: AutonomyLevel,
  basePlan?: Partial<SendTransportPlan>,
): SendTransportPlan {
  const { undoWindowMs: _undo, ...base } = basePlan ?? {}
  return {
    ...base,
    level: 'ask',
    requiresHumanApproval: true,
    channel: base.channel?.startsWith('source.') ? base.channel : defaultManualChannel(ctx),
    command: 'pack',
    appendAiCloneSuffix: false,
    suffix: '',
    jitterMs: 0,
    ...(downgradedFrom !== undefined ? { downgradedFrom } : {}),
    downgradedReason,
  }
}

// Old records can carry a business intent alongside a synthetic send/conversation.
// Prefer the stored action and registered channel over that legacy envelope.
export function isChatDelivery(ctx: Pick<GateContext, 'store' | 'channelRouter'>, intent: OutboundIntentRecord,
  channel = intent.sendChannel ?? intent.actionIntent?.channel ?? defaultManualChannel(ctx)): boolean {
  if (!streamSchema.safeParse(intent.target).success || intent.op.kind === 'action'
      || (intent.actionKind && intent.actionKind !== 'message')) return false
  const kind = ctx.channelRouter?.getChannelConfig(channel)?.kind ?? ctx.store.getChannel(channel)?.kind
  if (kind && kind !== 'im') return false
  const action = intent.actionIntent
  const domain = intent.domainIntent ?? action?.domainIntent
  if (domain) return domain.kind === 'im.message'
  return !action || ['im.message', 'send', 'reply', 'send_message', 'reply_message', 'edit', 'recall', 'react', 'markRead'].includes(action.kind)
}

export function recordOutcome(
  ctx: GateContext,
  owner: string,
  key: string,
  result: WriteResult,
  echoMeta?: { sendChannel: ExtensibleSendChannel, textOverride?: string, lastError?: string },
): OutboundIntentRecord {
  const at = ctx.nowMs()
  const saved = ctx.store.markOutcome(
    owner,
    key,
    result,
    at,
    echoMeta?.lastError !== undefined ? { lastError: echoMeta.lastError } : undefined,
  )
  const resolvedChannel = echoMeta?.sendChannel ?? saved.sendChannel ?? saved.actionIntent?.channel ?? defaultManualChannel(ctx)
  const chat = isChatDelivery(ctx, saved, resolvedChannel)
  const chatReply = chat && saved.state === 'confirmed' && (saved.op.kind === 'send' || saved.op.kind === 'reply')
  if (chat && saved.state === 'confirmed' && saved.receipt !== undefined && ctx.echoRegistry) {
    const bodyText = echoMeta?.textOverride ?? saved.effectiveText ?? extractOpText(saved.op)
    const isEchoTracked = ctx.channelRouter
      ? ctx.channelRouter.isEchoTrackedChannel(resolvedChannel)
      : true
    if (isEchoTracked && bodyText.trim().length > 0) {
      ctx.echoRegistry.record({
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
  if (chatReply && ctx.openLoops) {
    const text = saved.effectiveText ?? extractOpText(saved.op)
    if (saved.op.kind === 'reply' && saved.op.target && saved.receipt) {
      ctx.openLoops.applyThreadMessage({
        owner: saved.owner, stream: saved.target, entityKeys: [saved.op.target],
        messageId: saved.receipt, direction: 'out', text, msgTs: saved.resolvedAt ?? at,
      })
    }
    ctx.openLoops.handleOutboundSelfReply({
      owner: saved.owner,
      stream: saved.target,
      msgTs: saved.resolvedAt ?? at,
      ...(saved.receipt !== undefined ? { messageId: saved.receipt } : {}),
      text,
      nowMs: at,
    })
  }
  if (ctx.hookBus) {
    void ctx.hookBus
      .emit('afterOutboundSend', {
        owner: saved.owner,
        idempotencyKey: saved.idempotencyKey,
        channel: resolvedChannel,
        target: saved.target,
        state: saved.state,
        chatReply,
        ...(saved.receipt !== undefined ? { receipt: saved.receipt } : {}),
        ...(saved.evidence !== undefined ? { evidence: saved.evidence } : {}),
        ...(saved.actionIntent !== undefined ? { actionIntent: saved.actionIntent } : {}),
      })
      .catch(() => {})
    if (chatReply) {
      void ctx.hookBus
        .emit('outbound.owner_replied', {
          owner: saved.owner,
          stream: saved.target,
          conversationId: saved.target,
          channel: resolvedChannel,
          replyText: saved.effectiveText ?? extractOpText(saved.op),
          repliedAt: at,
        })
        .catch(() => {})
    }
  }
  if (saved.state === 'confirmed' && saved.receipt !== undefined && saved.draftId !== undefined && ctx.drafts) {
    const linked = ctx.drafts.getAt(saved.owner, saved.draftId, at)
    if (linked && linked.project === saved.project && linked.revision >= saved.draftRevision && at >= linked.recordedAt) {
      ctx.drafts.recordConfirmed(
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

/** Only the original channel can settle a write. Undefined means it could not be asked. */
export async function askOutcome(
  ctx: GateContext, intent: OutboundIntentRecord, connector?: OutboundConnector,
): Promise<WriteResult | undefined> {
  const source = isSourceIntent(intent)
  const channel = intent.sendChannel
  if (source && (!channel || !ctx.channelRouter?.hasWriter(channel))) return
  const automatic = intent.autonomy && isAutoLevel(intent.autonomy)
    || channel && (channel === defaultAutoChannel(ctx) || channel === ctx.channelRouter?.getDefaults().riskAutoChannel)
  const fallback = !source && isChatDelivery(ctx, intent)
    ? connector ?? (automatic ? ctx.autoSendConnector : ctx.connector)
    : undefined
  try {
    const answer = ctx.channelRouter
      ? await ctx.channelRouter.reconcile(intent, { fallbackConnector: fallback })
      : fallback && writeResultSchema.parse(await fallback.reconcile(intent.idempotencyKey))
    return answer?.state === 'unsupported' ? { state: 'unknown' } : answer
  } catch {
    return undefined
  }
}

/** The writer or a concurrent read-back may have finished while we waited for the channel. */
export function settleOpenSend(ctx: GateContext, intent: OutboundIntentRecord, answer?: WriteResult): OutboundIntentRecord {
  const current = ctx.store.getIntent(intent.owner, intent.idempotencyKey)
  if (!current) return intent
  if (current.state === 'submitted' || (current.state === 'unknown' &&
      (answer?.state === 'confirmed' || answer?.state === 'denied'))) {
    return recordOutcome(ctx, current.owner, current.idempotencyKey, answer ?? { state: 'unknown' })
  }
  return current
}

export async function dispatchSubmitted(
  ctx: GateContext,
  intent: OutboundIntentRecord,
  options?: {
    connector?: OutboundConnector
    checkedSourceWriter?: ChannelWriter
    deliveryBlock?: () => string | undefined
    opOverride?: OutboundOp
    sendChannel?: ExtensibleSendChannel
  },
): Promise<OutboundIntentRecord> {
  ctx.sending.add(intent.idempotencyKey)
  try {
    return await dispatchClaimed(ctx, intent, options)
  } finally {
    ctx.sending.delete(intent.idempotencyKey)
  }
}

async function dispatchClaimed(
  ctx: GateContext, intent: OutboundIntentRecord, options: Parameters<typeof dispatchSubmitted>[2],
): Promise<OutboundIntentRecord> {
  const conn = options?.connector ?? ctx.connector
  const op = options?.opOverride ?? intent.op
  const sendChannel = options?.sendChannel ?? intent.sendChannel ?? intent.actionIntent?.channel ?? defaultManualChannel(ctx)
  const fallback = !isSourceIntent(intent) && isChatDelivery(ctx, intent, sendChannel) ? conn : undefined
  const check = options?.deliveryBlock
  let blocked: string | undefined
  const canWrite = check && (() => {
    blocked ??= check()
    return !blocked
  })
  let result: WriteResult
  let lastError: string | undefined
  try {
    if (ctx.channelRouter) {
      result = await ctx.channelRouter.dispatch(intent, {
        opOverride: op,
        channelOverride: sendChannel,
        fallbackConnector: fallback,
        checkedSourceWriter: options?.checkedSourceWriter,
        canWrite,
      })
    } else if (!fallback || op.kind === 'action') {
      result = { state: 'unsupported' }
    } else {
      const raw = await conn.write(intent.target, op, intent.idempotencyKey, intent.grantVersion, undefined, canWrite)
      result = writeResultSchema.parse(raw)
    }
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err)
    const tagged = err && typeof err === 'object'
      ? (err as {
          preDataPermanentDenial?: boolean
          deterministicFailure?: boolean
          preDataFailure?: boolean
          smtpCode?: number
        })
      : undefined
    if (
      tagged?.preDataPermanentDenial === true
      || tagged?.deterministicFailure === true
      || (tagged?.preDataFailure === true && typeof tagged.smtpCode === 'number' && tagged.smtpCode >= 500 && tagged.smtpCode <= 599)
    ) {
      result = { state: 'denied' }
    } else {
      result = await askOutcome(ctx, { ...intent, sendChannel }, conn) ?? { state: 'unknown' }
    }
  }
  if (blocked && lastError === undefined && result.state === 'denied') {
    return ctx.store.downgradeToAsk(intent.owner, intent.idempotencyKey, blocked, ctx.nowMs(), 'unwritten')
  }
  return recordOutcome(ctx, intent.owner, intent.idempotencyKey, result, {
    sendChannel,
    ...(options?.opOverride !== undefined ? { textOverride: extractOpText(options.opOverride) } : {}),
    ...(lastError !== undefined && result.state !== 'confirmed' ? { lastError } : {}),
  })
}

export function isLinkedDraftStale(
  ctx: Pick<GateContext, 'drafts'>,
  intent: OutboundIntentRecord,
  expectedRevision: number,
  at: number,
): boolean {
  if (!ctx.drafts || intent.draftId === undefined) return false
  const draft = ctx.drafts.getAt(intent.owner, intent.draftId, at)
  if (!draft) return true
  return draft.revision !== expectedRevision || draft.staleRefs.length > 0
}

export function evaluateAutoSendAntiPingPong(
  ctx: Pick<GateContext, 'store'>,
  params: {
    owner: string
    target: Ref
    sourceRef: string
    op: OutboundOp
    at: number
    inboundMessageId?: string
    inboundReplyTo?: string
    inboundAuthorKind?: 'human' | 'bot' | 'agent'
    inboundIsSelf?: boolean
    inboundText?: string
    recentTurns?: readonly ConversationTurnSample[]
    consecutiveBotTurns?: number
    maxConsecutiveBotTurns?: number
  },
): AntiPingPongDecision {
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
  const db = ctx.store.hasV2Schema() ? ctx.store.rawDb : undefined
  return evaluateAntiPingPong(antiInput, db)
}

export function buildScopeChain(params: {
  target: Ref
  contactRef?: string
  category?: string
  sendChannel?: ExtensibleSendChannel
  scopeChain?: readonly ScopeKey[]
}): ScopeKey[] {
  if (params.sendChannel?.startsWith('source.')) {
    return [...new Set([
      `contact:${params.contactRef ?? params.target}`, `category:${params.category ?? 'general'}`,
      `channel:${params.sendChannel}`, params.contactRef ?? params.target, params.target, ...(params.scopeChain ?? []), 'global',
    ])]
  }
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

export async function isKnowledgeStale(
  knowledgeRevisionProvider: KnowledgeRevisionProvider | undefined,
  intent: OutboundIntentRecord,
): Promise<boolean> {
  if (!knowledgeRevisionProvider) return false
  const hasClaims = Array.isArray(intent.claimRevisions)
    ? intent.claimRevisions.length > 0
    : Boolean(intent.claimRevisions && Object.keys(intent.claimRevisions).length > 0)
  const hasPages = Array.isArray(intent.kbPageShas)
    ? intent.kbPageShas.length > 0
    : Boolean(intent.kbPageShas && Object.keys(intent.kbPageShas).length > 0)
  const hasBindings = hasClaims || hasPages
  const live = await knowledgeRevisionProvider(intent)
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

export function autoBlockReason(
  ctx: GateContext,
  intent: { owner: string; target: Ref; sendChannel?: string; sourceAuto?: SourceAutoContext },
  at: number,
): string | undefined {
  const { owner, target, sendChannel, sourceAuto } = intent
  const decision = ctx.breaker.canAutoSend(owner, target, at)
  if (!decision.allowed && decision.reason === 'breaker_tripped') return decision.reason
  if (ctx.channelRouter?.requiresManualDelivery(target)) return 'manual_delivery_only'
  if (sendChannel?.startsWith('source.')) {
    if (!sourceAuto || !ctx.sessionAllowed || !ctx.channelRouter?.hasWriter(sendChannel)) return 'source_manual_only'
  } else if (!decision.allowed) return decision.reason
  return undefined
}

export function resolveDraftPlanInternal(
  ctx: GateContext,
  params: Omit<CreateDraftInput, 'op' | 'targetKind'> & {
    op: OutboundOp
    targetKind: TargetKind
    idempotencyKey: string
    redLines: ReturnType<typeof evaluateRedLines>
    at: number
    initiativeOverride?: number
  },
): { plan: SendTransportPlan; initiativeLevel: number; sourceAuto?: SourceAutoContext } {
  const contactRef = params.contactRef ?? params.target
  const category = params.category ?? 'general'
  const scopeChain = buildScopeChain({ target: params.target, contactRef, category, sendChannel: params.sendChannel, scopeChain: params.scopeChain })
  const dials = ctx.policyGate?.resolveDials(params.owner, scopeChain)
  const initiativeLevel = params.initiativeOverride !== undefined
    ? normalizeDialInitiative(params.initiativeOverride)
    : dials?.initiative.value ?? 3
  const cell = params.sendChannel === 'computer.use'
    ? { action: 'computer_use', audience: 'self' } as const : {
    action: outboundAutonomyAction(params.op, params.targetKind, params.actionKind),
    audience: outboundAutonomyAudience(params),
  }
  const capGeneric = (plan: SendTransportPlan) => params.initiatedBy === 'owner'
    ? plan : capPlanByAutonomy(ctx.policyGate, params.owner, plan, cell).plan
  // IM permissions never authorize writes to other systems.
  if (params.op.kind === 'action' && params.sendChannel) {
    return {
      plan: capGeneric({
        level: stricterLevel(params.requestedLevel ?? 'ask', 'ask'),
        channel: params.sendChannel, command: 'pack', requiresHumanApproval: true,
        appendAiCloneSuffix: false, suffix: '', jitterMs: 0,
      }),
      initiativeLevel,
    }
  }
  const source = params.sendChannel?.startsWith('source.')
  const sessionLevel = source && params.initiatedBy === 'agent' && params.op.kind === 'send'
    ? params.sessionLevel : undefined
  let sourceAuto: SourceAutoContext | undefined
  let level = dials?.autonomyLevel.value ?? DEFAULT_SEND_LEVEL
  if (sessionLevel !== undefined) {
    const { inboundMessageId, inboundModel, inboundAuthorKind, inboundReplyTo } = params
    const followUp = params.sourceReply?.followUp
    const reminder = followUp?.kind === 'reminder' && followUp.event === inboundMessageId
    const completion = params.sourceReply?.task?.completion === inboundMessageId && params.sourceReply?.task?.proof
    if (inboundMessageId && inboundAuthorKind && params.inboundText !== undefined && (!params.inboundIsSelf || reminder || completion)) {
      sourceAuto = {
        sessionLevel, inboundMessageId, inboundAuthorKind,
        ...(inboundModel && { inboundModel }), ...(inboundReplyTo && { inboundReplyTo }),
      }
    }
    const { untrustedInput } = params
    level = (ctx.policyGate?.resolveAutonomy(params.owner, cell.action, cell.audience, { sessionLevel, untrustedInput, actingModel: inboundModel })
      ?? resolveAutonomy(undefined, cell.action, cell.audience, { sessionLevel, untrustedInput })).level
  } else if (source) {
    level = stricterLevel(stricterLevel(level, 'ask'), params.sessionLevel ?? 'ask')
  }

  if (source && params.sendChannel?.endsWith('.desktop')) {
    level = stricterLevel(level, ctx.policyGate?.resolveAutonomy(params.owner, 'computer_use', 'self').level ?? 'ask')
  }
  const block = autoBlockReason(ctx, { ...params, sourceAuto }, params.at)
  const allowRiskAutoSend = ctx.store.getAllowRiskAutoSend(params.owner)
  let plan = resolveSendPolicy({
    policy: { level, initiative: initiativeLevel },
    showAiLabel: !sourceAuto || showAiLabel(ctx.store.rawDb, params.owner, params.project),
    channelRouter: ctx.channelRouter, channel: params.sendChannel,
    requestedLevel: params.requestedLevel, isChildSession: params.isChildSession,
    redLines: params.redLines, memoryTrustTags: params.memoryTrustTags,
    breakerAllowed: !block, allowRiskAutoSend, requestedJitterMs: params.requestedJitterMs,
    idempotencyKey: params.idempotencyKey, chatId: params.target,
    replyMessageId: params.op.kind === 'reply' ? params.op.target : undefined,
    text: extractOpText(params.op),
  })
  if (sessionLevel === undefined) plan = capGeneric(plan)
  if (isAutoLevel(plan.level)) {
    const antiPingPong = evaluateAutoSendAntiPingPong(ctx, params)
    if (!antiPingPong.allowAutoReply) {
      plan = downgradePlanToManual(ctx, `anti_pingpong_${antiPingPong.reason}`, plan.level, plan)
    }
  }
  return { plan, initiativeLevel, sourceAuto }
}

export function feedbackScope(intent: OutboundIntentRecord): string {
  return intent.sourceReply ? intent.target : intent.contextScopeKey ?? intent.contactRef ?? intent.target
}

export function recordApproveSignals(
  ctx: GateContext,
  owner: string,
  existing: OutboundIntentRecord,
  currentText: string,
  wasEdited: boolean,
  original: string | undefined,
  approval: ApprovalInput,
  disclosureRedacted: boolean,
  approvedAt: number,
): void {
  const scopeKey = feedbackScope(existing)
  if (ctx.policyGate && !isMemoryPausedInDb(ctx.store.rawDb, owner)) {
    if (wasEdited) {
      ctx.policyGate.recordLearningSignal({
        owner,
        kind: 'draft_edited',
        scopeKey,
        payload: {
          idempotencyKey: existing.idempotencyKey,
          originalLength: original?.trim().length,
          editedLength: currentText.trim().length,
          originalLines: original?.trim().split(/\r?\n/u).length,
          editedLines: currentText.trim().split(/\r?\n/u).length,
        },
        nowMs: approvedAt,
      })
    }
    if (
      disclosureRedacted
      || approval.disclosureCorrected === true
      || (wasEdited && existing.redLines.some(r => r.code === 'sensitive_disclosure'))
    ) {
      ctx.policyGate.recordLearningSignal({
        owner,
        kind: 'disclosure_corrected',
        scopeKey,
        payload: { idempotencyKey: existing.idempotencyKey, redacted: disclosureRedacted },
        nowMs: approvedAt,
      })
    }
    if (!wasEdited) {
      ctx.policyGate.recordLearningSignal({
        owner,
        kind: 'draft_approved_unmodified',
        scopeKey,
        payload: { idempotencyKey: existing.idempotencyKey },
        nowMs: approvedAt,
      })
    }
  }
}

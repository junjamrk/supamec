import { participantRefSchema, streamSchema } from '../domain.ts'
import type { ExtensibleSendChannel, OutboundOp, Ref, SendMode } from '../domain.ts'
import type { HookBus } from '../hooks/bus.ts'
import type { DraftRepository } from '../intents/drafts.ts'
import type { MemFS } from '../knowledge/memfs.ts'
import { levelToInitiative, normalizeDialInitiative, type ScopeKey, type UnifiedPolicyGate } from '../policy/gate.ts'
import { writeResultSchema } from '../ports.ts'
import type { WriteResult } from '../ports.ts'
import {
  evaluateAntiPingPong,
  type AntiPingPongDecision,
  type AntiPingPongInput,
  type ConversationTurnSample,
} from '../proactivity/anti-pingpong.ts'
import type { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import type { AutoSendBreaker } from './breaker.ts'
import type { OutboundEchoRegistry } from './echo.ts'
import type {
  ApprovalInput,
  KnowledgeRevisionProvider,
  OutboundConnector,
} from './gate-types.ts'
import {
  evaluateRedLines,
  extractOpText,
  OutboundError,
  type OutboundIntentRecord,
  type OutboundStore,
} from './intents.ts'
import type { OutboundChannelRouter } from './router.ts'
import {
  assertSendModeAllowed,
  GLOBAL_DEFAULT_INITIATIVE,
  GLOBAL_DEFAULT_SEND_MODE,
  resolveSendPolicy,
  type SendModeStore,
  type SendTransportPlan,
} from './send-mode.ts'

export interface GateContext {
  store: OutboundStore
  connector: OutboundConnector
  autoSendConnector: OutboundConnector
  breaker: AutoSendBreaker
  drafts?: DraftRepository
  snapshotProvider?: import('./gate-types.ts').SnapshotProvider
  contextRevProvider?: import('./gate-types.ts').ContextRevProvider
  knowledgeRevisionProvider?: KnowledgeRevisionProvider
  sendModes?: SendModeStore
  echoRegistry?: OutboundEchoRegistry
  policyGate?: UnifiedPolicyGate
  channelRouter?: OutboundChannelRouter
  hookBus?: HookBus
  openLoops?: UnifiedLoopLedger
  styleLearningHistory: import('../knowledge/curator/style-learner.ts').StyleLearningHistory
  styleMemfs?: MemFS
  stylePlaybookPath?: string
  approvalTtlMs: number
  sleep: (ms: number) => Promise<void>
  nowMs: () => number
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

export function defaultAutoChannel(ctx: Pick<GateContext, 'channelRouter'>): ExtensibleSendChannel {
  return ctx.channelRouter?.getDefaults().autoChannel ?? 'auto'
}

export function downgradePlanToManual(
  ctx: Pick<GateContext, 'channelRouter'>,
  downgradedReason: string,
  downgradedFrom?: SendMode,
  basePlan?: Partial<SendTransportPlan>,
): SendTransportPlan {
  return {
    ...(basePlan ?? {}),
    effectiveSendMode: 'default',
    requiresHumanApproval: true,
    channel: defaultManualChannel(ctx),
    command: 'pack',
    appendAiCloneSuffix: false,
    suffix: '',
    jitterMs: 0,
    ...(downgradedFrom !== undefined ? { downgradedFrom } : {}),
    downgradedReason,
  }
}

export async function safeReconcile(
  idempotencyKey: string,
  connector: OutboundConnector,
): Promise<WriteResult> {
  try {
    const raw = await connector.reconcile(idempotencyKey)
    return writeResultSchema.parse(raw)
  } catch {
    return { state: 'unknown' }
  }
}

// Old records can carry a business intent alongside a synthetic send/conversation.
// Prefer the stored action and registered channel over that legacy envelope.
export function isChatDelivery(ctx: GateContext, intent: OutboundIntentRecord,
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

export async function reconcileSubmitted(
  ctx: GateContext,
  intent: OutboundIntentRecord,
  connector: OutboundConnector = ctx.connector,
): Promise<WriteResult> {
  const fallback = isChatDelivery(ctx, intent) ? connector : undefined
  if (!ctx.channelRouter) return fallback ? safeReconcile(intent.idempotencyKey, fallback) : { state: 'unknown' }
  try {
    return await ctx.channelRouter.reconcile(intent, { fallbackConnector: fallback })
  } catch {
    return { state: 'unknown' }
  }
}

export async function dispatchSubmitted(
  ctx: GateContext,
  intent: OutboundIntentRecord,
  options?: {
    connector?: OutboundConnector
    opOverride?: OutboundOp
    sendChannel?: ExtensibleSendChannel
  },
): Promise<OutboundIntentRecord> {
  const conn = options?.connector ?? ctx.connector
  const op = options?.opOverride ?? intent.op
  const sendChannel = options?.sendChannel ?? intent.sendChannel ?? intent.actionIntent?.channel ?? defaultManualChannel(ctx)
  const fallback = isChatDelivery(ctx, intent, sendChannel) ? conn : undefined
  let result: WriteResult
  let lastError: string | undefined
  try {
    if (ctx.channelRouter) {
      result = await ctx.channelRouter.dispatch(intent, {
        opOverride: op,
        channelOverride: sendChannel,
        fallbackConnector: fallback,
      })
    } else if (!fallback || op.kind === 'action') {
      result = { state: 'unsupported' }
    } else {
      const raw = await conn.write(intent.target, op, intent.idempotencyKey, intent.grantVersion)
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
      result = await reconcileSubmitted(ctx, { ...intent, sendChannel }, conn)
    }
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

export function resolveDraftPlanInternal(
  ctx: GateContext,
  params: {
    owner: string
    target: Ref
    sourceRef: string
    op: OutboundOp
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
    dryRun?: boolean
    initiativeOverride?: number
  },
): { plan: SendTransportPlan; initiativeLevel: number } {
  const contactRef = params.contactRef ?? params.target
  const category = params.category ?? 'general'
  const scopeChain = buildScopeChain({ target: params.target, contactRef, category, sendChannel: params.sendChannel, scopeChain: params.scopeChain })
  const dials = ctx.policyGate?.resolveDials(params.owner, scopeChain)
  const allowAuto60s = dials?.allowAuto60s.value ?? false

  if (params.requestedSendMode !== undefined) {
    if (params.dryRun && params.requestedSendMode === 'auto-60s' && !allowAuto60s) {
      return { plan: downgradePlanToManual(ctx, 'auto_60s_disabled', 'auto-60s'), initiativeLevel: dials?.initiative.value ?? 3 }
    }
    assertSendModeAllowed(params.requestedSendMode, { allowAuto60s })
  }
  // IM auto-send promotions do not authorize writes to other systems.
  if (params.op.kind === 'action' && params.sendChannel) {
    return {
      plan: {
        effectiveSendMode: params.requestedSendMode === 'strict' ? 'strict' : 'default',
        channel: params.sendChannel, command: 'pack', requiresHumanApproval: true,
        appendAiCloneSuffix: false, suffix: '', jitterMs: 0,
      },
      initiativeLevel: dials?.initiative.value ?? 3,
    }
  }
  const basePolicy = ctx.sendModes
    ? ctx.sendModes.getPolicy(params.owner, contactRef, category, params.at, { allowAuto60s })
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
    && Boolean(ctx.policyGate?.hasAcceptedPromotion(params.owner, dials!.sendMode.source))
  const overrideLevel = params.initiativeOverride !== undefined
    ? normalizeDialInitiative(params.initiativeOverride)
    : undefined
  const effectiveInitiative = overrideLevel !== undefined
    ? levelToInitiative(overrideLevel)
    : dialOverridesInitiative
      ? levelToInitiative(dials!.initiative.value)
      : basePolicy.initiative
  const policy = {
    initiative: effectiveInitiative,
    sendMode: dialOverridesSendMode ? dials!.sendMode.value : basePolicy.sendMode,
    autoSilentEligible: basePolicy.autoSilentEligible || dialAutoSilentEligible,
  }
  const initiativeLevel = overrideLevel !== undefined
    ? overrideLevel
    : dialOverridesInitiative
      ? dials!.initiative.value
      : (policy.initiative === 'strict' ? 0 : policy.initiative === 'normal' ? 1 : (dials?.initiative.source === 'factory' ? dials.initiative.value : 2))

  const breakerDecision = ctx.breaker.canAutoSend(params.owner, params.target, params.at)
  const allowRiskAutoSend = ctx.store.getAllowRiskAutoSend(params.owner)
  const text = extractOpText(params.op)
  const plan = resolveSendPolicy({
    policy,
    allowAuto60s,
    ...(ctx.channelRouter !== undefined ? { channelRouter: ctx.channelRouter } : {}),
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
  if (ctx.channelRouter?.requiresManualDelivery(params.target) && plan.effectiveSendMode.startsWith('auto-')) {
    return { plan: downgradePlanToManual(ctx, 'manual_delivery_only', plan.effectiveSendMode), initiativeLevel }
  }
  if ((plan.effectiveSendMode === 'auto-silent' || plan.effectiveSendMode === 'auto-60s') && !params.sendChannel) {
    const antiPingPong = evaluateAutoSendAntiPingPong(ctx, params)
    if (!antiPingPong.allowAutoReply) {
      return {
        plan: downgradePlanToManual(ctx, `anti_pingpong_${antiPingPong.reason}`, plan.effectiveSendMode),
        initiativeLevel,
      }
    }
  }
  return { plan, initiativeLevel }
}

export function recordApproveSignals(
  ctx: GateContext,
  owner: string,
  existing: OutboundIntentRecord,
  currentText: string,
  approval: ApprovalInput,
  disclosureRedacted: boolean,
  approvedAt: number,
): void {
  const wasEdited =
    (existing.originalBody !== undefined && currentText !== existing.originalBody)
    || approval.edited === true
  const scopeKey = existing.contextScopeKey ?? existing.contactRef ?? existing.target
  if (ctx.sendModes) {
    ctx.sendModes.recordPromotionEvent({
      owner,
      contactRef: existing.contactRef ?? existing.target,
      category: existing.category ?? 'general',
      modified: wasEdited,
      at: approvedAt,
    })
  }
  if (wasEdited && (ctx.styleMemfs || ctx.stylePlaybookPath)) {
    // Imported lazily or passed via callback? No, style-learner is already imported cleanly.
    // Handled in caller or directly below via parameter if needed.
  }
  if (ctx.policyGate) {
    if (wasEdited) {
      const originalText = existing.originalBody ?? null
      ctx.policyGate.recordLearningSignal({
        owner,
        kind: 'draft_edited',
        scopeKey,
        payload: {
          idempotencyKey: existing.idempotencyKey,
          originalBody: originalText,
          editedBody: currentText,
          originalText,
          editedText: currentText,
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
      ctx.policyGate.checkAndEmitPromotionProposal(owner, scopeKey, approvedAt)
    }
  }
}

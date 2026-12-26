import type { Ref, OutboundOp } from '../domain.ts'
import type { ScopedAutoAuthorityFact, IndependentReviewRequest } from './reviewer.ts'
import {
  type ConversationTurnSample,
  evaluateAntiPingPong,
  type AntiPingPongDecision,
  type AntiPingPongInput,
} from '../proactivity/anti-pingpong.ts'
import { type OutboundIntentRecord, type SourceAutoContext, OutboundError } from './intent-types.ts'
import { type SendTransportPlan, applyAiCloneSuffixToOp, DEFAULT_RISK_AUTO_MIN_JITTER_MS } from './send-plan.ts'
import {
  isAutoLevel,
  outboundAutonomyAction,
  outboundAutonomyAudience,
  resolveAutonomy,
  stricterLevel,
  AUTO_UNDO_WINDOW_MS,
} from '../policy/autonomy.ts'
import {
  isSourceIntent,
  extractOpText,
  extractStructuredMoneyAmount,
  bindingOf,
  bindingsMatch,
} from './intent-policy.ts'
import { randomUUID } from 'node:crypto'
import { OwnerRulesStore } from '../policy/owner-rules.ts'
import {
  OutOfBandActionReviewer,
  resolveAuthorizedScopedFacts,
  saveReviewAuditReceipt,
  verifyReviewVerdictFailClosed,
} from './reviewer.ts'
import { UNATTENDED_EXPIRATION_MS } from '../policy/gate-rules.ts'
import { undoStatusOf } from './undo.ts'
import type {
  AutoUndoRecheck,
  CreateDraftInput,
  ExecuteAutoSendResult,
  ExecuteAutoUndoResult,
  GateContext,
} from './gate.ts'
import {
  runtimeDefaults,
  labelForSend,
  defaultAutoChannel,
  downgradePlanToManual,
  dispatchSubmitted,
  isLinkedDraftStale,
  buildScopeChain,
  isKnowledgeStale,
  applySubmitHook,
  sessionPermits,
  boundMatterBlockReason,
} from './gate-send.ts'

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

function autoRefusal(
  ctx: GateContext, intent: OutboundIntentRecord, reason: string,
): ExecuteAutoUndoResult {
  const current = ctx.store.downgradeToAsk(intent.owner, intent.idempotencyKey, reason, ctx.nowMs())
  return { executed: false, reason, intent: current }
}

/** Live permission can change while a channel is checking the account, even after a successful claim. */
function autoWriteBlock(ctx: GateContext, intent: OutboundIntentRecord, now: number): string | undefined {
  const { owner, target, sourceAuto, sendChannel, autonomy } = intent
  const matterBlock = boundMatterBlockReason(ctx, intent)
  if (matterBlock) return matterBlock
  const runtimeMode = ctx.store.getRuntimeMode(owner, runtimeDefaults(ctx))
  if (!runtimeMode.liveWrites) return 'observe_mode_active'
  // 过了无人看管的保留期，说明本人早已离开这段对话。休眠可以落在任何一次等待里，所以领取发送权的事务也问这一条。
  if (now - intent.createdAt > UNATTENDED_EXPIRATION_MS) return 'auto_undo_overdue'
  if (intent.redLines.length) return 'red_line_requires_owner_confirmation'
  if (isLinkedDraftStale(ctx, intent, intent.draftRevision, now)) return 'stale_knowledge'
  if (intent.contextScopeKey && intent.contextRev !== undefined && ctx.contextRevProvider &&
      ctx.contextRevProvider(owner, intent.contextScopeKey) !== intent.contextRev) return 'stale_context'
  const channel = sendChannel ?? defaultAutoChannel(ctx)
  if (isRiskChannel(ctx, channel, intent) && !ctx.store.getAllowRiskAutoSend(owner)) return 'risk_auto_send_disabled'
  const dials = ctx.policyGate?.resolveDials(owner, buildScopeChain({
    ...intent, category: intent.category ?? 'general', contactRef: intent.contactRef ?? target,
  }))
  if (dials?.initiative.value === 0) return 'initiative_off_blocks_auto_send'
  if (!sourceAuto && dials && autonomy && stricterLevel(autonomy, dials.autonomyLevel.value) !== autonomy) {
    return 'autonomy_lowered'
  }
  if (sourceAuto && channel.endsWith('.desktop')) {
    const cap = ctx.policyGate?.resolveAutonomy(owner, 'computer_use', 'self').level ?? 'ask'
    if (!autonomy || stricterLevel(autonomy, cap) !== autonomy) return 'computer_autonomy_lowered'
  }
  const current = ctx.policyGate?.resolveAutonomy(
    owner, outboundAutonomyAction(intent.op, intent.targetKind, intent.actionKind), outboundAutonomyAudience(intent),
    sourceAuto ? { sessionLevel: sourceAuto.sessionLevel, actingModel: sourceAuto.inboundModel } : { defaultLevel: autonomy },
  )
  if (current && autonomy && stricterLevel(autonomy, current.level) !== autonomy) return 'autonomy_lowered'
}

function autoPolicyBlock(ctx: GateContext, intent: OutboundIntentRecord, input?: CreateDraftInput): string | undefined {
  const { owner, target, sourceAuto } = intent
  const now = ctx.nowMs()
  if (ctx.store.isStopped(owner)) throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
  // The claim consumes one breaker slot. Checking its counters again would count this send against itself.
  const blocked = autoWriteBlock(ctx, intent, now) ?? autoBlockReason(ctx, intent, now)
  if (blocked) return blocked
  const anti = evaluateAutoSendAntiPingPong(ctx, {
    ...(input ?? sourceAuto), owner, target, sourceRef: intent.sourceRef, op: intent.op, at: now,
  })
  if (!anti.allowAutoReply) return `anti_pingpong_${anti.reason}`
  return undefined
}

function isRiskChannel(ctx: GateContext, channel: string, intent: OutboundIntentRecord): boolean {
  return intent.banRiskWarning !== undefined || ctx.channelRouter?.getChannelConfig(channel)?.isRiskChannel === true
    || channel === (ctx.channelRouter?.getDefaults().riskAutoChannel ?? 'auto_risk')
}

async function submitAuto(
  ctx: GateContext, intent: OutboundIntentRecord, input?: CreateDraftInput,
): Promise<ExecuteAutoUndoResult> {
  const { owner, idempotencyKey: key, target } = intent
  const channel = intent.sendChannel ?? defaultAutoChannel(ctx)
  const refuse = (reason: string) => autoRefusal(ctx, intent, reason)
  const block = autoPolicyBlock(ctx, intent, input)
  if (block) return refuse(block)
  const config = ctx.channelRouter?.getChannelConfig(channel)
  const jitterMs = isRiskChannel(ctx, channel, intent)
    ? Math.max(DEFAULT_RISK_AUTO_MIN_JITTER_MS, config?.minJitterMs ?? 0, intent.jitterMs ?? 0)
    : intent.jitterMs ?? 0
  // 在复查原文和权限之前等完来源的最短间隔。此时仍是草稿，尚未占用发送权。
  const writer = ctx.channelRouter?.getWriter(channel)
  const delay = intent.sourceAuto ? writer?.autoSendDelayMs?.(target) ?? 0 : 0
  const wait = Math.max(delay, jitterMs)
  if (wait > 0) await ctx.sleep(wait)

  if (await isKnowledgeStale(ctx.knowledgeRevisionProvider, intent)) return refuse('stale_knowledge')
  if (ctx.snapshotProvider) {
    const live = await ctx.snapshotProvider(intent)
    if (!live || !bindingsMatch(live, bindingOf(intent))) return refuse('stale_approval')
  }
  const hooked = await applySubmitHook(ctx, intent, intent.op)
  if (hooked.blocked !== undefined) return refuse(hooked.blocked)
  let op = hooked.op
  const scope = buildScopeChain({ ...intent, sendChannel: channel, scopeChain: input?.scopeChain })
  const disclosure = ctx.policyGate?.checkDisclosureRules(owner, extractOpText(op), scope)
  if (disclosure?.blocked) {
    if (intent.autonomy === 'auto_undo') return refuse('disclosure_rule_blocked')
    const labels = disclosure.hits.filter(hit => hit.action === 'hard_block').map(hit => hit.label).join(', ')
    const reason = `disclosure_rule_blocked:${labels}`
    const current = ctx.store.getIntent(owner, key)
    if (current && current.state !== 'draft') return { executed: false, intent: current, reason }
    const deniedAt = ctx.nowMs()
    const denied = ctx.store.markRejectedExplicit(owner, key, deniedAt, reason)
    ctx.policyGate?.recordLearningSignal({
      owner, kind: 'draft_rejected_explicit', scopeKey: intent.contactRef ?? target,
      payload: { idempotencyKey: key, reason: 'disclosure_rule_blocked', labels }, nowMs: deniedAt,
    })
    return { executed: false, intent: denied, reason }
  }
  if (disclosure?.redacted && (op.kind === 'send' || op.kind === 'reply' || op.kind === 'edit')) {
    op = { ...op, text: disclosure.redactedText }
  }
  const label = labelForSend(ctx, intent)
  // The reviewer judges what the owner would be saying. The host adds the marker after it.
  const reviewedText = extractOpText(op)
  if (label) op = applyAiCloneSuffixToOp(op)

  const check = await ctx.channelRouter?.checkRedlines(intent, { opOverride: op, channelOverride: channel })
  if (check?.blocked || check?.redLines.length) return refuse(check.reason ?? 'blocked_by_channel_redline')
  const permit = await sessionPermits(ctx, intent, 'auto')
  if (!permit) return refuse('session_not_allowed')
  if (writer !== ctx.channelRouter?.getWriter(channel)) return refuse('writer_changed')
  if (isSourceIntent(intent)) {
    const latest = ctx.policyGate?.checkDisclosureRules(owner, extractOpText(hooked.op), scope)
    if (latest?.blocked || latest?.redactedText !== disclosure?.redactedText) return refuse('disclosure_rule_changed')
  }
  if (input?.stillAllowed?.() === false) return refuse('stale_context')
  if (labelForSend(ctx, intent) !== label) return refuse('settings_changed')
  const finalBlock = autoPolicyBlock(ctx, intent, input)
  if (finalBlock) return refuse(finalBlock)
  if (intent.autonomy === 'auto_undo' && undoStatusOf(ctx.store.rawDb, intent, ctx.nowMs()).phase !== 'elapsed') {
    return { executed: false, intent, reason: 'undo_window_active' }
  }
  // 另一条刚发出，来源的连发间隔还没走完。等下一轮扫描重试，静默自动的交回询问，都不作废。
  if (intent.sourceAuto && (writer?.autoSendDelayMs?.(target) ?? 0) > 0) {
    return intent.autonomy === 'auto_undo'
      ? { executed: false, intent, reason: 'awaiting_send_interval' }
      : refuse('awaiting_send_interval')
  }

  // D4 (Blocker #1 & Major #12): Independent Out-of-Band Action Reviewer — fail-closed BY DEFAULT
  // for ALL automatic (`auto_undo`/`silent_auto`) sends unless explicitly opted out (`requireIndependentReview: false`).
  let citedPlaintextRuleIds: readonly string[] = []
  if (ctx.requireIndependentReview !== false && intent.autonomy && isAutoLevel(intent.autonomy)) {
    const sessionId = intent.project.startsWith('session/')
      ? intent.project.slice('session/'.length)
      : intent.contextScopeKey ?? intent.target
    const drafterContextId = intent.drafterContextId ?? input?.drafterContextId ?? `drafter:${intent.idempotencyKey}`
    const reviewId = `rev_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const sourceId = channel.startsWith('source.') ? channel.slice('source.'.length) : channel
    // Only what the owner wrote. The conversation's level says sending may be automatic, not that this message may go.
    const ownerRules = new OwnerRulesStore(ctx.store.rawDb, { nowMs: ctx.nowMs }).listRules(owner, { sessionId, sourceId })
    const scopedFacts: ScopedAutoAuthorityFact[] = resolveAuthorizedScopedFacts(
      ctx.store.rawDb,
      ctx.nowMs,
      intent,
      intent.scopedFacts ?? input?.scopedFacts ?? [],
    )
    const freshEvidence = [
      ...(input?.inboundText
        ? [{
            itemId: input.inboundMessageId ?? intent.sourceAuto?.inboundMessageId ?? intent.sourceRef,
            sourceRef: intent.target,
            text: input.inboundText,
            trusted: !input.untrustedInput,
          }]
        : []),
      ...(input?.inboundContext ?? []).map(m => ({
        itemId: m.id,
        sourceRef: intent.target,
        text: m.text,
        trusted: !input?.untrustedInput,
      })),
    ]
    // Preserve original conversation evidence persisted at draft time when delayed `auto_undo` executes!
    const recentEvidence = freshEvidence.length > 0 ? freshEvidence : [...(intent.reviewEvidence ?? [])]

    // Blocker #1: Populate `structuredMoneyAmount` hard fact from draft text, inbound evidence, or structured payload.
    const candidateDraftText = reviewedText
    const payloadAmount = (() => {
      const p = intent.actionIntent?.payload
      if (!p || typeof p !== 'object') return undefined
      const rec = p as Record<string, unknown>
      const sa = rec.structuredAmount
      if (sa && typeof sa === 'object') {
        const sRec = sa as Record<string, unknown>
        if (typeof sRec.currency === 'string' && typeof sRec.amount === 'number' && Number.isFinite(sRec.amount)) {
          return { currency: sRec.currency, amount: sRec.amount }
        }
      }
      if (typeof rec.currency === 'string' && typeof rec.amount === 'number' && Number.isFinite(rec.amount)) {
        return { currency: rec.currency, amount: rec.amount }
      }
      return undefined
    })()
    const structuredMoneyAmount = payloadAmount
      ?? extractStructuredMoneyAmount(candidateDraftText)
      ?? recentEvidence.map(ev => extractStructuredMoneyAmount(ev.text)).find(Boolean)

    const reviewRequest: IndependentReviewRequest = {
      reviewId,
      owner,
      sessionId,
      ...(intent.matterId ?? intent.sourceReply?.task?.item ? { matterId: intent.matterId ?? intent.sourceReply?.task?.item } : {}),
      actionKind: intent.actionKind ?? 'message',
      candidateDraftText,
      drafterContextId,
      hardFacts: {
        priorSentCountToCounterpart: intent.redLines.some(r => r.code === 'first_contact') ? 0 : 1,
        audienceSize: intent.audience.length,
        hasExternalParticipants: intent.audienceWarnings.some(w => w.code === 'external_members'),
        ...(structuredMoneyAmount ? { structuredMoneyAmount } : {}),
        touchedUntrustedSource: Boolean(
          input?.untrustedInput
          || intent.memoryTrustTags?.includes('third_party_untrusted')
          || recentEvidence.some(ev => !ev.trusted),
        ),
        requestedAutoLevel: intent.autonomy,
      },
      scopedFacts,
      ownerRules,
      recentConversationEvidence: recentEvidence,
    }
    const reviewer = ctx.independentReviewer ?? new OutOfBandActionReviewer({ nowMs: ctx.nowMs })
    // Major #9 (M1): Guard BOTH `reviewBeforeAutoSend()` AND `verifyReviewVerdictFailClosed()` so
    // malformed/null/throwing external verdicts ALWAYS persist an audited `ask` rejection under `reviewId`.
    let verifiedVerdict
    try {
      const rawVerdict = await reviewer.reviewBeforeAutoSend(reviewRequest)
      verifiedVerdict = verifyReviewVerdictFailClosed(reviewRequest, rawVerdict, ctx.nowMs())
    } catch (error) {
      verifiedVerdict = {
        reviewId,
        approved: false,
        effectiveLevel: 'ask' as const,
        redlines: ['missing_rule_or_fact_citation' as const],
        citedRuleIds: [],
        citedFactIds: [],
        citations: [],
        explanation: `Reviewer error (fail-closed): ${error instanceof Error ? error.message : String(error)}`,
        reviewerModelId: 'host:error-fail-closed',
        isolatedCleanContext: true as const,
        reviewedAtMs: ctx.nowMs(),
      }
    }
    saveReviewAuditReceipt(ctx.store.rawDb, {
      intentKey: key,
      request: reviewRequest,
      verdict: verifiedVerdict,
    })
    if (!verifiedVerdict.approved || verifiedVerdict.effectiveLevel !== intent.autonomy) {
      const code = verifiedVerdict.redlines[0] ?? 'downgraded'
      return refuse(`reviewer_rejected:${code}`)
    }
    citedPlaintextRuleIds = verifiedVerdict.citedRuleIds
  }

  // Blocker #1 & #6 fix (TOCTOU): Finish ALL async checks first (`isKnowledgeStale`, `snapshotProvider`,
  // `sessionPermits`), then run EVERY synchronous mode/policy/rule/writer/disclosure/label/context check
  // atomically INSIDE `claimSubmission`'s SQLite write transaction!
  if (await isKnowledgeStale(ctx.knowledgeRevisionProvider, intent)) return refuse('stale_knowledge')
  if (ctx.snapshotProvider) {
    const live = await ctx.snapshotProvider(intent)
    if (!live || !bindingsMatch(live, bindingOf(intent))) return refuse('stale_approval')
  }
  const finalPermit = await sessionPermits(ctx, intent, 'auto')
  if (!finalPermit) return refuse('session_not_allowed')

  let txRefusalReason: string | undefined
  const atomicFinalGuard = (): boolean => {
    const liveBlock = autoPolicyBlock(ctx, intent, input)
    if (liveBlock) { txRefusalReason = liveBlock; return false }
    if (citedPlaintextRuleIds.length > 0 && ctx.store.rawDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='owner_plaintext_rules'").get()) {
      const activeStmt = ctx.store.rawDb.prepare('SELECT 1 FROM owner_plaintext_rules WHERE owner = ? AND rule_id = ? AND active = 1 LIMIT 1')
      if (!citedPlaintextRuleIds.every(ruleId => Boolean(activeStmt.get(owner, ruleId)))) {
        txRefusalReason = 'cited_owner_rule_revoked'
        return false
      }
    }
    if (writer !== ctx.channelRouter?.getWriter(channel)) { txRefusalReason = 'writer_changed'; return false }
    if (input?.stillAllowed?.() === false) { txRefusalReason = 'stale_context'; return false }
    if (labelForSend(ctx, intent) !== label) { txRefusalReason = 'settings_changed'; return false }
    const postDisclosure = ctx.policyGate?.checkDisclosureRules(owner, extractOpText(hooked.op), scope)
    if (postDisclosure?.blocked || postDisclosure?.redactedText !== disclosure?.redactedText) {
      txRefusalReason = 'disclosure_rule_changed'
      return false
    }
    if (intent.autonomy === 'auto_undo' && undoStatusOf(ctx.store.rawDb, intent, ctx.nowMs()).phase !== 'elapsed') {
      txRefusalReason = 'undo_window_active'
      return false
    }
    if (!finalPermit()) { txRefusalReason = 'session_not_allowed'; return false }
    return true
  }

  const at = ctx.nowMs()
  let claim: { claimed: boolean; intent: OutboundIntentRecord }
  try {
    claim = ctx.store.claimSubmission(intent, bindingOf(intent), op, at, atomicFinalGuard, false)
  } catch (error) {
    if (txRefusalReason) {
      return txRefusalReason === 'undo_window_active'
        ? { executed: false, intent, reason: txRefusalReason }
        : refuse(txRefusalReason)
    }
    throw error
  }
  if (!claim.claimed) return { executed: false, reason: 'not_auto_draft', intent: claim.intent }
  ctx.breaker.recordAutoSend(owner, at, target)
  const outcome = await dispatchSubmitted(ctx, claim.intent, {
    connector: ctx.autoSendConnector, opOverride: op, sendChannel: channel, checkedSourceWriter: writer,
    deliveryBlock: () => {
      const blocked = autoWriteBlock(ctx, intent, ctx.nowMs())
      if (blocked) return blocked
      if (ctx.store.isStopped(owner) || writer !== ctx.channelRouter?.getWriter(channel) || !finalPermit()) return 'session_not_allowed'
    },
  })
  if (outcome.state === 'draft' || outcome.revertedReason === 'matter_resolved') {
    return { executed: false, intent: outcome, reason: outcome.revertedReason }
  }
  if (outcome.state !== 'confirmed') ctx.breaker.recordFailure(owner, ctx.nowMs(), target)
  return { executed: true, intent: outcome }
}

export async function executeAutoSendFlow(
  ctx: GateContext,
  input: CreateDraftInput,
  { saved, transportPlan }: { saved: OutboundIntentRecord; transportPlan: SendTransportPlan },
): Promise<ExecuteAutoSendResult> {
  if (transportPlan.requiresHumanApproval || transportPlan.level !== 'silent_auto' || saved.state !== 'draft') {
    return { executed: false, intent: saved, transportPlan }
  }
  const result = await sessionPermits(ctx, saved, 'auto')
    ? await submitAuto(ctx, saved, input)
    : autoRefusal(ctx, saved, 'session_not_allowed')
  return {
    executed: result.executed, intent: result.intent,
    transportPlan: result.reason ? downgradePlanToManual(ctx, result.reason, 'silent_auto', transportPlan) : transportPlan,
  }
}

export async function tryExecuteAutoUndoFlow(
  ctx: GateContext,
  owner: string,
  key: string,
  opts: { windowMs?: number; maxWaitWithoutVisibleMs?: number } = {},
): Promise<ExecuteAutoUndoResult> {
  if (ctx.store.isStopped(owner)) {
    throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
  }
  const intent = ctx.store.getIntent(owner, key)
  if (!intent) {
    throw new OutboundError(404, 'not_found', 'Outbound intent not found')
  }
  if (intent.state !== 'draft' || intent.autonomy !== 'auto_undo') {
    return { executed: false, reason: 'not_auto_undo_draft', intent }
  }
  if (intent.sourceAuto && intent.sendChannel && ctx.sourceRecovering?.(intent.sendChannel)) {
    return { executed: false, reason: 'source_recovering', intent }
  }
  if (!await sessionPermits(ctx, intent, 'auto')) return autoRefusal(ctx, intent, 'session_not_allowed')
  const current = ctx.store.getIntent(owner, key)
  const status = undoStatusOf(ctx.store.rawDb, current, ctx.nowMs(), opts.windowMs)
  if (!current || status.phase === 'closed') {
    return { executed: false, reason: 'not_auto_undo_draft', intent: current ?? intent }
  }
  const block = autoPolicyBlock(ctx, current)
  if (block) return autoRefusal(ctx, current, block)
  switch (status.phase) {
    case 'waiting':
      if (!current.sourceAuto && ctx.nowMs() - current.createdAt >= (opts.maxWaitWithoutVisibleMs ?? AUTO_UNDO_WINDOW_MS)) {
        return autoRefusal(ctx, current, 'visibility_window_missed_fallback_ask')
      }
      return { executed: false, reason: 'awaiting_visible_at', remainingMs: status.remainingMs, intent: current }
    case 'counting':
      return { executed: false, reason: 'undo_window_active', remainingMs: status.remainingMs, intent: current }
    case 'elapsed':
      return submitAuto(ctx, current)
  }
}

/**
 * After a settings change: holds at ask every pending automatic send the settings no longer allow. Never
 * sends and reads no source. A card whose hold fails is reported; it still cannot send, because sending
 * rechecks the settings.
 */
export async function recheckAutoUndoFlow(ctx: GateContext, owner: string): Promise<AutoUndoRecheck> {
  const result: AutoUndoRecheck = { held: [], failed: [] }
  if (ctx.store.isStopped(owner)) return result
  for (const intent of ctx.store.listIntents(owner, { state: 'draft' })) {
    if (intent.autonomy !== 'auto_undo') continue
    try {
      const reason = autoPolicyBlock(ctx, intent)
        ?? (await sessionPermits(ctx, intent, 'settings') ? undefined : 'settings_changed')
      if (!reason) continue
      ctx.store.downgradeToAsk(owner, intent.idempotencyKey, reason, ctx.nowMs())
      result.held.push(intent.idempotencyKey)
    } catch (error) {
      result.failed.push({ id: intent.idempotencyKey, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return result
}

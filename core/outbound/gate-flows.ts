import type { OutboundOp } from '../domain.ts'
import { learnStyleFromCorrection } from '../knowledge/curator/style-learner.ts'
import {
  buildScopeChain,
  defaultAutoChannel,
  defaultManualChannel,
  dispatchSubmitted,
  downgradePlanToManual,
  evaluateAutoSendAntiPingPong,
  isChatDelivery,
  isKnowledgeStale,
  isLinkedDraftStale,
  recordApproveSignals,
  recordOutcome,
  reconcileSubmitted,
  type GateContext,
} from './gate-helpers.ts'
import type {
  ApprovalInput,
  CreateDraftInput,
  ExecuteAuto60sResult,
  ExecuteAutoSendResult,
  RecoveryReport,
  SnapshotProvider,
} from './gate-types.ts'
import {
  bindingOf,
  bindingsMatch,
  evaluateRedLines,
  extractOpText,
  normalizeBinding,
  OutboundError,
  type ApprovalBinding,
  type OutboundIntentRecord,
} from './intents.ts'
import {
  applyAiCloneSuffixToOp,
  AUTO_60S_WINDOW_MS,
  DEFAULT_RISK_AUTO_MIN_JITTER_MS,
  type SendTransportPlan,
} from './send-mode.ts'

async function applySubmitHook(
  ctx: GateContext,
  intent: OutboundIntentRecord,
  op: OutboundOp,
  opts: { acknowledgedRedLines?: boolean; disclosureScope?: readonly string[] } = {},
): Promise<{ op: OutboundOp; redacted?: boolean; blocked?: undefined } | { blocked: string; status: 403 | 409 }> {
  if (!ctx.hookBus) return { op }
  const text = extractOpText(op)
  const decision = await ctx.hookBus.emitBeforeOutboundSubmit({
    owner: intent.owner,
    target: intent.target,
    targetKind: intent.targetKind,
    text,
    sourceRef: intent.sourceRef,
    actionKind: intent.actionKind,
    intent,
  })
  if (decision.blocked) return { blocked: decision.reason ?? 'blocked_by_hook', status: 403 }
  if (decision.text !== text && op.kind === 'action') {
    return { blocked: 'Review changed action before submitting', status: 409 }
  }
  if (decision.text === text || (op.kind !== 'send' && op.kind !== 'reply' && op.kind !== 'edit')) return { op }

  const disclosure = opts.disclosureScope
    ? ctx.policyGate?.checkDisclosureRules(intent.owner, decision.text, opts.disclosureScope)
    : undefined
  if (disclosure?.blocked) return { blocked: 'disclosure_rule_blocked', status: 403 }
  const rewrittenOp = { ...op, text: disclosure?.redacted ? disclosure.redactedText : decision.text }
  // Hooks can change text only. The draft records the first-contact decision made with its original history.
  const knownContact = !intent.redLines.some(hit => hit.code === 'first_contact')
  const hits = evaluateRedLines({
    ...intent,
    op: rewrittenOp,
    ownerHasSentToTarget: knownContact,
    ownerHasPostedInTarget: knownContact,
  })
  const unreviewed = hits.filter(hit => !opts.acknowledgedRedLines || !intent.redLines.some(reviewed =>
    reviewed.code === hit.code && hit.refs.every(ref => reviewed.refs.includes(ref))))
  if (unreviewed.length) {
    return { blocked: `Review rewritten draft before sending (${unreviewed.map(hit => hit.code).join(', ')})`, status: 409 }
  }
  return { op: rewrittenOp, redacted: disclosure?.redacted }
}

export async function executeAutoSendFlow(
  ctx: GateContext,
  input: CreateDraftInput,
  buildAndSaveDraft: (
    input: CreateDraftInput,
    options?: { allowNonOwnerWhenDowngraded?: boolean; extraRedLines?: readonly string[] },
  ) => { saved: OutboundIntentRecord, transportPlan: SendTransportPlan },
): Promise<ExecuteAutoSendResult> {
  if (ctx.store.isStopped(input.owner)) {
    throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
  }
  const { saved, transportPlan } = buildAndSaveDraft(input, { allowNonOwnerWhenDowngraded: true })
  if (transportPlan.requiresHumanApproval || transportPlan.effectiveSendMode !== 'auto-silent') {
    return { executed: false, intent: saved, transportPlan }
  }
  if (saved.state === 'confirmed' || saved.state === 'unknown' || saved.state === 'denied') {
    return { executed: false, intent: saved, transportPlan }
  }

  const at = ctx.nowMs()
  const breakerDecision = ctx.breaker.canAutoSend(saved.owner, saved.target, at)
  if (!breakerDecision.allowed) {
    return {
      executed: false,
      intent: saved,
      transportPlan: downgradePlanToManual(ctx, breakerDecision.reason, 'auto-silent', transportPlan),
    }
  }

  const antiPingPong = evaluateAutoSendAntiPingPong(ctx, {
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
      transportPlan: downgradePlanToManual(ctx, `anti_pingpong_${antiPingPong.reason}`, 'auto-silent', transportPlan),
    }
  }

  const rawJitter = Number.isFinite(transportPlan.jitterMs) ? Math.floor(transportPlan.jitterMs) : 0
  const isRiskChannel =
    ctx.channelRouter?.getChannelConfig(transportPlan.channel)?.isRiskChannel
    ?? transportPlan.banRiskWarning !== undefined
  const effectiveJitterMs = isRiskChannel
    ? Math.max(DEFAULT_RISK_AUTO_MIN_JITTER_MS, rawJitter)
    : Math.max(0, rawJitter)
  if (effectiveJitterMs > 0) {
    await ctx.sleep(effectiveJitterMs)
    if (ctx.store.isStopped(saved.owner)) {
      throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
    }
    const postSleepBreaker = ctx.breaker.canAutoSend(saved.owner, saved.target, ctx.nowMs())
    if (!postSleepBreaker.allowed) {
      return {
        executed: false,
        intent: saved,
        transportPlan: downgradePlanToManual(ctx, postSleepBreaker.reason, 'auto-silent', transportPlan),
      }
    }
  }

  const hooked = await applySubmitHook(ctx, saved, saved.op)
  if (hooked.blocked !== undefined) {
    return {
      executed: false,
      intent: saved,
      transportPlan: downgradePlanToManual(ctx, hooked.blocked, 'auto-silent', transportPlan),
    }
  }
  let opToSend = hooked.op

  if (ctx.policyGate) {
    const candidateText = extractOpText(opToSend)
    if (candidateText.length > 0) {
      const scopeChain = buildScopeChain({ target: saved.target, contactRef: saved.contactRef, category: saved.category, sendChannel: transportPlan.channel, scopeChain: input.scopeChain })
      const disclosure = ctx.policyGate.checkDisclosureRules(saved.owner, candidateText, scopeChain)
      if (disclosure.blocked) {
        const labels = disclosure.hits.filter(h => h.action === 'hard_block').map(h => h.label).join(', ')
        const deniedAt = ctx.nowMs()
        const denied = ctx.store.markRejectedExplicit(saved.owner, saved.idempotencyKey, deniedAt, `disclosure_rule_blocked:${labels}`)
        ctx.policyGate.recordLearningSignal({ owner: saved.owner, kind: 'draft_rejected_explicit', scopeKey: saved.contactRef ?? saved.target, payload: { idempotencyKey: saved.idempotencyKey, reason: 'disclosure_rule_blocked', labels }, nowMs: deniedAt })
        return { executed: false, intent: denied, transportPlan: downgradePlanToManual(ctx, `disclosure_rule_blocked:${labels}`, 'auto-silent', transportPlan) }
      }
      if (disclosure.redacted && (opToSend.kind === 'send' || opToSend.kind === 'reply' || opToSend.kind === 'edit')) {
        opToSend = { ...opToSend, text: disclosure.redactedText }
      }
    }
  }

  if (ctx.channelRouter?.hasWriter(transportPlan.channel)) {
    const channelRedline = await ctx.channelRouter.checkRedlines(saved, {
      opOverride: opToSend,
      channelOverride: transportPlan.channel,
    })
    if (channelRedline?.blocked || (channelRedline && channelRedline.redLines.length > 0)) {
      return {
        executed: false,
        intent: saved,
        transportPlan: downgradePlanToManual(
          ctx,
          channelRedline.reason ?? 'blocked_by_channel_redline',
          'auto-silent',
          transportPlan,
        ),
      }
    }
  }

  const sendAt = ctx.nowMs()
  const expected: ApprovalBinding = {
    draftRevision: saved.draftRevision,
    knowledgeRevisions: saved.knowledgeRevisions,
    audience: saved.audience,
    grantVersion: saved.grantVersion,
  }
  ctx.store.markApproved(saved.owner, saved.idempotencyKey, expected, sendAt, false)
  ctx.breaker.recordAutoSend(saved.owner, sendAt, saved.target)
  const submitted = ctx.store.markSubmitted(saved.owner, saved.idempotencyKey, ctx.nowMs())
  const suffixedOp = transportPlan.appendAiCloneSuffix ? applyAiCloneSuffixToOp(opToSend) : opToSend
  const outcome = await dispatchSubmitted(ctx, submitted, {
    connector: ctx.autoSendConnector,
    opOverride: suffixedOp,
    sendChannel: transportPlan.channel,
  })
  if (outcome.state !== 'confirmed') {
    ctx.breaker.recordFailure(saved.owner, ctx.nowMs(), saved.target)
  }
  return { executed: true, intent: outcome, transportPlan }
}

export async function runApproveAndSubmitFlow(
  ctx: GateContext,
  owner: string,
  key: string,
  approval: ApprovalInput,
): Promise<OutboundIntentRecord> {
  if (ctx.store.isStopped(owner)) {
    throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
  }
  const existing = ctx.store.getIntent(owner, key)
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
    const reconciled = await reconcileSubmitted(ctx, existing)
    return recordOutcome(ctx, owner, existing.idempotencyKey, reconciled)
  }

  const expected = normalizeBinding({
    draftRevision: approval.draftRevision,
    knowledgeRevisions: approval.knowledgeRevisions,
    audience: approval.audience,
    grantVersion: approval.grantVersion,
  })

  const now = ctx.nowMs()
  let stale = !bindingsMatch(bindingOf(existing), expected) || isLinkedDraftStale(ctx, existing, expected.draftRevision, now)
  if (!stale && existing.contextScopeKey !== undefined && existing.contextRev !== undefined) {
    const liveRev = ctx.contextRevProvider ? ctx.contextRevProvider(owner, existing.contextScopeKey) : existing.contextRev
    if (liveRev !== existing.contextRev) {
      stale = true
    } else if (approval.expectedContextRev !== undefined && approval.expectedContextRev !== liveRev) {
      stale = true
    }
  } else if (!stale && approval.expectedContextRev !== undefined && existing.contextRev !== undefined && approval.expectedContextRev !== existing.contextRev) {
    stale = true
  }
  if (!stale && await isKnowledgeStale(ctx.knowledgeRevisionProvider, existing)) {
    stale = true
  }
  if (!stale && ctx.snapshotProvider) {
    const live = await ctx.snapshotProvider(existing)
    if (live === null || !bindingsMatch(live, expected)) {
      stale = true
    }
  }
  if (stale) {
    if (existing.state === 'approved') {
      ctx.store.revertToDraft(owner, key, 'stale_approval', ctx.nowMs())
    }
    throw new OutboundError(409, 'stale_approval', 'Approval binding is stale; review before sending')
  }
  if (ctx.store.isStopped(owner)) {
    throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
  }
  if (existing.redLines.length > 0 && approval.acknowledgedRedLines !== true) {
    throw new OutboundError(409, 'conflict', 'Confirm triggered red lines before sending')
  }

  const currentText = extractOpText(existing.op)
  let opOverride: OutboundOp | undefined
  let disclosureRedacted = false
  if (ctx.policyGate && currentText.length > 0) {
    const scopeChain = buildScopeChain({
      target: existing.target,
      contactRef: existing.contactRef,
      category: existing.category,
      sendChannel: existing.sendChannel,
    })
    const disclosure = ctx.policyGate.checkDisclosureRules(owner, currentText, scopeChain)
    if (disclosure.blocked) {
      const labels = disclosure.hits.filter(h => h.action === 'hard_block').map(h => h.label).join(', ')
      throw new OutboundError(403, 'conflict', `Blocked by disclosure_rules (${labels})`)
    }
    if (disclosure.redacted && existing.op.kind === 'action') {
      throw new OutboundError(403, 'conflict', 'Review redacted action before submitting')
    }
    if (disclosure.redacted && (existing.op.kind === 'send' || existing.op.kind === 'reply' || existing.op.kind === 'edit')) {
      opOverride = { ...existing.op, text: disclosure.redactedText }
      disclosureRedacted = true
    }
  }

  const hooked = await applySubmitHook(ctx, existing, opOverride ?? existing.op, {
    acknowledgedRedLines: approval.acknowledgedRedLines,
    disclosureScope: buildScopeChain(existing),
  })
  if (hooked.blocked !== undefined) throw new OutboundError(hooked.status, 'conflict', hooked.blocked)
  opOverride = hooked.op
  disclosureRedacted ||= hooked.redacted === true

  const actualChannel = existing.sendChannel ?? existing.actionIntent?.channel ?? defaultManualChannel(ctx)
  if (ctx.channelRouter?.hasWriter(actualChannel)) {
    const channelRedline = await ctx.channelRouter.checkRedlines(existing, {
      ...(opOverride !== undefined ? { opOverride } : {}),
      channelOverride: actualChannel,
    })
    if (channelRedline?.blocked) {
      throw new OutboundError(409, 'conflict', channelRedline.reason ?? 'Blocked by channel writer redlineCheck')
    }
    if (channelRedline && channelRedline.redLines.length > 0 && approval.acknowledgedRedLines !== true) {
      throw new OutboundError(409, 'conflict', channelRedline.reason ?? 'Confirm triggered channel red lines before sending')
    }
  }

  const approvedAt = ctx.nowMs()
  ctx.store.markApproved(owner, key, expected, approvedAt, approval.acknowledgedRedLines)
  const chat = isChatDelivery(ctx, existing)
  if (chat) ctx.breaker.recordHumanIntervention(owner, approvedAt, existing.target)

  const submitted = ctx.store.markSubmitted(owner, key, ctx.nowMs())
  const outcome = await dispatchSubmitted(ctx, submitted, {
    sendChannel: actualChannel,
    ...(opOverride !== undefined ? { opOverride } : {}),
  })

  if (!chat) return outcome
  const wasEdited =
    (existing.originalBody !== undefined && currentText !== existing.originalBody)
    || approval.edited === true
  const scopeKey = existing.contextScopeKey ?? existing.contactRef ?? existing.target
  if (wasEdited && (ctx.styleMemfs || ctx.stylePlaybookPath)) {
    learnStyleFromCorrection({
      history: ctx.styleLearningHistory,
      owner, kind: 'draft_edited', scopeKey, originalText: existing.originalBody ?? null,
      editedText: currentText, memfs: ctx.styleMemfs, playbookPath: ctx.stylePlaybookPath, nowMs: approvedAt,
    })
  }
  recordApproveSignals(ctx, owner, existing, currentText, approval, disclosureRedacted, approvedAt)
  return outcome
}

export async function tryExecuteAuto60sFlow(
  ctx: GateContext,
  owner: string,
  key: string,
  opts: { windowMs?: number; maxWaitWithoutVisibleMs?: number } = {},
): Promise<ExecuteAuto60sResult> {
  if (ctx.store.isStopped(owner)) {
    throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
  }
  const intent = ctx.store.getIntent(owner, key)
  if (!intent) {
    throw new OutboundError(404, 'not_found', 'Outbound intent not found')
  }
  if (intent.state !== 'draft' || intent.sendMode !== 'auto-60s') {
    return { executed: false, reason: 'not_auto_60s_draft', intent }
  }

  const now = ctx.nowMs()
  const windowMs = opts.windowMs ?? AUTO_60S_WINDOW_MS
  const maxWaitWithoutVisibleMs = opts.maxWaitWithoutVisibleMs ?? AUTO_60S_WINDOW_MS
  const scopeChain = buildScopeChain({
    target: intent.target,
    contactRef: intent.contactRef,
    category: intent.category,
    sendChannel: intent.sendChannel,
  })
  const allowAuto60s = ctx.policyGate?.resolveDials(owner, scopeChain).allowAuto60s.value ?? false
  if (!allowAuto60s) {
    const downgraded = ctx.store.downgradeSendModeToDefault(owner, key, 'auto_60s_disabled', now)
    return { executed: false, reason: 'auto_60s_disabled', intent: downgraded }
  }
  if (intent.redLines.length > 0) {
    const downgraded = ctx.store.downgradeSendModeToDefault(owner, key, 'red_line_requires_owner_confirmation', now)
    return { executed: false, reason: 'red_line_requires_owner_confirmation', intent: downgraded }
  }
  if (isLinkedDraftStale(ctx, intent, intent.draftRevision, now) || await isKnowledgeStale(ctx.knowledgeRevisionProvider, intent)) {
    const downgraded = ctx.store.downgradeSendModeToDefault(owner, key, 'stale_knowledge', now)
    return { executed: false, reason: 'stale_knowledge', intent: downgraded }
  }

  if (intent.visibleAt == null) {
    if (now - intent.createdAt >= maxWaitWithoutVisibleMs) {
      const downgraded = ctx.store.downgradeSendModeToDefault(owner, key, 'visibility_window_missed_fallback_default', now)
      return { executed: false, reason: 'visibility_window_missed_fallback_default', intent: downgraded }
    }
    return { executed: false, reason: 'awaiting_visible_at', intent }
  }

  const elapsedVisible = now - intent.visibleAt
  if (elapsedVisible < windowMs) {
    return { executed: false, reason: 'undo_window_active', remainingMs: windowMs - elapsedVisible, intent }
  }

  const breakerDecision = ctx.breaker.canAutoSend(owner, intent.target, now)
  if (!breakerDecision.allowed) {
    const downgraded = ctx.store.downgradeSendModeToDefault(owner, key, breakerDecision.reason, now)
    return { executed: false, reason: breakerDecision.reason, intent: downgraded }
  }

  const rawText = extractOpText(intent.op)
  let baseOp = intent.op
  if (ctx.policyGate && rawText.length > 0) {
    const disclosure = ctx.policyGate.checkDisclosureRules(owner, rawText, scopeChain)
    if (disclosure.blocked) {
      const downgraded = ctx.store.downgradeSendModeToDefault(owner, key, 'disclosure_rule_blocked', now)
      return { executed: false, reason: 'disclosure_rule_blocked', intent: downgraded }
    }
    if (disclosure.redacted && (baseOp.kind === 'send' || baseOp.kind === 'reply' || baseOp.kind === 'edit')) {
      baseOp = { ...baseOp, text: disclosure.redactedText }
    }
  }

  const hooked = await applySubmitHook(ctx, intent, baseOp, { disclosureScope: scopeChain })
  if (hooked.blocked !== undefined) {
    const downgraded = ctx.store.downgradeSendModeToDefault(owner, key, hooked.blocked, now)
    return { executed: false, reason: hooked.blocked, intent: downgraded }
  }
  baseOp = hooked.op

  const autoChannel = intent.sendChannel ?? defaultAutoChannel(ctx)
  if (ctx.channelRouter?.hasWriter(autoChannel)) {
    const channelRedline = await ctx.channelRouter.checkRedlines(intent, {
      opOverride: baseOp,
      channelOverride: autoChannel,
    })
    if (channelRedline?.blocked || (channelRedline && channelRedline.redLines.length > 0)) {
      const reason = channelRedline.reason ?? 'blocked_by_channel_redline'
      const downgraded = ctx.store.downgradeSendModeToDefault(owner, key, reason, now)
      return { executed: false, reason, intent: downgraded }
    }
  }

  const expected: ApprovalBinding = {
    draftRevision: intent.draftRevision,
    knowledgeRevisions: intent.knowledgeRevisions,
    audience: intent.audience,
    grantVersion: intent.grantVersion,
  }
  ctx.store.markApproved(owner, key, expected, now, false)
  ctx.breaker.recordAutoSend(owner, now, intent.target)
  const submitted = ctx.store.markSubmitted(owner, key, ctx.nowMs())
  const suffixedOp = applyAiCloneSuffixToOp(baseOp)
  const outcome = await dispatchSubmitted(ctx, submitted, {
    connector: ctx.autoSendConnector,
    opOverride: suffixedOp,
    sendChannel: intent.sendChannel ?? defaultAutoChannel(ctx),
  })
  if (outcome.state !== 'confirmed') {
    ctx.breaker.recordFailure(owner, ctx.nowMs(), intent.target)
  }
  return { executed: true, intent: outcome }
}

export async function recoverOnStartupFlow(
  ctx: GateContext,
  owner: string,
  deps?: { currentSnapshot?: SnapshotProvider },
): Promise<RecoveryReport> {
  const report: RecoveryReport = { reconciled: [], submitted: [], reverted: [], paused: [] }

  for (const intent of ctx.store.listIntents(owner, { state: 'submitted' })) {
    const isAutoChannel =
      intent.sendMode === 'auto-silent'
      || intent.sendMode === 'auto-60s'
      || (intent.sendChannel !== undefined && (
        intent.sendChannel === defaultAutoChannel(ctx)
        || intent.sendChannel === ctx.channelRouter?.getDefaults().riskAutoChannel
      ))
    const conn = isAutoChannel ? ctx.autoSendConnector : ctx.connector
    const result = await reconcileSubmitted(ctx, intent, conn)
    report.reconciled.push(recordOutcome(ctx, owner, intent.idempotencyKey, result))
  }

  const resolver = deps?.currentSnapshot ?? ctx.snapshotProvider
  for (const intent of ctx.store.listIntents(owner, { state: 'approved' })) {
    if (ctx.store.isStopped(owner)) {
      report.paused.push(intent)
      continue
    }
    const now = ctx.nowMs()
    if (intent.approvedAt === null || now < intent.approvedAt || now - intent.approvedAt > ctx.approvalTtlMs) {
      report.reverted.push(ctx.store.revertToDraft(owner, intent.idempotencyKey, 'approval_expired', now))
      continue
    }
    if (intent.redLines.length > 0 && intent.acknowledgedRedLines !== true) {
      report.reverted.push(ctx.store.revertToDraft(owner, intent.idempotencyKey, 'red_lines_unacknowledged', now))
      continue
    }
    let dependencyChanged = isLinkedDraftStale(ctx, intent, intent.draftRevision, now)
    if (!dependencyChanged && intent.contextScopeKey !== undefined && intent.contextRev !== undefined && ctx.contextRevProvider) {
      if (ctx.contextRevProvider(owner, intent.contextScopeKey) !== intent.contextRev) {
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
      report.reverted.push(ctx.store.revertToDraft(owner, intent.idempotencyKey, 'dependency_changed', ctx.nowMs()))
      continue
    }
    if (ctx.store.isStopped(owner)) {
      report.paused.push(intent)
      continue
    }
    const submitted = ctx.store.markSubmitted(owner, intent.idempotencyKey, ctx.nowMs())
    report.submitted.push(await dispatchSubmitted(ctx, submitted))
  }

  return report
}

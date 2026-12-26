import { type ExtensibleSendChannel, type Ref, streamSchema, type OutboundOp } from '../domain.ts'
import { type AutonomyLevel, isAutoLevel } from '../policy/autonomy.ts'
import type { ScopeKey } from '../policy/gate.ts'
import { type OutboundIntentRecord, OutboundError } from './intent-types.ts'
import type { SendTransportPlan } from './send-plan.ts'
import { isMemoryPausedInDb } from '../knowledge/claims-store/read.ts'
import { showAiLabel } from '../sessions/state.ts'
import type { ChannelWriter } from '../pack-ports.ts'
import { writeResultSchema, type WriteResult } from '../ports.ts'
import type { OutboundRuntimeDefaults } from './settings.ts'
import {
  isSourceIntent,
  evaluateRedLines,
  extractOpText,
  bindingOf,
  bindingsMatch,
  normalizeBinding,
} from './intent-policy.ts'
import { logOutcome } from './outcome-log.ts'
import { undoStatusOf } from './undo.ts'
import type {
  OutboundConnector,
  SnapshotProvider,
  KnowledgeRevisionProvider,
  SessionPermit,
  SessionCheck,
  ApprovalInput,
  RecoveryReport,
  GateContext,
} from './gate.ts'

/** An explicit observe-only start is a lock; an observing default yields to the owner's saved choice. */
export function runtimeDefaults(ctx: Pick<GateContext, 'observeOnly' | 'observeByDefault' | 'breaker'>): OutboundRuntimeDefaults {
  return {
    defaultLiveWrites: !ctx.observeOnly && !ctx.observeByDefault,
    observeLocked: ctx.observeOnly === true,
    ...(ctx.breaker ? ctx.breaker.defaultThresholds : {}),
  }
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

export async function applySubmitHook(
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

export async function sessionPermits(ctx: GateContext, intent: OutboundIntentRecord, mode: SessionCheck): Promise<SessionPermit> {
  if (!isSourceIntent(intent)) return () => true
  if (!ctx.sessionAllowed || !intent.sendChannel?.startsWith('source.') || !intent.grantVersion.startsWith('source:')
      || !ctx.channelRouter?.hasWriter(intent.sendChannel) || intent.autonomy === 'observe'
      || (mode !== 'approve' && !intent.sourceAuto)) return false
  try {
    const permit = await ctx.sessionAllowed(intent, mode)
    return typeof permit === 'function' ? permit : false
  } catch {
    return false
  }
}

/**
 * Blocker #5 & #6 fix: Checks canonical `matter_id`, `legacy_id`, AND `entity_refs_json` per selector:
 * - Blocks if ANY bound matter is terminal (`matter_resolved`)
 * - Blocks if ANY single selector matches >1 active matter (`ambiguous_matter_binding`)
 * - Blocks if an explicitly bound `intent.matterId` no longer exists (`matter_missing`)
 */
export function boundMatterBlockReason(ctx: GateContext, intent: OutboundIntentRecord): string | undefined {
  const matterIds = [...new Set([
    intent.matterId,
    intent.sourceReply?.task?.item,
    intent.sourceReply?.followUp?.matterId,
    intent.sourceReply?.followUp?.item,
  ].filter((id): id is string => typeof id === 'string' && id.length > 0))]
  if (!matterIds.length) return undefined
  if (!ctx.store.rawDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matters'").get()) {
    return intent.matterId ? 'matter_missing' : undefined
  }
  const stmt = ctx.store.rawDb.prepare(`
    SELECT DISTINCT matter_id, status FROM matters
    WHERE owner = ? AND (
      matter_id = ?
      OR legacy_id = ?
      OR EXISTS (SELECT 1 FROM json_each(entity_refs_json) WHERE value = ?)
    )
  `)
  for (const refId of matterIds) {
    const rows = stmt.all(intent.owner, refId, refId, refId) as Array<{ matter_id: string; status: string }>
    if (rows.length === 0) {
      if (refId === intent.matterId) return 'matter_missing'
      continue
    }
    if (rows.some(r => r.status === 'resolved' || r.status === 'cancelled' || r.status === 'ignored')) {
      return 'matter_resolved'
    }
    if (new Set(rows.map(r => String(r.matter_id))).size > 1) {
      return 'ambiguous_matter_binding'
    }
  }
  return undefined
}

export async function runApproveAndSubmitFlow(
  ctx: GateContext,
  owner: string,
  key: string,
  approval: ApprovalInput,
  local = false,
): Promise<OutboundIntentRecord> {
  if (ctx.store.isStopped(owner)) {
    throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
  }
  const runtimeMode = ctx.store.getRuntimeMode(owner, runtimeDefaults(ctx))
  if (!runtimeMode.liveWrites && !local) {
    throw new OutboundError(423, 'stopped', 'Outbound is in observe mode; switch to live mode to send')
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
  // An approval can arrive before the startup sweep. Only an abandoned claim needs a read-back.
  if (existing.state === 'submitted') {
    if (ctx.sending.has(key)) return existing
    return settleOpenSend(ctx, existing, await askOutcome(ctx, existing))
  }

  if (existing.sourceAuto && existing.autonomy === 'auto_undo' &&
      undoStatusOf(ctx.store.rawDb, existing, ctx.nowMs()).phase !== 'elapsed') {
    throw new OutboundError(409, 'conflict', 'The undo window has not elapsed')
  }
  if (!await sessionPermits(ctx, existing, 'approve')) {
    throw new OutboundError(403, 'invalid_state', 'Session delivery unavailable')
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
  const scopeChain = buildScopeChain(existing)
  let opOverride: OutboundOp | undefined
  let disclosureRedacted = false
  if (ctx.policyGate && currentText.length > 0) {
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
    disclosureScope: scopeChain,
  })
  if (hooked.blocked !== undefined) throw new OutboundError(hooked.status, 'conflict', hooked.blocked)
  opOverride = hooked.op
  disclosureRedacted ||= hooked.redacted === true

  const actualChannel = existing.sendChannel ?? existing.actionIntent?.channel ?? defaultManualChannel(ctx)
  const writer = ctx.channelRouter?.getWriter(actualChannel)
  if (writer && ctx.channelRouter) {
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

  const permit = await sessionPermits(ctx, existing, 'approve')
  if (!permit || writer !== ctx.channelRouter?.getWriter(actualChannel)) {
    throw new OutboundError(403, 'invalid_state', 'Session delivery unavailable')
  }
  if (isSourceIntent(existing)) {
    const latest = ctx.policyGate?.checkDisclosureRules(owner, extractOpText(opOverride), scopeChain)
    if (latest?.blocked || (latest?.redacted && !disclosureRedacted)) {
      throw new OutboundError(409, 'conflict', 'Review updated disclosure rules before sending')
    }
  }
  const approvedAt = ctx.nowMs()
  // Blocker #6 fix: Re-verify `isStopped`, `liveWrites`, writer identity & session permit INSIDE `claimSubmission`!
  const manualGuard = (): boolean => {
    if (ctx.store.isStopped(owner)) throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
    const liveMode = ctx.store.getRuntimeMode(owner, runtimeDefaults(ctx))
    if (!liveMode.liveWrites && !local) {
      throw new OutboundError(423, 'stopped', 'Outbound is in observe mode; switch to live mode to send')
    }
    if (writer !== ctx.channelRouter?.getWriter(actualChannel)) return false
    return !boundMatterBlockReason(ctx, existing) && permit() === true
  }
  const claim = ctx.store.claimSubmission(existing, expected, opOverride, approvedAt, manualGuard, approval.acknowledgedRedLines)
  if (!claim.claimed) return claim.intent
  const chat = isChatDelivery(ctx, existing)
  if (chat) ctx.breaker.recordHumanIntervention(owner, approvedAt, existing.target)

  const outcome = await dispatchSubmitted(ctx, claim.intent, {
    sendChannel: actualChannel, opOverride, checkedSourceWriter: writer,
    deliveryBlock: () => boundMatterBlockReason(ctx, existing)
      ?? (existing.sourceReply?.task && !permit() ? 'session_not_allowed' : undefined),
  })

  if (!chat || outcome.state !== 'confirmed' || outcome.revertedReason === 'matter_resolved') return outcome
  try {
    const replaces = existing.sourceReply?.replaces
    if (existing.sourceRef.startsWith('["session",') && !replaces) return outcome
    const prior = replaces && ctx.store.getIntent(owner, replaces.id)
    const original = prior ? extractOpText(prior.op) : existing.originalBody
    const edited = approval.edited === true || existing.draftRevision > 1 || (original !== undefined && currentText !== original)
    logOutcome(ctx.store.rawDb, edited ? 'edit' : 'adoption', outcome, approvedAt)
    recordApproveSignals(ctx, owner, existing, currentText, edited, original, approval, disclosureRedacted, approvedAt)
  } catch {
    console.error('Could not record feedback for a confirmed message')
  }
  return outcome
}

export async function recoverOnStartupFlow(
  ctx: GateContext,
  owner: string,
  deps?: { currentSnapshot?: SnapshotProvider },
): Promise<RecoveryReport> {
  const report: RecoveryReport = { reconciled: [], submitted: [], reverted: [], paused: [] }

  for (const intent of ctx.store.listIntents(owner, { state: 'submitted' })) {
    if (ctx.sending.has(intent.idempotencyKey)) continue
    report.reconciled.push(settleOpenSend(ctx, intent, await askOutcome(ctx, intent)))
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
    if (isSourceIntent(intent)) {
      // Older versions persisted approval separately. Restore the draft and repeat the live checks.
      const draft = ctx.store.revertToDraft(owner, intent.idempotencyKey, 'recheck_source', ctx.nowMs())
      if (draft.autonomy && isAutoLevel(draft.autonomy)) {
        report.reverted.push(draft)
      } else if (await sessionPermits(ctx, draft, 'approve')) {
        report.submitted.push(await runApproveAndSubmitFlow(ctx, owner, intent.idempotencyKey, {
          ...bindingOf(draft), acknowledgedRedLines: intent.acknowledgedRedLines,
        }))
      } else report.reverted.push(draft)
      continue
    }
    const submitted = ctx.store.markSubmitted(owner, intent.idempotencyKey, ctx.nowMs())
    report.submitted.push(await dispatchSubmitted(ctx, submitted))
  }

  return report
}

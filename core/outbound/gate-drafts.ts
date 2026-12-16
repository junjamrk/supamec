import { isDeepStrictEqual } from 'node:util'
import {
  actionIntentSchema,
  domainActionIntentSchema,
  domainActionIntentToActionIntent,
  opSchema,
  entityRefSchema,
} from '../domain.ts'
import { deriveActionOp, parseOutboundTarget } from './intent-policy.ts'
import type { OutboundDriftWarning } from '../pack-ports.ts'
import { scanOutboundDrift } from './drift-guard.ts'
import { undisclosableSources } from './audience-grants.ts'
import { capPlanByAutonomy } from './autonomy-cap.ts'
import { outboundAutonomyAction, outboundAutonomyAudience } from '../policy/autonomy.ts'
import {
  buildScopeChain,
  draftBodyForOp,
  resolveDraftPlanInternal,
  validateParticipants,
  type GateContext,
} from './gate-helpers.ts'
import type { CreateDraftInput } from './gate-types.ts'
import {
  actionKindFromDomainIntent,
  computeIntentIdempotencyKey,
  deriveOpFromDomainIntent,
  evaluateGroupAudience,
  evaluateRedLines,
  extractDomainIntentText,
  extractOpText,
  OutboundError,
  type OutboundIntentRecord,
  type ProvenanceItem,
} from './intents.ts'
import { applyAiCloneSuffix, type SendTransportPlan } from './send-plan.ts'
import { isAutoLevel } from '../policy/autonomy.ts'

export function parseDraftOperation(input: CreateDraftInput) {
  const supplied = input.actionIntent && actionIntentSchema.parse(input.actionIntent)
  const domain = input.domainIntent ? domainActionIntentSchema.parse(input.domainIntent) : supplied?.domainIntent
  if (domain && supplied && (domain.channel !== supplied.channel || domain.target !== supplied.target
      || (supplied.domainIntent && !isDeepStrictEqual(supplied.domainIntent, domain)))) {
    throw new OutboundError(400, 'invalid_state', 'Conflicting action and domain intent')
  }
  const action = supplied ? { ...supplied, ...(domain && { domainIntent: domain }) }
    : domain && domainActionIntentToActionIntent(domain)
  const channel = input.sendChannel ?? action?.channel ?? domain?.channel
  const entity = entityRefSchema.safeParse(input.target).success
  const targetKind = entity ? 'entity' : input.targetKind ?? 'unknown'
  if (!entity && targetKind === 'entity') throw new OutboundError(400, 'invalid_state', 'Expected entity target')
  const op = input.op !== undefined ? opSchema.safeParse(input.op).data
    : domain?.kind === 'im.message' ? deriveOpFromDomainIntent(domain)
    : action && !action.op && !['im.message', 'send', 'reply'].includes(action.kind) ? deriveActionOp(action) : undefined
  if (!op || (op.kind === 'action' && channel !== action?.channel)) {
    throw new OutboundError(400, 'invalid_state', 'Unsupported outbound operation or channel')
  }
  const target = parseOutboundTarget(input.target, op)
  const inferredKind = domain ? actionKindFromDomainIntent(domain) : op.kind === 'action' ? 'business_write' : undefined
  const actionKind = input.actionKind && input.actionKind !== 'message' ? input.actionKind : inferredKind ?? input.actionKind
  return { domain, action, channel, target, targetKind, op, actionKind }
}

export function buildAndSaveDraftFlow(
  ctx: GateContext,
  input: CreateDraftInput,
  options: { allowNonOwnerWhenDowngraded?: boolean; extraRedLines?: readonly string[] } = {},
): { saved: OutboundIntentRecord, transportPlan: SendTransportPlan, driftWarning?: OutboundDriftWarning } {
  const { domain: parsedDomainIntent, action: parsedActionIntent, channel: requestedChannel,
    target, targetKind, op, actionKind: effectiveActionKind } = parseDraftOperation(input)
  const scopeChain = buildScopeChain({
    target: input.target,
    contactRef: input.contactRef ?? input.target,
    category: input.category ?? 'general',
    sendChannel: requestedChannel,
    scopeChain: input.scopeChain,
  })
  const audience = validateParticipants(input.audience, 'audience')!
  const sourceMembers = validateParticipants(input.sourceMembers, 'sourceMembers')
  const externalMembers = validateParticipants(input.externalMembers, 'externalMembers')
  const draftRevision = input.draftRevision ?? 1
  const provenance: readonly ProvenanceItem[] =
    input.provenance && input.provenance.length > 0
      ? input.provenance
      : [{ kind: 'entity', ref: input.sourceRef || 'unknown', sensitivity: 'unknown' }]

  const idempotencyKey = computeIntentIdempotencyKey({
    owner: input.owner,
    sourceRef: input.sourceRef,
    target,
    op,
    draftRevision,
    resendIndex: 0,
  })

  const redLines = evaluateRedLines({
    target,
    targetKind,
    provenance,
    op,
    ...(parsedDomainIntent !== undefined ? { domainIntent: parsedDomainIntent } : {}),
    audience,
    ...(effectiveActionKind !== undefined ? { actionKind: effectiveActionKind } : {}),
    ...(input.ownerHasSentToTarget !== undefined ? { ownerHasSentToTarget: input.ownerHasSentToTarget } : {}),
    ...(input.ownerHasPostedInTarget !== undefined ? { ownerHasPostedInTarget: input.ownerHasPostedInTarget } : {}),
    ...(externalMembers !== undefined ? { externalMembers } : {}),
    ...(input.ownerTenant !== undefined ? { ownerTenant: input.ownerTenant } : {}),
    ...(input.hasMentionAll !== undefined ? { hasMentionAll: input.hasMentionAll } : {}),
  })
  const hiddenSources = undisclosableSources(ctx.store.hasV2Schema() ? ctx.store.rawDb : undefined, target, audience, provenance)
  if (hiddenSources.length && !redLines.some(r => r.code === 'sensitive_disclosure')) {
    redLines.push({ code: 'sensitive_disclosure', reason: 'Draft uses evidence from conversations this audience cannot see', refs: hiddenSources })
  }
  if (parsedActionIntent) {
    for (const code of parsedActionIntent.redLines) {
      if (!redLines.some(r => r.code === code)) {
        redLines.push({ code, reason: `ActionIntent declared red line ${code}`, refs: [parsedActionIntent.target] })
      }
    }
  }
  if (parsedDomainIntent) {
    for (const code of parsedDomainIntent.redLines) {
      if (!redLines.some(r => r.code === code)) {
        redLines.push({ code, reason: `DomainActionIntent declared red line ${code}`, refs: [parsedDomainIntent.target] })
      }
    }
  }
  if (options.extraRedLines) {
    for (const rawCode of options.extraRedLines) {
      const known = parsedActionIntent?.redLines.find(c => c === rawCode)
        ?? (['sensitive_disclosure', 'business_write', 'git_push_or_mr', 'first_contact', 'commitment', 'large_audience'].includes(rawCode)
          ? (rawCode as OutboundIntentRecord['redLines'][number]['code'])
          : undefined)
      if (known && !redLines.some(r => r.code === known)) {
        redLines.push({ code: known, reason: `ChannelWriter redline ${known}`, refs: [target] })
      }
    }
  }
  const at = ctx.nowMs()
  const planned = resolveDraftPlanInternal(ctx, {
    owner: input.owner,
    target,
    sourceRef: input.sourceRef,
    op,
    idempotencyKey,
    redLines,
    ...(input.contactRef !== undefined ? { contactRef: input.contactRef } : {}),
    ...(input.category !== undefined ? { category: input.category } : {}),
    ...(input.isChildSession !== undefined ? { isChildSession: input.isChildSession } : {}),
    ...(input.requestedLevel !== undefined ? { requestedLevel: input.requestedLevel } : {}),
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
  const { initiativeLevel } = planned
  const transportPlan = input.initiatedBy === 'owner' ? planned.plan : capPlanByAutonomy(ctx.policyGate, input.owner, planned.plan, {
    action: outboundAutonomyAction(op, targetKind, effectiveActionKind),
    audience: outboundAutonomyAudience({
      targetKind,
      ...(externalMembers !== undefined ? { externalMembers } : {}),
      ...(input.ownerHasSentToTarget !== undefined ? { ownerHasSentToTarget: input.ownerHasSentToTarget } : {}),
    }),
  }).plan

  // At `observe` the agent may notice but not prepare anything; the owner can still draft.
  const agentDraftAllowed =
    input.initiatedBy === 'agent'
    && initiativeLevel >= 2
    && transportPlan.level !== 'observe'
  if (
    input.initiatedBy !== 'owner'
    && !agentDraftAllowed
    && !isAutoLevel(transportPlan.level)
    && !options.allowNonOwnerWhenDowngraded
  ) {
    throw new OutboundError(403, 'p1_manual_only', 'P1 allows owner-initiated drafts only')
  }

  const contextScopeKey = input.contextScopeKey
  const contextRev =
    input.contextRev !== undefined
      ? input.contextRev
      : contextScopeKey !== undefined && ctx.contextRevProvider
        ? ctx.contextRevProvider(input.owner, contextScopeKey)
        : undefined
  const audienceWarnings = evaluateGroupAudience({
    targetKind,
    targetMembers: audience,
    ...(sourceMembers !== undefined ? { sourceMembers } : {}),
    ...(input.ownerTenant !== undefined ? { ownerTenant: input.ownerTenant } : {}),
    ...(externalMembers !== undefined ? { externalMembers } : {}),
  })

  const rawText = extractOpText(op)
  const effectiveText =
    rawText.length > 0 && transportPlan.appendAiCloneSuffix ? applyAiCloneSuffix(rawText) : undefined
  const v3 = ctx.store.hasV3Schema()
  const resolvedChannel = requestedChannel ?? transportPlan.channel
  const includeModeAndChannel =
    input.contactRef !== undefined
    || input.category !== undefined
    || input.requestedLevel !== undefined
    || requestedChannel !== undefined
    || isAutoLevel(transportPlan.level)

  const saved = ctx.store.saveDraftIntent(
    {
      owner: input.owner,
      idempotencyKey,
      project: input.project,
      sourceRef: input.sourceRef,
      ...(input.draftId !== undefined ? { draftId: input.draftId } : {}),
      draftRevision,
      resendIndex: 0,
      target,
      targetKind,
      op,
      knowledgeRevisions: input.knowledgeRevisions,
      audience,
      grantVersion: input.grantVersion === 'local-v1'
        ? ctx.channelRouter?.manualGrant(target) ?? input.grantVersion : input.grantVersion,
      provenance,
      redLines,
      audienceWarnings,
      ...(effectiveActionKind !== undefined ? { actionKind: effectiveActionKind } : {}),
      ...(contextScopeKey !== undefined ? { contextScopeKey } : {}),
      ...(contextRev !== undefined ? { contextRev } : {}),
      ...(input.contactRef !== undefined ? { contactRef: input.contactRef } : {}),
      ...(input.category !== undefined ? { category: input.category } : {}),
      ...(includeModeAndChannel
        ? { autonomy: transportPlan.level, sendChannel: resolvedChannel }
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
      ...(parsedDomainIntent !== undefined ? { domainIntent: parsedDomainIntent } : {}),
    },
    at,
  )

  if (ctx.drafts && saved.draftId !== undefined && draftRevision === 1) {
    if (!ctx.drafts.getAt(saved.owner, saved.draftId, at)) {
      ctx.drafts.recordManual(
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

  const scanText = rawText || extractDomainIntentText(parsedDomainIntent)
  const driftWarning = scanText.trim().length > 0
    ? scanOutboundDrift({
        db: ctx.store.rawDb,
        owner: input.owner,
        text: scanText,
        situationId: input.situationId ?? input.contextScopeKey,
        nowMs: at,
      })
    : undefined

  return { saved, transportPlan, ...(driftWarning ? { driftWarning } : {}) }
}

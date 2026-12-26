import { isDeepStrictEqual } from 'node:util'
import {
  actionIntentSchema,
  domainActionIntentSchema,
  domainActionIntentToActionIntent,
  opSchema,
  entityRefSchema,
  parseRef,
  redLineCodeSchema,
} from '../domain.ts'
import { deriveActionOp, isSourceIntent, parseOutboundTarget } from './intent-policy.ts'
import type { OutboundDriftWarning } from '../pack-ports.ts'
import { scanOutboundDrift } from './drift-guard.ts'
import { undisclosableSources } from './audience-grants.ts'
import {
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
} from './intent-policy.ts'
import { OutboundError, type OutboundIntentRecord, type ProvenanceItem } from './intent-types.ts'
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
  if (isSourceIntent({ ...input, sendChannel: channel }) && (
    !channel?.startsWith('source.') || !input.grantVersion.startsWith('source:') ||
    !input.project.startsWith('session/') || action || domain || (actionKind && actionKind !== 'message') ||
    (op.kind !== 'send' && op.kind !== 'reply') || (targetKind !== 'dm' && targetKind !== 'group')
  )) throw new OutboundError(400, 'invalid_state', 'Invalid source delivery')
  return { domain, action, channel, target, targetKind, op, actionKind }
}

export function prepareDraft(
  ctx: GateContext,
  input: CreateDraftInput,
  options: { extraRedLines?: readonly string[]; dryRun?: boolean; initiativeOverride?: number } = {},
) {
  const { domain: parsedDomainIntent, action: parsedActionIntent, channel: requestedChannel,
    target, targetKind, op, actionKind: effectiveActionKind } = parseDraftOperation(input)
  const source = requestedChannel?.startsWith('source.')
  const ownerTenant = input.ownerTenant ?? (source ? parseRef(target).tenant : undefined)
  const ownerHasPostedInTarget = input.ownerHasPostedInTarget ?? (source ? input.ownerHasSentToTarget : undefined)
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

  const inbound = []
  if (source && input.inboundText) {
    inbound.push({ id: input.inboundMessageId ?? input.sourceRef, text: input.inboundText }, ...input.inboundContext ?? [])
  }
  const redLines = evaluateRedLines({
    target,
    targetKind,
    provenance,
    op,
    text: input.outwardText,
    inbound,
    ...(parsedDomainIntent !== undefined ? { domainIntent: parsedDomainIntent } : {}),
    audience,
    ...(effectiveActionKind !== undefined ? { actionKind: effectiveActionKind } : {}),
    ...(input.ownerHasSentToTarget !== undefined ? { ownerHasSentToTarget: input.ownerHasSentToTarget } : {}),
    ownerHasPostedInTarget,
    ...(externalMembers !== undefined ? { externalMembers } : {}),
    ownerTenant,
    ...(input.hasMentionAll !== undefined ? { hasMentionAll: input.hasMentionAll } : {}),
  })
  if (source && input.inboundRisk && !redLines.some(hit => hit.code === input.inboundRisk)) {
    redLines.push({ code: input.inboundRisk, refs: [input.inboundMessageId ?? target], reason: '拟稿时发现需要本人核对的内容' })
  }
  if (input.sendChannel?.startsWith('source.') && targetKind === 'group' && audience.length < 2 &&
      !redLines.some(hit => hit.code === 'large_audience')) {
    redLines.push({ code: 'large_audience', reason: 'Group membership could not be verified', refs: [target] })
  }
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
      const known = redLineCodeSchema.safeParse(rawCode).data
      if (known && !redLines.some(r => r.code === known)) {
        redLines.push({ code: known, reason: `ChannelWriter redline ${known}`, refs: [target] })
      }
    }
  }
  const at = ctx.nowMs()
  const { plan: transportPlan, initiativeLevel, sourceAuto } = resolveDraftPlanInternal(ctx, {
    ...input, target, targetKind, op, actionKind: effectiveActionKind, sendChannel: requestedChannel,
    idempotencyKey, redLines, externalMembers, at, initiativeOverride: options.initiativeOverride,
  })
  return {
    target, targetKind, op, effectiveActionKind, parsedActionIntent, parsedDomainIntent, requestedChannel,
    audience, sourceMembers, ownerTenant, externalMembers, draftRevision, provenance, idempotencyKey, redLines,
    at, transportPlan, initiativeLevel, sourceAuto,
  }
}

export function buildAndSaveDraftFlow(
  ctx: GateContext,
  input: CreateDraftInput,
  options: { allowNonOwnerWhenDowngraded?: boolean; extraRedLines?: readonly string[] } = {},
): { saved: OutboundIntentRecord, transportPlan: SendTransportPlan, driftWarning?: OutboundDriftWarning } {
  const {
    target, targetKind, op, effectiveActionKind, parsedActionIntent, parsedDomainIntent, requestedChannel,
    audience, sourceMembers, ownerTenant, externalMembers, draftRevision, provenance, idempotencyKey, redLines,
    at, transportPlan, initiativeLevel, sourceAuto,
  } = prepareDraft(ctx, input, options)
  if (transportPlan.level === 'observe' && (input.initiatedBy !== 'owner' || requestedChannel?.startsWith('source.'))) {
    throw new OutboundError(403, 'p1_manual_only', 'Observation only')
  }
  const agentDraftAllowed =
    input.initiatedBy === 'agent'
    && initiativeLevel >= 2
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
    ownerTenant,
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
      ...(sourceAuto && isAutoLevel(transportPlan.level) ? { sourceAuto } : {}),
      ...(input.sourceReply && { sourceReply: input.sourceReply }),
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
      ...(input.matterId !== undefined ? { matterId: input.matterId } : {}),
      ...(input.drafterContextId !== undefined ? { drafterContextId: input.drafterContextId } : {}),
      ...(input.scopedFacts !== undefined ? { scopedFacts: input.scopedFacts } : {}),
      ...(() => {
        const evidence = [
          ...(input.inboundText
            ? [{
                itemId: input.inboundMessageId ?? sourceAuto?.inboundMessageId ?? input.sourceRef,
                sourceRef: target,
                text: input.inboundText,
                trusted: !input.untrustedInput,
              }]
            : []),
          ...(input.inboundContext ?? []).map(m => ({
            itemId: m.id,
            sourceRef: target,
            text: m.text,
            trusted: !input.untrustedInput,
          })),
        ]
        return evidence.length > 0 ? { reviewEvidence: evidence } : {}
      })(),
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

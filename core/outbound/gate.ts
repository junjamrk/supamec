import {
  type ActionIntent,
  type DomainActionIntent,
  type DomainActionIntentInput,
  type ExtensibleSendChannel,
  type Op,
  type Ref,
  participantRefSchema,
  type OutboundOp,
  actionIntentSchema,
  domainActionIntentSchema,
  domainActionIntentToActionIntent,
  opSchema,
  entityRefSchema,
  parseRef,
  redLineCodeSchema,
} from '../domain.ts'
import type { IndependentReviewerPort } from '../harness/chief-spec.ts'
import type { ScopedAutoAuthorityFact } from './reviewer.ts'
import {
  type AutonomyLevel,
  isAutoLevel,
  outboundAutonomyAction,
  outboundAutonomyAudience,
  resolveAutonomy,
  stricterLevel,
} from '../policy/autonomy.ts'
import type { HookBus } from '../hooks/bus.ts'
import type { DraftRepository } from '../intents/drafts.ts'
import type { ChannelWriterPreview, OutboundDriftWarning } from '../pack-ports.ts'
import { type ScopeKey, UnifiedPolicyGate, normalizeDialInitiative } from '../policy/gate.ts'
import type { Clock } from '../clock.ts'
import type { UserSessionConnector } from '../ports.ts'
import type { ConversationTurnSample } from '../proactivity/anti-pingpong.ts'
import type { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { type AutoSendBreaker, DEFAULT_BREAKER_STREAM, type StreamBreakerDetails } from './breaker.ts'
import { OutboundEchoRegistry } from './echo.ts'
import {
  type ApprovalBinding,
  type OutboundActionKind,
  type OutboundIntentRecord,
  type ProvenanceItem,
  type TargetKind,
  type SourceAutoContext,
  OutboundError,
  type IntentFilter,
  type StopState,
  UNCONFIRMED_SEND_MS,
} from './intent-types.ts'
import type { OutboundStore } from './intents.ts'
import type { OutboundChannelRouter } from './router.ts'
import {
  type SendTransportPlan,
  DEFAULT_SEND_LEVEL,
  resolveSendPolicy,
  applyAiCloneSuffix,
  DEFAULT_RISK_AUTO_BAN_WARNING,
} from './send-plan.ts'
import { showAiLabel } from '../sessions/state.ts'
import { capPlanByAutonomy } from './autonomy-cap.ts'
import {
  isSourceIntent,
  evaluateRedLines,
  extractOpText,
  deriveActionOp,
  parseOutboundTarget,
  actionKindFromDomainIntent,
  computeIntentIdempotencyKey,
  deriveOpFromDomainIntent,
  evaluateGroupAudience,
  extractDomainIntentText,
} from './intent-policy.ts'
import { isDeepStrictEqual } from 'node:util'
import { scanOutboundDrift } from './drift-guard.ts'
import { undisclosableSources } from './audience-grants.ts'
import { OwnerRulesStore } from '../policy/owner-rules.ts'
import { logOutcome } from './outcome-log.ts'
import { undoStatusOf, awaitsAutoSend, pendingSessionSend, type UndoStatus } from './undo.ts'
import { ShadowAutonomyCalibrator } from '../policy/shadow-calibration.ts'
import { listReviewAuditReceipts, type StoredReviewAuditReceipt } from './reviewer.ts'
import type { OutboundRuntimeConfigRecord, UpdateOutboundRuntimeConfigInput } from './settings.ts'
import {
  runtimeDefaults,
  labelForSend,
  downgradePlanToManual,
  isChatDelivery,
  recordOutcome,
  askOutcome,
  settleOpenSend,
  buildScopeChain,
  feedbackScope,
  runApproveAndSubmitFlow,
  recoverOnStartupFlow,
} from './gate-send.ts'
import {
  evaluateAutoSendAntiPingPong,
  autoBlockReason,
  executeAutoSendFlow,
  tryExecuteAutoUndoFlow,
  recheckAutoUndoFlow,
} from './gate-auto-send.ts'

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

/** Returned after remote checks. Run the local check inside the submission transaction. */
export type SessionPermit = false | (() => boolean)
/** `settings` rechecks only the owner's settings (level, mute, matrix), with no source reads. */
export type SessionCheck = 'approve' | 'auto' | 'settings'
/** A settings change holds the pending automatic sends it no longer allows; `failed` ones still cannot send. */
export interface AutoUndoRecheck {
  held: string[]
  failed: { id: string; error: string }[]
}

export interface OutboundGateDeps {
  store: OutboundStore
  connector: OutboundConnector
  clock: Clock
  breaker: AutoSendBreaker
  drafts?: DraftRepository
  sessionAllowed?: (intent: OutboundIntentRecord, mode: SessionCheck) => SessionPermit | Promise<SessionPermit>
  snapshotProvider?: SnapshotProvider
  contextRevProvider?: ContextRevProvider
  knowledgeRevisionProvider?: KnowledgeRevisionProvider
  approvalTtlMs?: number
  echoRegistry?: OutboundEchoRegistry
  policyGate?: UnifiedPolicyGate
  channelRouter?: OutboundChannelRouter
  hookBus?: HookBus
  openLoops?: UnifiedLoopLedger
  autoSendConnector?: OutboundConnector
  /** D4: Clean-context independent out-of-band reviewer invoked before any `auto_undo`/`silent_auto` dispatch. */
  independentReviewer?: IndependentReviewerPort
  /** When true, automatic sends fail closed if no `independentReviewer` is attached. */
  requireIndependentReview?: boolean
  /** Explicit observe-only start: nothing is sent, whatever the saved mode says. */
  observeOnly?: boolean
  /** Observe until the owner turns sending on via `/api/outbound/mode`; that choice is saved. */
  observeByDefault?: boolean
  sleep?: (ms: number) => Promise<void>
}

export type CreateDraftResult = OutboundIntentRecord & {
  driftWarning?: OutboundDriftWarning
  previewDiff?: ChannelWriterPreview
}

export interface CreateDraftInput {
  owner: string
  initiatedBy: DraftInitiator
  project: string
  sourceRef: string
  draftId?: string
  draftRevision?: number
  target: Ref
  targetKind?: TargetKind
  op?: Op
  domainIntent?: DomainActionIntent | DomainActionIntentInput
  knowledgeRevisions: readonly string[]
  audience: readonly Ref[]
  grantVersion: string
  provenance?: readonly ProvenanceItem[]
  sourceReply?: OutboundIntentRecord['sourceReply']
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
  /** Trusted source delivery only. Null follows the matrix, omission keeps the ordinary draft policy. */
  sessionLevel?: AutonomyLevel | null
  /** Ask for less than the configured level (never more). */
  requestedLevel?: AutonomyLevel
  memoryTrustTags?: readonly string[]
  hasMentionAll?: boolean
  requestedJitterMs?: number
  inboundMessageId?: string
  inboundModel?: string
  inboundReplyTo?: string
  /** Earlier messages this reply also answers (quoted parent, unanswered burst). Scored for red lines only. */
  inboundContext?: readonly { id: string; text: string }[]
  /** The answered messages hold words no participant typed, or more than was scored. Caps the session level at ask. */
  untrustedInput?: boolean
  stillAllowed?: () => boolean
  inboundAuthorKind?: 'human' | 'bot' | 'agent'
  inboundIsSelf?: boolean
  inboundText?: string
  /** 同一轮拟稿只能追加红线，不能撤销规则命中。 */
  inboundRisk?: 'commitment' | 'sensitive_disclosure'
  recentTurns?: readonly ConversationTurnSample[]
  consecutiveBotTurns?: number
  maxConsecutiveBotTurns?: number
  runId?: string
  kbPageShas?: Readonly<Record<string, string>> | readonly string[]
  claimRevisions?: Readonly<Record<string, string>> | readonly string[]
  /** What an action sends out. Its own description holds ids Core made, which are not content. */
  outwardText?: string
  actionIntent?: ActionIntent
  sendChannel?: ExtensibleSendChannel
  scopeChain?: readonly ScopeKey[]
  situationId?: string
  /** D4: Drafter context/thread ID (reviewer MUST NOT share this context). */
  drafterContextId?: string
  /** D4/E2: Strictly scoped facts authorized for `auto_undo`/`silent_auto` citation. */
  scopedFacts?: readonly ScopedAutoAuthorityFact[]
  /** C1/E7: Bound unified matter ID so matter resolution cancels this draft atomically. */
  matterId?: string
}

export interface ExecuteAutoSendResult {
  executed: boolean
  intent: OutboundIntentRecord
  transportPlan: SendTransportPlan
  /** Why a check could not finish; the draft was handed to the owner. */
  error?: unknown
}

export interface ExecuteAutoUndoResult {
  executed: boolean
  reason?: string
  remainingMs?: number
  /** Why the sweep could not settle this card; it was held at ask. */
  error?: unknown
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

export interface GateContext {
  store: OutboundStore
  connector: OutboundConnector
  autoSendConnector: OutboundConnector
  breaker: AutoSendBreaker
  drafts?: DraftRepository
  sessionAllowed?: OutboundGateDeps['sessionAllowed']
  sourceRecovering?: (channel: string) => boolean
  snapshotProvider?: SnapshotProvider
  contextRevProvider?: ContextRevProvider
  knowledgeRevisionProvider?: KnowledgeRevisionProvider
  echoRegistry?: OutboundEchoRegistry
  policyGate?: UnifiedPolicyGate
  channelRouter?: OutboundChannelRouter
  hookBus?: HookBus
  openLoops?: UnifiedLoopLedger
  approvalTtlMs: number
  independentReviewer?: import('../harness/chief-spec.ts').IndependentReviewerPort
  requireIndependentReview?: boolean
  observeOnly?: boolean
  observeByDefault?: boolean
  /** Keys of drafts at a channel right now. Any other submitted draft lost its answer. */
  sending: Set<string>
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

export class OutboundGate {
  private readonly ctx: GateContext
  private armUndo?: (intent: OutboundIntentRecord) => void
  private readonly inFlight = new Map<string, Promise<OutboundIntentRecord>>()
  /** Automatic sends being checked or reviewed in this process. A draft in neither has nobody working on it. */
  private readonly undoRuns = new Map<string, Promise<ExecuteAutoUndoResult>>()
  private readonly silentRuns = new Set<string>()
  /** Backoff and in-flight checks for writes without receipts. */
  private readonly outcomeChecks = new Map<string, { at: number; wait: number }>()

  constructor(deps: OutboundGateDeps) {
    const ttl = deps.approvalTtlMs ?? RECOVERY_APPROVAL_TTL_MS
    if (!Number.isSafeInteger(ttl) || ttl < 0) {
      throw new RangeError('approvalTtlMs must be a non-negative safe integer')
    }
    const nowMs = () => deps.clock.now().getTime()
    const echoRegistry = deps.echoRegistry ?? (deps.store.hasV2Schema() ? new OutboundEchoRegistry(deps.store.rawDb) : undefined)
    const policyGate = deps.policyGate ?? (deps.store.hasV3Schema() ? new UnifiedPolicyGate(deps.store.rawDb, { nowMs }) : undefined)
    this.ctx = {
      store: deps.store,
      connector: deps.connector,
      autoSendConnector: deps.autoSendConnector ?? deps.connector,
      breaker: deps.breaker,
      drafts: deps.drafts,
      sessionAllowed: deps.sessionAllowed,
      snapshotProvider: deps.snapshotProvider,
      contextRevProvider: deps.contextRevProvider,
      knowledgeRevisionProvider: deps.knowledgeRevisionProvider,
      echoRegistry,
      policyGate,
      channelRouter: deps.channelRouter,
      hookBus: deps.hookBus,
      openLoops: deps.openLoops,
      approvalTtlMs: ttl,
      independentReviewer: deps.independentReviewer,
      // Blocker #1 fix (D4): Fail-closed by default for ALL automatic (`auto_undo`/`silent_auto`) sends.
      // Only explicit `requireIndependentReview: false` opt-out disables independent review.
      requireIndependentReview: deps.requireIndependentReview ?? true,
      observeOnly: deps.observeOnly,
      observeByDefault: deps.observeByDefault,
      sending: new Set(),
      sleep: deps.sleep ?? ((ms: number) => (ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve())),
      nowMs,
    }
    if (this.ctx.channelRouter && this.ctx.store.hasV3Schema()) {
      for (const ch of this.ctx.channelRouter.listChannels()) {
        const cfg = this.ctx.channelRouter.getChannelConfig(ch)
        if (!this.ctx.store.getChannel(ch)) {
          this.ctx.store.registerChannel({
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
    return this.ctx.channelRouter
  }

  getPolicyGate(): UnifiedPolicyGate | undefined {
    return this.ctx.policyGate
  }

  setIndependentReviewer(reviewer: IndependentReviewerPort | undefined, requireReview = true): void {
    this.ctx.independentReviewer = reviewer
    this.ctx.requireIndependentReview = requireReview
  }

  ownerRules(): OwnerRulesStore {
    return new OwnerRulesStore(this.ctx.store.rawDb, { nowMs: this.ctx.nowMs })
  }

  getReviewAudits(owner: string, intentKey?: string): readonly StoredReviewAuditReceipt[] {
    return listReviewAuditReceipts(this.ctx.store.rawDb, owner, intentKey)
  }

  get observeLocked(): boolean {
    return this.ctx.observeOnly === true
  }

  getRuntimeMode(owner: string): OutboundRuntimeConfigRecord {
    return this.ctx.store.getRuntimeMode(owner, runtimeDefaults(this.ctx))
  }

  setRuntimeMode(owner: string, patch: UpdateOutboundRuntimeConfigInput): OutboundRuntimeConfigRecord {
    return this.ctx.store.setRuntimeMode(owner, patch, this.ctx.nowMs(), runtimeDefaults(this.ctx))
  }

  private buildAndSaveDraft(
    input: CreateDraftInput,
    options: { allowNonOwnerWhenDowngraded?: boolean; extraRedLines?: readonly string[] } = {},
  ): { saved: OutboundIntentRecord, transportPlan: SendTransportPlan, driftWarning?: OutboundDriftWarning } {
    const res = buildAndSaveDraftFlow(this.ctx, input, options)
    this.armUndo?.(res.saved)
    return res
  }

  createDraft(input: CreateDraftInput): CreateDraftResult {
    const { saved, driftWarning } = this.buildAndSaveDraft(input)
    return driftWarning ? { ...saved, driftWarning } : saved
  }

  private async checkDraft(input: CreateDraftInput) {
    const { domain: parsedDomainIntent, op: baseOp, targetKind, actionKind } = parseDraftOperation(input)
    let resolvedInput = input
    if (this.ctx.hookBus) {
      const text = extractOpText(baseOp) || extractDomainIntentText(parsedDomainIntent)
      const decision = await this.ctx.hookBus.emitBeforeDraftCreate({
        owner: input.owner,
        target: input.target,
        targetKind,
        text,
        sourceRef: input.sourceRef,
        ...(actionKind !== undefined ? { actionKind } : {}),
      })
      if (decision.blocked) {
        throw new OutboundError(403, 'conflict', decision.reason ?? 'Blocked by beforeDraftCreate hook')
      }
      if (decision.text !== text && baseOp.kind === 'action') {
        throw new OutboundError(409, 'conflict', 'Review changed action before creating a draft')
      }
      if (
        decision.text !== text
        && baseOp
        && (baseOp.kind === 'send' || baseOp.kind === 'reply' || baseOp.kind === 'edit')
      ) {
        resolvedInput = { ...resolvedInput, op: { ...baseOp, text: decision.text } }
      }
    }
    const extraRedLines: string[] = []
    const requestedChannel = resolvedInput.sendChannel ?? resolvedInput.actionIntent?.channel ?? parsedDomainIntent?.channel
    if (this.ctx.channelRouter && requestedChannel && this.ctx.channelRouter.hasWriter(requestedChannel)) {
      const probeOp = resolvedInput.op ?? baseOp
      const probeRecord = {
        owner: resolvedInput.owner,
        idempotencyKey: 'preview',
        project: resolvedInput.project,
        sourceRef: resolvedInput.sourceRef,
        draftRevision: resolvedInput.draftRevision ?? 1,
        resendIndex: 0,
        target: resolvedInput.target,
        targetKind,
        op: probeOp,
        knowledgeRevisions: [...resolvedInput.knowledgeRevisions],
        audience: [...resolvedInput.audience],
        grantVersion: resolvedInput.grantVersion,
        provenance: [...(resolvedInput.provenance ?? [])],
        redLines: [],
        audienceWarnings: [],
        state: 'draft' as const,
        createdAt: this.ctx.nowMs(),
        approvedAt: null,
        submittedAt: null,
        resolvedAt: null,
        updatedAt: this.ctx.nowMs(),
        sendChannel: requestedChannel,
        ...(resolvedInput.actionIntent ? { actionIntent: resolvedInput.actionIntent } : {}),
        ...(parsedDomainIntent ? { domainIntent: parsedDomainIntent } : {}),
      } satisfies OutboundIntentRecord
      const check = await this.ctx.channelRouter.checkRedlines(probeRecord, { channelOverride: requestedChannel })
      if (check) {
        extraRedLines.push(...check.redLines)
        if (check.blocked && check.redLines.length === 0) {
          throw new OutboundError(403, 'conflict', check.reason ?? 'Blocked by channel writer redlineCheck')
        }
      }
    }
    return { resolvedInput, extraRedLines, requestedChannel }
  }

  async createDraftAsync(input: CreateDraftInput): Promise<CreateDraftResult> {
    const { resolvedInput, extraRedLines, requestedChannel } = await this.checkDraft(input)
    const { saved, driftWarning } = this.buildAndSaveDraft(resolvedInput, { extraRedLines })
    const previewDiff =
      this.ctx.channelRouter && requestedChannel && this.ctx.channelRouter.hasWriter(requestedChannel)
        ? (await this.ctx.channelRouter.previewDiff(saved, {
            channelOverride: requestedChannel,
            db: this.ctx.store.rawDb,
            ...(driftWarning ? { driftWarning } : {}),
          })) ?? undefined
        : undefined
    return {
      ...saved,
      ...(driftWarning ? { driftWarning } : {}),
      ...(previewDiff ? { previewDiff } : {}),
    }
  }

  async executeAutoSend(input: CreateDraftInput): Promise<ExecuteAutoSendResult> {
    if (this.ctx.store.isStopped(input.owner)) throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
    const { resolvedInput, extraRedLines } = await this.checkDraft(input)
    if (this.ctx.store.isStopped(input.owner)) throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
    const draft = this.buildAndSaveDraft(resolvedInput, { extraRedLines, allowNonOwnerWhenDowngraded: true })
    const { saved, transportPlan } = draft
    const run = `${saved.owner}\0${saved.idempotencyKey}`
    this.silentRuns.add(run)
    try {
      return await executeAutoSendFlow(this.ctx, resolvedInput, draft)
    } catch (error) {
      const intent = this.holdFailed(saved)
      if (intent.state !== 'draft' || this.ctx.store.isStopped(saved.owner)) throw error
      return { executed: false, intent, error, transportPlan: downgradePlanToManual(this.ctx, 'auto_send_failed', transportPlan.level, transportPlan) }
    } finally {
      this.silentRuns.delete(run)
    }
  }

  getIntent(owner: string, key: string): OutboundIntentRecord | null {
    return this.ctx.store.getIntent(owner, key)
  }

  listIntents(owner: string, filter?: IntentFilter): OutboundIntentRecord[] {
    return this.ctx.store.listIntents(owner, filter)
  }

  /** `local` marks an action the host lets change only this Mac. Observe mode holds back what is sent, not that. */
  approveAndSubmit(owner: string, key: string, approval: ApprovalInput, opts: { local?: boolean } = {}): Promise<OutboundIntentRecord> {
    const flightKey = `${owner}\0${key}`
    const active = this.inFlight.get(flightKey)
    if (active) return active
    const task = runApproveAndSubmitFlow(this.ctx, owner, key, approval, opts.local)
      .finally(() => { this.inFlight.delete(flightKey) })
    this.inFlight.set(flightKey, task)
    return task
  }

  undoStatus(owner: string, key: string): UndoStatus {
    return undoStatusOf(this.ctx.store.rawDb, this.getIntent(owner, key), this.ctx.nowMs())
  }

  markVisible(owner: string, key: string, continuousMs = 0): OutboundIntentRecord {
    return this.ctx.store.markVisible(owner, key, this.ctx.nowMs(), continuousMs)
  }

  discardDraft(owner: string, key: string, reason: string): OutboundIntentRecord {
    return this.ctx.store.discardDraft(owner,key,this.ctx.nowMs(),reason)
  }

  rejectDraft(owner: string, key: string, reason = 'rejected_explicit'): OutboundIntentRecord {
    const at = this.ctx.nowMs()
    const previous = this.ctx.store.getIntent(owner, key)
    const denied = this.ctx.store.markRejectedExplicit(owner, key, at, reason)
    logOutcome(this.ctx.store.rawDb, previous?.autonomy === 'auto_undo' ? 'undo' : 'rejection', denied, at)
    // E4: Cancelling any `auto_undo` send immediately and automatically demotes that session by 1 level
    // based on its actual current `session_state.level` (never hardcoding `'auto_undo'`).
    if (previous?.autonomy === 'auto_undo' && previous.project.startsWith('session/')) {
      try {
        new ShadowAutonomyCalibrator(this.ctx.store.rawDb).applyAutomaticDemotion({
          owner,
          sessionId: previous.project.slice('session/'.length),
          trigger: 'owner_undo',
          nowMs: at,
        })
      } catch {
        // Never block explicit cancellation
      }
    }
    if (this.ctx.policyGate && isChatDelivery(this.ctx, denied)) {
      const scopeKey = feedbackScope(denied)
      this.ctx.policyGate.recordExplicitRejection(owner, scopeKey, at, {
        idempotencyKey: denied.idempotencyKey,
        reason,
        redlineIncident: denied.redLines.length > 0,
      })
    }
    return denied
  }

  expireUnattended(owner: string, ttlMs?: number): OutboundIntentRecord[] {
    const now = this.ctx.nowMs()
    if (this.ctx.policyGate) {
      return this.ctx.policyGate.expireUnattendedIntents(owner, now, ttlMs)
    }
    const cutoff = now - (ttlMs ?? 30 * 60 * 1000)
    const candidates = this.ctx.store.listUnattendedExpiredCandidates(owner, cutoff)
    return candidates.map(c => this.ctx.store.markExpired(owner, c.idempotencyKey, now))
  }

  freezeRun(owner: string, runId: string, reason = 'run_stopped'): number {
    return this.ctx.store.freezeRunIntents(owner, runId, reason, this.ctx.nowMs())
  }

  setSourceRecoveryCheck(check: (channel: string) => boolean): void {
    this.ctx.sourceRecovering = check
  }

  pendingSessionText(intent: OutboundIntentRecord) {
    if (!pendingSessionSend(intent) || intent.op.kind !== 'send') return
    return labelForSend(this.ctx, intent) ? applyAiCloneSuffix(intent.op.text) : intent.op.text
  }

  /** The timer, the sweep and an open client can all ask at once. They share one run, so one reviewer is called. */
  tryExecuteAutoUndo(
    owner: string,
    key: string,
    opts: { windowMs?: number; maxWaitWithoutVisibleMs?: number } = {},
  ): Promise<ExecuteAutoUndoResult> {
    const run = `${owner}\0${key}`
    const active = this.undoRuns.get(run)
    if (active) return active
    const task = tryExecuteAutoUndoFlow(this.ctx, owner, key, opts).finally(() => { this.undoRuns.delete(run) })
    this.undoRuns.set(run, task)
    return task
  }

  /** 从持久化的创建时间恢复。计时器只触发复核，提交权始终由存储事务领取。 */
  startUndoTimers(owner: string, clock: Clock, onError?: (error: unknown) => void) {
    const timers = new Map<string, () => void>()
    const arm = (intent: OutboundIntentRecord) => {
      const key = intent.idempotencyKey
      if (intent.owner !== owner || !pendingSessionSend(intent) || timers.has(key)) return
      const { remainingMs } = this.undoStatus(owner, key)
      timers.set(key, clock.schedule(remainingMs, async () => {
        timers.delete(key)
        try {
          const result = await this.tryExecuteAutoUndo(owner, key)
          // 来源恢复中的到期卡片交给同一轮顺序清扫。各卡独立重试会让后卡抢先越过前卡的失败处理。
          if (this.armUndo === arm && result.reason === 'undo_window_active') arm(result.intent)
        } catch (error) {
          if (this.armUndo === arm && !this.ctx.store.isStopped(owner)) this.holdFailed(intent)
          onError?.(error)
        }
      }))
    }
    this.armUndo = arm
    for (const intent of this.ctx.store.listIntents(owner, { state: 'draft' })) arm(intent)
    return () => {
      this.armUndo = undefined
      for (const cancel of timers.values()) cancel()
      timers.clear()
    }
  }

  /** Sends every `auto_undo` draft whose undo window has passed; the rest wait or fall back to ask.
   * Each card is settled on its own: one that throws waits for the owner at ask, and the others still go.
   * A silent reply nobody is working on was cut short by a restart or an error, so the owner decides. */
  async sweepAutoUndo(owner: string): Promise<ExecuteAutoUndoResult[]> {
    await this.askOpenSends(owner)
    for (const intent of this.ctx.store.listIntents(owner, { state: 'draft' })) {
      if (awaitsAutoSend(intent) && intent.autonomy === 'silent_auto' && !this.silentRuns.has(`${owner}\0${intent.idempotencyKey}`)) {
        this.holdFailed(intent)
      }
    }
    if (this.ctx.store.isStopped(owner)) return []
    const pending = this.ctx.store.listIntents(owner, { state: 'draft' }).filter(intent => intent.autonomy === 'auto_undo')
    const results: ExecuteAutoUndoResult[] = []
    for (const intent of pending) {
      try {
        results.push(await this.tryExecuteAutoUndo(owner, intent.idempotencyKey))
      } catch (error) {
        if (this.ctx.store.isStopped(owner)) break
        results.push({ executed: false, reason: 'auto_send_failed', error, intent: this.holdFailed(intent) })
      }
    }
    return results
  }

  /** Core stopped before the writer answered, or the receipt was lost. Never repeats a write. */
  private async askOpenSends(owner: string): Promise<void> {
    const { store, channelRouter, sending } = this.ctx
    for (const intent of store.listIntents(owner, { state: ['submitted', 'unknown'] })) {
      const { idempotencyKey: key, submittedAt, sendChannel } = intent
      const now = this.ctx.nowMs()
      const ask = this.outcomeChecks.get(key) ?? { at: 0, wait: 60_000 }
      if (sending.has(key) || submittedAt === null || now - submittedAt > UNCONFIRMED_SEND_MS || now < ask.at) continue
      const connected = !isSourceIntent(intent) || !!sendChannel && channelRouter?.hasWriter(sendChannel) === true
      const later = () => this.outcomeChecks.set(key, { at: this.ctx.nowMs() + ask.wait, wait: Math.min(ask.wait * 2, 3_600_000) })
      try {
        if (connected) this.outcomeChecks.set(key, { at: Infinity, wait: ask.wait })
        const answer = connected ? await askOutcome(this.ctx, intent) : undefined
        if (connected && (!answer || answer.state === 'unknown')) later()
        const settled = settleOpenSend(this.ctx, intent, answer)
        if (settled.state !== 'unknown') this.outcomeChecks.delete(key)
      } catch {
        // The answer could not be stored. The rest of the sweep still runs, and the source is asked again.
        later()
      }
    }
  }

  /** A claimed card is past this: claimSubmission is atomic, so only an unclaimed draft is held. */
  private holdFailed(intent: OutboundIntentRecord): OutboundIntentRecord {
    try {
      return this.ctx.store.downgradeToAsk(intent.owner, intent.idempotencyKey, 'auto_send_failed', this.ctx.nowMs())
    } catch {
      return this.ctx.store.getIntent(intent.owner, intent.idempotencyKey) ?? intent
    }
  }

  /** After a settings change: holds the pending automatic sends it no longer allows. Never sends. */
  async recheckAutoUndo(owner: string): Promise<AutoUndoRecheck> {
    return recheckAutoUndoFlow(this.ctx, owner)
  }

  resolveUnknown(
    owner: string,
    key: string,
    action: Exclude<UnknownResolutionAction, 'resend'>,
    note?: string,
  ): ResolveUnknownResult {
    const at = this.ctx.nowMs()
    const intent = this.ctx.store.resolveUnknown(owner, key, action, at, note)
    if (isChatDelivery(this.ctx, intent)) this.ctx.breaker.recordHumanIntervention(owner, at, intent.target)
    return { action, intent }
  }

  private unknownIntent(owner: string, key: string): OutboundIntentRecord {
    const existing = this.ctx.store.getIntent(owner, key)
    if (!existing) {
      throw new OutboundError(404, 'not_found', 'Outbound intent not found')
    }
    if (existing.state !== 'unknown') {
      throw new OutboundError(409, 'invalid_state', `Cannot resolve intent in state ${existing.state}`)
    }
    return existing
  }

  /** The source is asked first. If the message did arrive, it is recorded as sent and there is nothing to approve. */
  async resendUnknown(owner: string, key: string, note?: string): Promise<ResolveUnknownResult> {
    const answer = await askOutcome(this.ctx, this.unknownIntent(owner, key))
    const existing = this.unknownIntent(owner, key)
    if (!answer) {
      throw new OutboundError(409, 'conflict', 'Connect the source first, so it can be asked whether the message arrived')
    }
    if (answer.state === 'confirmed') return { action: 'mark_sent', intent: recordOutcome(this.ctx, owner, key, answer) }
    const at = this.ctx.nowMs()
    const nextResendIndex = existing.resendIndex + 1
    const { sourceReply } = existing
    const newKey = computeIntentIdempotencyKey({
      owner: existing.owner,
      sourceRef: existing.sourceRef,
      target: existing.target,
      op: existing.op,
      draftRevision: existing.draftRevision,
      resendIndex: nextResendIndex,
    })
    const { previous, next } = this.ctx.store.resubmitUnknown(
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
        actionKind: existing.actionKind,
        actionIntent: existing.actionIntent,
        domainIntent: existing.domainIntent,
        sendChannel: existing.sendChannel,
        autonomy: existing.autonomy === 'observe' || existing.autonomy === 'draft' ? existing.autonomy : undefined,
        contextScopeKey: existing.contextScopeKey,
        contextRev: existing.contextRev,
        contactRef: existing.contactRef,
        category: existing.category,
        kbPageShas: existing.kbPageShas,
        claimRevisions: existing.claimRevisions,
        runId: existing.runId,
        ...(existing.appliedRules !== undefined ? { appliedRules: existing.appliedRules } : {}),
        // Without it nothing can check that the conversation still stands where the reply was written, so no reply could
        // be approved. The card the first send replaced is already closed.
        ...(sourceReply && { sourceReply: { ...sourceReply, replaces: undefined } }),
      },
      at,
      note,
    )
    if (isChatDelivery(this.ctx, existing)) this.ctx.breaker.recordHumanIntervention(owner, at, existing.target)
    return { action: 'resend', intent: next, previous }
  }

  recoverOnStartup(
    owner: string,
    deps?: { currentSnapshot?: SnapshotProvider },
  ): Promise<RecoveryReport> {
    return recoverOnStartupFlow(this.ctx, owner, deps)
  }

  setStop(owner: string, stopped: boolean, reason?: string): StopState {
    return this.ctx.store.setStopped(owner, stopped, this.ctx.nowMs(), reason)
  }

  getStop(owner: string): StopState {
    return this.ctx.store.getStopState(owner)
  }

  confirmedToday(owner: string, dayStartMs: number, dayEndMs: number): number {
    return this.ctx.store.confirmedCountInWindow(owner, dayStartMs, dayEndMs)
  }

  getBreakerDetails(owner: string, stream = DEFAULT_BREAKER_STREAM): StreamBreakerDetails {
    return this.ctx.breaker.getStreamDetails(owner, stream)
  }

  getAllowRiskAutoSend(owner: string): boolean {
    return this.ctx.store.getAllowRiskAutoSend(owner)
  }

  setAllowRiskAutoSend(
    owner: string,
    allow: boolean,
  ): { owner: string; allowRiskAutoSend: boolean; updatedAt: number; warning?: string } {
    // Blocker #2 fix: route through `setRuntimeMode` so `observeOnly` & breaker thresholds are preserved!
    const updated = this.setRuntimeMode(owner, { allowRiskAutoSend: allow })
    return {
      owner: updated.owner,
      allowRiskAutoSend: updated.allowRiskAutoSend,
      updatedAt: updated.updatedAt,
      ...(allow ? { warning: DEFAULT_RISK_AUTO_BAN_WARNING } : {}),
    }
  }
}

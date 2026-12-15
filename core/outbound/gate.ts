import type { DatabaseSync } from 'node:sqlite'
import type { ExtensibleSendChannel, Op } from '../domain.ts'
import { analyzeDraftEditDiff, isPublicSafeStyleRule, learnStyleFromCorrection } from '../knowledge/curator/style-learner.ts'
import { classifyDraftEditAttribution, recordReceiptVerifiedRuleFeedback, resolveDraftRuleProvenance, type AppliedRuleProvenance, type AppliedRuleSnapshot } from '../knowledge/evolution/causal-attribution.ts'
import { MemoryAttributionLedger, type MemoryAttributionSourceKind } from '../knowledge/memory/attribution.ts'
import type { BrainKind } from '../knowledge/trust.ts'
import type { ChannelWriterPreview, OutboundDriftWarning } from '../pack-ports.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { DEFAULT_BREAKER_STREAM, P1_GATE, P1_INITIATIVE } from './breaker.ts'
import type { BreakerState, StreamBreakerDetails } from './breaker.ts'
import { scanOutboundDrift } from './drift-guard.ts'
import { OutboundEchoRegistry } from './echo.ts'
import { buildAndSaveDraftFlow, parseDraftOperation } from './gate-drafts.ts'
import { persistIntentUpdateDb } from './intent-store-channels.ts'
import {
  executeAutoSendFlow,
  recoverOnStartupFlow,
  runApproveAndSubmitFlow,
  tryExecuteAuto60sFlow,
} from './gate-flows.ts'
import {
  isChatDelivery,
  resolveDraftPlanInternal,
  validateParticipants,
  type GateContext,
} from './gate-helpers.ts'
import {
  RECOVERY_APPROVAL_TTL_MS,
  type ApprovalInput,
  type ContextRevProvider,
  type CreateDraftInput,
  type CreateDraftResult,
  type DraftEditIntakeSignal,
  type DraftInitiator,
  type ExecuteAuto60sResult,
  type ExecuteAutoSendResult,
  type KnowledgeRevisionProvider,
  type KnowledgeRevisionSnapshot,
  type OutboundConnector,
  type OutboundGateDeps,
  type PreviewIntentResult,
  type RecoveryReport,
  type ResolveUnknownResult,
  type SnapshotProvider,
  type UnknownResolutionAction,
} from './gate-types.ts'
import {
  computeIntentIdempotencyKey,
  evaluateRedLines,
  extractDomainIntentText,
  extractOpText,
  OutboundError,
} from './intents.ts'
import type {
  IntentFilter,
  OutboundIntentRecord,
  ProvenanceItem,
  StopState,
} from './intents.ts'
import type { OutboundChannelRouter } from './router.ts'
import {
  assertSendModeAllowed,
  DEFAULT_RISK_AUTO_BAN_WARNING,
  GLOBAL_DEFAULT_INITIATIVE,
  GLOBAL_DEFAULT_SEND_MODE,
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

export {
  P1_GATE,
  P1_INITIATIVE,
  RECOVERY_APPROVAL_TTL_MS,
  type AppliedRuleProvenance,
  type AppliedRuleSnapshot,
  type ApprovalInput,
  type ContextRevProvider,
  type CreateDraftInput,
  type CreateDraftResult,
  type DraftEditIntakeSignal,
  type DraftInitiator,
  type ExecuteAuto60sResult,
  type ExecuteAutoSendResult,
  type KnowledgeRevisionProvider,
  type KnowledgeRevisionSnapshot,
  type OutboundConnector,
  type OutboundDriftWarning,
  type OutboundGateDeps,
  type PreviewIntentResult,
  type RecoveryReport,
  type ResolveUnknownResult,
  type SnapshotProvider,
  type UnknownResolutionAction,
}

export type CreateDraftWithRulesInput = CreateDraftInput & { appliedRules?: readonly AppliedRuleSnapshot[] }
const MAX_DRAFT_EDIT_INTAKE_LOG = 200

function hasMemoryAttributionsTable(db: DatabaseSync): boolean {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'memory_attributions'").get(),
    )
  } catch {
    return false
  }
}

function collectCitedSources(
  intent: OutboundIntentRecord,
): Array<{ brain?: BrainKind; sourceKind: MemoryAttributionSourceKind; sourceId: string }> {
  const out: Array<{ brain?: BrainKind; sourceKind: MemoryAttributionSourceKind; sourceId: string }> = []
  const seen = new Set<string>()
  const pushSource = (sourceKind: MemoryAttributionSourceKind, sourceId: string, brain?: BrainKind) => {
    const clean = sourceId.trim()
    if (!clean) return
    const k = `${sourceKind}\0${clean}`
    if (seen.has(k)) return
    seen.add(k)
    out.push({ sourceKind, sourceId: clean, ...(brain ? { brain } : {}) })
  }
  if (intent.claimRevisions) {
    const ids = Array.isArray(intent.claimRevisions)
      ? intent.claimRevisions.map(s => String(s).split('@')[0] ?? '')
      : Object.keys(intent.claimRevisions)
    for (const id of ids) pushSource('claim', id)
  }
  if (intent.kbPageShas) {
    const entries = Array.isArray(intent.kbPageShas)
      ? intent.kbPageShas
      : Object.keys(intent.kbPageShas)
    for (const entry of entries) {
      const m = /^(work|private):([^:\s]+)/u.exec(String(entry))
      if (m) pushSource('page', `${m[1]}:${m[2]}`, m[1] as BrainKind)
      else pushSource('page', String(entry))
    }
  }
  for (const rev of intent.knowledgeRevisions) {
    const clean = rev.trim()
    const pageMatch = /^(work|private):([^\s@]+?)(?:@.*)?$/u.exec(clean)
    if (pageMatch) {
      pushSource('page', `${pageMatch[1]}:${pageMatch[2]}`, pageMatch[1] as BrainKind)
    } else if (clean.startsWith('clm_')) {
      pushSource('claim', clean.split('@')[0] ?? clean)
    }
  }
  return out
}

export class OutboundGate {
  private readonly ctx: GateContext
  private readonly inFlight = new Map<string, Promise<OutboundIntentRecord>>()
  private readonly attributionLedger?: MemoryAttributionLedger
  private depsEvolutionService?: import('../knowledge/evolution/service.ts').EvolutionService
  private readonly onDraftEditIntake?: (signal: DraftEditIntakeSignal) => void
  private readonly draftEditIntakeLog: DraftEditIntakeSignal[] = []

  constructor(deps: OutboundGateDeps) {
    const ttl = deps.approvalTtlMs ?? RECOVERY_APPROVAL_TTL_MS
    if (!Number.isSafeInteger(ttl) || ttl < 0) {
      throw new RangeError('approvalTtlMs must be a non-negative safe integer')
    }
    const nowMs = () => deps.clock.now().getTime()
    this.attributionLedger = deps.attributionLedger
      ?? (hasMemoryAttributionsTable(deps.store.rawDb) ? new MemoryAttributionLedger(deps.store.rawDb, nowMs) : undefined)
    this.depsEvolutionService = deps.evolutionService
    this.onDraftEditIntake = deps.onDraftEditIntake
    const sendModes = deps.sendModes ?? (deps.store.hasV2Schema() ? new SendModeStore(deps.store.rawDb) : undefined)
    const echoRegistry = deps.echoRegistry ?? (deps.store.hasV2Schema() ? new OutboundEchoRegistry(deps.store.rawDb) : undefined)
    const policyGate = deps.policyGate ?? (deps.store.hasV3Schema() ? new UnifiedPolicyGate(deps.store.rawDb, { nowMs }) : undefined)
    this.ctx = {
      store: deps.store,
      connector: deps.connector,
      autoSendConnector: deps.autoSendConnector ?? deps.connector,
      breaker: deps.breaker,
      drafts: deps.drafts,
      snapshotProvider: deps.snapshotProvider,
      contextRevProvider: deps.contextRevProvider,
      knowledgeRevisionProvider: deps.knowledgeRevisionProvider,
      sendModes,
      echoRegistry,
      policyGate,
      channelRouter: deps.channelRouter,
      hookBus: deps.hookBus,
      openLoops: deps.openLoops,
      styleLearningHistory: deps.styleMemfs?.styleLearningHistory ?? new Map(),
      styleMemfs: deps.styleMemfs,
      stylePlaybookPath: deps.stylePlaybookPath,
      approvalTtlMs: ttl,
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

  setEvolutionService(service: import('../knowledge/evolution/service.ts').EvolutionService | undefined): void {
    this.depsEvolutionService = service
  }

  getEvolutionService(): import('../knowledge/evolution/service.ts').EvolutionService | undefined {
    return this.depsEvolutionService
  }

  getPolicyGate(): UnifiedPolicyGate | undefined {
    return this.ctx.policyGate
  }

  private resolveDraftTransportPlan(params: Parameters<typeof resolveDraftPlanInternal>[1]): SendTransportPlan {
    return resolveDraftPlanInternal(this.ctx, params).plan
  }

  evaluateDraftPlan(
    input: CreateDraftInput,
    opts?: { dryRun?: boolean; initiativeOverride?: number },
  ): SendTransportPlan {
    const { target: parsedTarget, domain: parsedDomainIntent, op: parsedOp, targetKind, actionKind: effectiveActionKind } = parseDraftOperation(input)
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
      targetKind,
      provenance,
      op: parsedOp,
      ...(parsedDomainIntent !== undefined ? { domainIntent: parsedDomainIntent } : {}),
      audience,
      ...(effectiveActionKind !== undefined ? { actionKind: effectiveActionKind } : {}),
      ...(input.ownerHasSentToTarget !== undefined ? { ownerHasSentToTarget: input.ownerHasSentToTarget } : {}),
      ...(input.ownerHasPostedInTarget !== undefined ? { ownerHasPostedInTarget: input.ownerHasPostedInTarget } : {}),
      ...(externalMembers !== undefined ? { externalMembers } : {}),
      ...(input.ownerTenant !== undefined ? { ownerTenant: input.ownerTenant } : {}),
      ...(input.hasMentionAll !== undefined ? { hasMentionAll: input.hasMentionAll } : {}),
    })
    const requestedChannel = input.sendChannel ?? input.actionIntent?.channel ?? parsedDomainIntent?.channel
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
      at: this.ctx.nowMs(),
      ...(opts?.dryRun ? { dryRun: true } : {}),
      ...(opts?.initiativeOverride !== undefined ? { initiativeOverride: opts.initiativeOverride } : {}),
    })
  }

  private buildAndSaveDraft(
    input: CreateDraftWithRulesInput,
    options: { allowNonOwnerWhenDowngraded?: boolean; extraRedLines?: readonly string[] } = {},
  ): { saved: OutboundIntentRecord, transportPlan: SendTransportPlan, driftWarning?: OutboundDriftWarning } {
    const res = buildAndSaveDraftFlow(this.ctx, input, options)
    if (res.saved.appliedRules !== undefined || !isChatDelivery(this.ctx, res.saved)) return res
    const defaultScopeKey = input.contextScopeKey ?? input.contactRef ?? input.target
    const draftText = res.saved.effectiveText ?? (extractOpText(res.saved.op) || extractDomainIntentText(res.saved.domainIntent))
    const appliedRules = resolveDraftRuleProvenance({
      explicitRules: input.appliedRules,
      initiatedBy: input.initiatedBy,
      evolutionService: this.depsEvolutionService,
      owner: input.owner,
      defaultScopeKey,
      draftText,
      scopes: input.initiatedBy === 'agent'
        ? [input.contextScopeKey, input.contactRef, input.target, input.project ? `project:${input.project}` : undefined, input.project, ...(input.scopeChain ?? [])]
        : [defaultScopeKey, ...(input.scopeChain ?? [])],
    })
    const saved = persistIntentUpdateDb(this.ctx.store.rawDb, { ...res.saved, appliedRules })
    return { ...res, saved }
  }

  createDraft(input: CreateDraftWithRulesInput): CreateDraftResult {
    const { saved, driftWarning } = this.buildAndSaveDraft(input)
    return driftWarning ? { ...saved, driftWarning } : saved
  }

  async createDraftAsync(input: CreateDraftWithRulesInput): Promise<CreateDraftResult> {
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

  async previewIntent(
    owner: string,
    key: string,
    opts?: {
      opOverride?: Op
      text?: string
      situationId?: string
      channelOverride?: ExtensibleSendChannel
    },
  ): Promise<PreviewIntentResult> {
    const intent = this.ctx.store.getIntent(owner, key)
    if (!intent) {
      throw new OutboundError(404, 'not_found', 'Outbound intent not found')
    }
    const opOverride = opts?.opOverride ?? (
      opts?.text !== undefined && (intent.op.kind === 'send' || intent.op.kind === 'reply' || intent.op.kind === 'edit')
        ? { ...intent.op, text: opts.text }
        : undefined
    )
    const scanText = opts?.text ?? (extractOpText(opOverride ?? intent.op) || extractDomainIntentText(intent.domainIntent))
    const driftWarning = scanText.trim().length > 0
      ? scanOutboundDrift({
          db: this.ctx.store.rawDb,
          owner,
          text: scanText,
          situationId: opts?.situationId ?? intent.contextScopeKey,
          nowMs: this.ctx.nowMs(),
        })
      : undefined
    const preview = this.ctx.channelRouter
      ? await this.ctx.channelRouter.previewDiff(intent, {
          ...(opOverride !== undefined ? { opOverride } : {}),
          ...(opts?.channelOverride !== undefined ? { channelOverride: opts.channelOverride } : {}),
          db: this.ctx.store.rawDb,
          ...(opts?.situationId !== undefined ? { situationId: opts.situationId } : {}),
          ...(driftWarning ? { driftWarning } : {}),
        })
      : null
    return {
      intent,
      preview,
      ...(driftWarning ? { driftWarning } : {}),
    }
  }

  private recordApprovedFormat(outcome: OutboundIntentRecord, explicitEdited: boolean): OutboundIntentRecord {
    if (!isChatDelivery(this.ctx, outcome) || !this.depsEvolutionService || outcome.state !== 'confirmed' || !outcome.appliedRules?.length || outcome.manualResolution) return outcome
    const currentText = extractOpText(outcome.op)
    const wasEdited = explicitEdited || outcome.draftRevision !== 1 || (outcome.originalBody !== undefined && currentText !== outcome.originalBody)
    const fb = recordReceiptVerifiedRuleFeedback({
      evolutionService: this.depsEvolutionService, owner: outcome.owner, appliedRules: outcome.appliedRules,
      finalText: outcome.effectiveText ?? currentText,
      externalReceipt: { state: outcome.state, receipt: outcome.receipt, evidence: outcome.evidence, degraded: outcome.degraded },
      wasEdited, scopeKey: outcome.contextScopeKey ?? outcome.contactRef ?? outcome.target, taskId: outcome.sourceRef,
    })
    if (fb.creditedRuleIds.length > 0) {
      const credited = new Set(fb.creditedRuleIds)
      const nextRules = outcome.appliedRules.map(r => credited.has(r.ruleId) ? { ...r, verifiedEffective: true } : r)
      return persistIntentUpdateDb(this.ctx.store.rawDb, { ...outcome, appliedRules: nextRules })
    }
    return outcome
  }

  async executeAutoSend(input: CreateDraftWithRulesInput): Promise<ExecuteAutoSendResult> {
    // Automatic delivery conveys no owner preference.
    return executeAutoSendFlow(this.ctx, input, (inp, opts) => this.buildAndSaveDraft(inp, opts))
  }

  getIntent(owner: string, key: string): OutboundIntentRecord | null {
    return this.ctx.store.getIntent(owner, key)
  }

  listIntents(owner: string, filter?: IntentFilter): OutboundIntentRecord[] {
    return this.ctx.store.listIntents(owner, filter)
  }

  approveAndSubmit(owner: string, key: string, approval: ApprovalInput): Promise<OutboundIntentRecord> {
    const flightKey = `${owner}\0${key}`
    const active = this.inFlight.get(flightKey)
    if (active) return active
    const alreadyConfirmed = this.ctx.store.getIntent(owner, key)?.state === 'confirmed'
    const task = runApproveAndSubmitFlow(this.ctx, owner, key, approval)
      .then(outcome => (!alreadyConfirmed ? this.recordApprovedFormat(outcome, approval.edited === true) : outcome))
      .finally(() => { this.inFlight.delete(flightKey) })
    this.inFlight.set(flightKey, task)
    return task
  }

  markVisible(owner: string, key: string): OutboundIntentRecord {
    return this.ctx.store.markVisible(owner, key, this.ctx.nowMs())
  }

  editDraft(owner: string, key: string, newOp: Op): OutboundIntentRecord {
    const at = this.ctx.nowMs()
    const previous = this.ctx.store.getIntent(owner, key)
    const updated = this.ctx.store.editDraftBody(owner, key, newOp, at)
    if (!isChatDelivery(this.ctx, updated)) return updated
    const previousText = previous ? extractOpText(previous.op) : ''
    const editedText = extractOpText(updated.op)
    if (previousText.trim().length > 0 && editedText.trim().length > 0 && previousText !== editedText) {
      const diff = analyzeDraftEditDiff(previousText, editedText)
      const publicSafeRules = diff.summaryRules.filter(isPublicSafeStyleRule)
      const citedSources = collectCitedSources(updated)
      const scopeKey = updated.contextScopeKey ?? updated.contactRef ?? updated.target
      const evo = this.depsEvolutionService
      const attribution = classifyDraftEditAttribution({
        beforeText: previousText,
        afterText: editedText,
        // Later revisions and passive room matches were never generated from the rule.
        appliedRules: previous?.draftRevision === 1 ? previous.appliedRules?.filter(rule => {
          if (rule.provenance !== 'explicit_generation') return false
          const current = evo?.store.getRule(owner, rule.ruleId)
          return current && current.status !== 'tombstoned' && current.ruleText === rule.ruleText
            && (current.scopeKey === scopeKey || current.scopeKey === 'global')
        }) : [],
      })
      const appliedRuleIds = attribution.violatedRules.map(r => r.ruleId)
      const ledger = this.attributionLedger
        ?? (hasMemoryAttributionsTable(this.ctx.store.rawDb) ? new MemoryAttributionLedger(this.ctx.store.rawDb, this.ctx.nowMs) : undefined)
      const styleResult = learnStyleFromCorrection({
      history: this.ctx.styleLearningHistory,
        owner,
        kind: 'draft_edited',
        scopeKey,
        originalText: previousText,
        editedText,
        memfs: this.ctx.styleMemfs,
        playbookPath: this.ctx.stylePlaybookPath,
        attributionLedger: ledger,
        citedSources,
        conversationId: updated.target,
        nowMs: at,
      })
      const intakeSignal: DraftEditIntakeSignal & { appliedRuleIds?: string[] } = {
        owner,
        idempotencyKey: updated.idempotencyKey,
        scopeKey,
        originalText: previousText,
        editedText,
        diff,
        publicSafeRules,
        styleResult,
        citedSources,
        ...(appliedRuleIds.length > 0 ? { appliedRuleIds } : {}),
        at,
      }
      if (this.draftEditIntakeLog.length >= MAX_DRAFT_EDIT_INTAKE_LOG) {
        this.draftEditIntakeLog.shift()
      }
      this.draftEditIntakeLog.push(intakeSignal)
      if (evo) {
        try {
          evo.enqueueDraftEdited(intakeSignal)
        } catch {
          // Async evolution intake must never block draft editing
        }
      }
      try {
        this.onDraftEditIntake?.(intakeSignal)
      } catch {
        // Intake callback failures must never block draft editing
      }
    }
    return updated
  }

  getDraftEditIntakeSignals(owner?: string): DraftEditIntakeSignal[] {
    if (!owner) return [...this.draftEditIntakeLog]
    return this.draftEditIntakeLog.filter(s => s.owner === owner)
  }

  rejectDraft(owner: string, key: string, reason = 'rejected_explicit'): OutboundIntentRecord {
    const at = this.ctx.nowMs()
    const denied = this.ctx.store.markRejectedExplicit(owner, key, at, reason)
    if (this.ctx.policyGate && isChatDelivery(this.ctx, denied)) {
      const scopeKey = denied.contextScopeKey ?? denied.contactRef ?? denied.target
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

  async tryExecuteAuto60s(
    owner: string,
    key: string,
    opts: { windowMs?: number; maxWaitWithoutVisibleMs?: number } = {},
  ): Promise<ExecuteAuto60sResult> {
    return tryExecuteAuto60sFlow(this.ctx, owner, key, opts)
  }

  resolveUnknown(
    owner: string,
    key: string,
    action: UnknownResolutionAction,
    note?: string,
  ): ResolveUnknownResult {
    const at = this.ctx.nowMs()
    if (action === 'mark_sent' || action === 'abandon') {
      const intent = this.ctx.store.resolveUnknown(owner, key, action, at, note)
      if (isChatDelivery(this.ctx, intent)) this.ctx.breaker.recordHumanIntervention(owner, at, intent.target)
      return { action, intent }
    }
    const existing = this.ctx.store.getIntent(owner, key)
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
        sendMode: existing.sendMode === 'strict' ? 'strict' : undefined,
        contextScopeKey: existing.contextScopeKey,
        contextRev: existing.contextRev,
        contactRef: existing.contactRef,
        category: existing.category,
        kbPageShas: existing.kbPageShas,
        claimRevisions: existing.claimRevisions,
        runId: existing.runId,
        ...(existing.appliedRules !== undefined ? { appliedRules: existing.appliedRules } : {}),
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

  getBreakerState(owner: string, stream = DEFAULT_BREAKER_STREAM): BreakerState {
    return this.ctx.breaker.getState(owner, stream)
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
    const saved = this.ctx.store.setAllowRiskAutoSend(owner, allow, this.ctx.nowMs())
    return {
      ...saved,
      ...(allow ? { warning: DEFAULT_RISK_AUTO_BAN_WARNING } : {}),
    }
  }

  getSendModePolicy(owner: string, contactRef: string, category: string): SendModePolicyRecord {
    if (!this.ctx.sendModes) {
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
    return this.ctx.sendModes.getPolicy(owner, contactRef, category, this.ctx.nowMs())
  }

  listSendModePolicies(owner: string): SendModePolicyRecord[] {
    if (!this.ctx.sendModes) return []
    return this.ctx.sendModes.listPolicies(owner, this.ctx.nowMs())
  }

  setSendModePolicy(
    owner: string,
    input: Omit<SetSendModePolicyInput, 'owner' | 'at'> & { initiative?: Initiative },
  ): SendModePolicyRecord {
    assertSendModeAllowed(input.sendMode)
    if (!this.ctx.sendModes) {
      throw new OutboundError(409, 'invalid_state', 'SendMode store requires migration 027-outbound-v2')
    }
    return this.ctx.sendModes.setPolicy({
      owner,
      contactRef: input.contactRef,
      category: input.category,
      ...(input.initiative !== undefined ? { initiative: input.initiative } : {}),
      sendMode: input.sendMode,
      at: this.ctx.nowMs(),
    })
  }

  recordPromotionEvent(
    owner: string,
    input: Omit<RecordPromotionEventInput, 'owner' | 'at'>,
  ): { event: PromotionEventRecord, unmodified14dCount: number, autoSilentEligible: boolean } {
    if (!this.ctx.sendModes) {
      throw new OutboundError(409, 'invalid_state', 'SendMode store requires migration 027-outbound-v2')
    }
    return this.ctx.sendModes.recordPromotionEvent({
      ...input,
      owner,
      at: this.ctx.nowMs(),
    })
  }
}

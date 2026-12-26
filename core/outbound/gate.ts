import type { ExtensibleSendChannel, Op } from '../domain.ts'
import type { IndependentReviewerPort } from '../contracts/plan-to-nine.ts'
import { ShadowAutonomyCalibrator } from '../policy/shadow-calibration.ts'
import { listReviewAuditReceipts, type StoredReviewAuditReceipt } from './reviewer.ts'
import type { OutboundRuntimeConfigRecord, UpdateOutboundRuntimeConfigInput } from './intents.ts'
import { analyzeDraftEditDiff, isPublicSafeStyleRule, learnStyleFromCorrection } from '../knowledge/curator/style-learner.ts'
import { classifyDraftEditAttribution, recordReceiptVerifiedRuleFeedback, resolveDraftRuleProvenance, type AppliedRuleProvenance, type AppliedRuleSnapshot } from '../knowledge/evolution/causal-attribution.ts'
import { MemoryAttributionLedger } from '../knowledge/memory/attribution.ts'
import type { ChannelWriterPreview, OutboundDriftWarning } from '../pack-ports.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { OwnerRulesStore } from '../policy/owner-rules.ts'
import { DEFAULT_BREAKER_STREAM } from './breaker.ts'
import type { StreamBreakerDetails } from './breaker.ts'
import { scanOutboundDrift } from './drift-guard.ts'
import { OutboundEchoRegistry } from './echo.ts'
import { buildAndSaveDraftFlow, parseDraftOperation, prepareDraft } from './gate-drafts.ts'
import type { Clock } from '../clock.ts'
import { awaitsAutoSend, pendingSessionSend, undoStatusOf, type UndoStatus } from './undo.ts'
import { persistIntentUpdateDb } from './intent-store-channels.ts'
import {
  executeAutoSendFlow,
  recheckAutoUndoFlow,
  recoverOnStartupFlow,
  runApproveAndSubmitFlow,
  tryExecuteAutoUndoFlow,
} from './gate-flows.ts'
import {
  askOutcome,
  downgradePlanToManual,
  isChatDelivery,
  labelForSend,
  recordOutcome,
  type GateContext,
  runtimeDefaults,
} from './gate-helpers.ts'
import {
  RECOVERY_APPROVAL_TTL_MS,
  type ApprovalInput,
  type AutoUndoRecheck,
  type ContextRevProvider,
  type CreateDraftInput,
  type CreateDraftResult,
  type DraftEditIntakeSignal,
  type DraftInitiator,
  type ExecuteAutoUndoResult,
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
import { collectCitedSources, hasMemoryAttributionsTable } from './cited-sources.ts'
import { logOutcome } from './outcome-log.ts'
import { computeIntentIdempotencyKey, extractDomainIntentText, extractOpText, OutboundError, type IntentFilter, type OutboundIntentRecord, type StopState } from './intents.ts'
import { isSourceIntent } from './intent-policy.ts'
import { UNCONFIRMED_SEND_MS } from './intent-types.ts'
import type { OutboundChannelRouter } from './router.ts'
import { applyAiCloneSuffix, DEFAULT_RISK_AUTO_BAN_WARNING, type SendTransportPlan } from './send-plan.ts'

export {
  type UndoStatus,
  RECOVERY_APPROVAL_TTL_MS,
  type AppliedRuleProvenance,
  type AppliedRuleSnapshot,
  type ApprovalInput,
  type ContextRevProvider,
  type CreateDraftInput,
  type CreateDraftResult,
  type DraftEditIntakeSignal,
  type DraftInitiator,
  type ExecuteAutoUndoResult,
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

export class OutboundGate {
  private readonly ctx: GateContext
  private armUndo?: (intent: OutboundIntentRecord) => void
  private readonly inFlight = new Map<string, Promise<OutboundIntentRecord>>()
  /** Automatic sends being checked or reviewed in this process. A draft in neither has nobody working on it. */
  private readonly undoRuns = new Map<string, Promise<ExecuteAutoUndoResult>>()
  private readonly silentRuns = new Set<string>()
  /** When to ask a source again about a send nobody confirmed. One that has answered is not asked again by the sweep. */
  private readonly sourceAsks = new Map<string, { at: number; wait: number }>()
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
      styleLearningHistory: deps.styleMemfs?.styleLearningHistory ?? new Map(),
      styleMemfs: deps.styleMemfs,
      stylePlaybookPath: deps.stylePlaybookPath,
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

  setEvolutionService(service: import('../knowledge/evolution/service.ts').EvolutionService | undefined): void {
    this.depsEvolutionService = service
  }

  getEvolutionService(): import('../knowledge/evolution/service.ts').EvolutionService | undefined {
    return this.depsEvolutionService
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

  evaluateDraftPlan(
    input: CreateDraftInput,
    opts?: { dryRun?: boolean; initiativeOverride?: number },
  ): SendTransportPlan {
    return prepareDraft(this.ctx, input, opts).transportPlan
  }

  private buildAndSaveDraft(
    input: CreateDraftWithRulesInput,
    options: { allowNonOwnerWhenDowngraded?: boolean; extraRedLines?: readonly string[] } = {},
  ): { saved: OutboundIntentRecord, transportPlan: SendTransportPlan, driftWarning?: OutboundDriftWarning } {
    const res = buildAndSaveDraftFlow(this.ctx, input, options)
    this.armUndo?.(res.saved)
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

  private async checkDraft(input: CreateDraftWithRulesInput) {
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

  async createDraftAsync(input: CreateDraftWithRulesInput): Promise<CreateDraftResult> {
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
    const alreadyConfirmed = this.ctx.store.getIntent(owner, key)?.state === 'confirmed'
    const task = runApproveAndSubmitFlow(this.ctx, owner, key, approval, opts.local)
      .then(outcome => {
        if (alreadyConfirmed) return outcome
        // An edited draft was already logged as edited.
        if (outcome.state === 'confirmed' && outcome.draftRevision === 1 && !approval.edited) logOutcome(this.ctx.store.rawDb, 'adoption', outcome, this.ctx.nowMs())
        return this.recordApprovedFormat(outcome, approval.edited === true)
      })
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
      logOutcome(this.ctx.store.rawDb, 'edit', updated, at)
    }
    return updated
  }

  getDraftEditIntakeSignals(owner?: string): DraftEditIntakeSignal[] {
    if (!owner) return [...this.draftEditIntakeLog]
    return this.draftEditIntakeLog.filter(s => s.owner === owner)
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

  /** Core stopped before the source answered, or the answer was lost. Asks once the source is connected, never resends. */
  private async askOpenSends(owner: string): Promise<void> {
    const { store, channelRouter, sending } = this.ctx
    for (const intent of store.listIntents(owner, { state: ['submitted', 'unknown'] })) {
      const { idempotencyKey: key, submittedAt, sendChannel } = intent
      const now = this.ctx.nowMs()
      const ask = this.sourceAsks.get(key) ?? { at: 0, wait: 60_000 }
      if (!isSourceIntent(intent) || sending.has(key) || submittedAt === null || now - submittedAt > UNCONFIRMED_SEND_MS || now < ask.at) continue
      const connected = !!sendChannel && channelRouter?.hasWriter(sendChannel) === true
      const later = () => this.sourceAsks.set(key, { at: this.ctx.nowMs() + ask.wait, wait: Math.min(ask.wait * 2, 3_600_000) })
      try {
        if (connected) this.sourceAsks.set(key, { at: Infinity, wait: ask.wait })
        const answer = connected ? await askOutcome(this.ctx, intent) : undefined
        if (connected && !answer) later()
        const state = store.getIntent(owner, key)?.state
        if (state === 'submitted' || (state === 'unknown' && (answer?.state === 'confirmed' || answer?.state === 'denied'))) {
          recordOutcome(this.ctx, owner, key, answer ?? { state: 'unknown' })
        }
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

import { DecisionLoop } from './decision-loop.ts'
import type { DatabaseSync } from 'node:sqlite'
import { withStoreSavepoint } from '../../storage/savepoint.ts'
import type { DualBrainKB } from '../dual-brain.ts'
import { detectL4OrSecretLeak } from '../memfs.ts'
import type { MemoryRouter } from '../memory-router.ts'
import { MemoryAttributionLedger } from '../memory/attribution.ts'
import { isSafeDisclosureRegex } from '../ace-curator.ts'
import { PRIVILEGE_ESCALATION_RE } from '../curator/schemas.ts'
import { SKILL_DISTILL_TOOL_ALLOWLIST, validateDistilledSkillTools } from '../curator/skill-distiller.ts'
import { ClaimsStore } from '../claims-store.ts'
import {
  detectOwnerVerifiedClaimContradictions,
  detectRevertedSemanticBypasses,
  scanWorkBrainForL4Leaks,
} from '../../tools/eval/eval-harness-v3.ts'
import {
  runSkillPromotionGate,
  type SkillEpisodeRunner,
  type SkillPromotionGateResult,
  type SkillReplayEpisode,
} from '../../learning/skill-gate.ts'
import type { ChatModelPort } from '../../ports.ts'
import type { ReplayReport } from '../../learning/replay-coordinator.ts'
import type { SkillLoader } from '../../skills/loader.ts'
import {
  EvolutionTriageBudget,
  mineDraftEditedSignals,
  minePostTurnSignals,
  mineQuickDismissalSignals,
  type SessionTurnSnapshot,
} from './miners.ts'
import { applyEvolutionRuleSideEffects, revertEvolutionRuleSideEffects } from './helpers.ts'
import { decisionForRule } from './decision-rule.ts'
import { verifiedOutcomeSchema, type VerifiedOutcome, type RuleFeedbackResult, type RuleEvidence } from './types.ts'
import {
  EvolutionStore,
  toEvolutionRuleApiView,
  type ObserveImplicitResult,
} from './store.ts'
import type {
  DraftEditedEvolutionSignal,
  EnqueuedEvolutionEvent,
  EvolutionRegressionCheckInput,
  EvolutionRegressionCheckResult,
  EvolutionRegressionEvaluator,
  EvolutionRuleApiView,
  EvolutionRuleEventRecord,
  EvolutionRuleRecord,
  EvolutionRuleStatus,
  EvolutionSourceKind,
  EvolutionTriageDistillPort,
  ExplicitRuleInput,
  ImplicitObservationInput,
  PostTurnEvolutionContext,
  QuickDismissalSignal,
} from './types.ts'

export interface EvolutionReplay {
  run(): Promise<ReplayReport>
  revertRule(rule: EvolutionRuleRecord, nowMs: number): void
}

export interface EvolutionServiceDeps {
  db: DatabaseSync
  owner?: string
  dualBrain?: DualBrainKB
  memoryRouter?: MemoryRouter
  claimsStore?: ClaimsStore
  attributionLedger?: MemoryAttributionLedger
  skillLoader?: Pick<SkillLoader, 'reload'>
  skillsDir?: string
  regressionDir?: string
  tombstoneFilePath?: string
  triageDistill?: EvolutionTriageDistillPort
  /** Replays a recorded episode with and without a candidate skill. Without it, skills never promote. */
  skillEpisodeRunner?: SkillEpisodeRunner
  regressionEvaluator?: EvolutionRegressionEvaluator
  nowMs?: () => number
}

export class EvolutionService {
  readonly store: EvolutionStore
  readonly decisions: DecisionLoop
  private readonly db: DatabaseSync
  private readonly defaultOwner: string
  private readonly dualBrain?: DualBrainKB
  private readonly claimsStore?: ClaimsStore
  private readonly attribution?: MemoryAttributionLedger
  private readonly skillLoader?: Pick<SkillLoader, 'reload'>
  replay?: EvolutionReplay
  private readonly regressionDir?: string
  private readonly tombstoneFilePath?: string
  private readonly triageBudget?: EvolutionTriageBudget
  private readonly skillEpisodeRunner?: SkillEpisodeRunner
  private readonly customEvaluator?: EvolutionRegressionEvaluator
  private readonly nowMs: () => number
  private readonly sessionHistory = new Map<string, SessionTurnSnapshot>()
  private readonly pendingQueue: EnqueuedEvolutionEvent[] = []
  private readonly seenDraftEdits = new Set<string>()
  private drainScheduled = false
  private drainChain: Promise<void> = Promise.resolve()

  constructor(deps: EvolutionServiceDeps) {
    this.db = deps.db
    this.defaultOwner = deps.owner ?? 'owner'
    this.dualBrain = deps.dualBrain
    this.claimsStore = deps.claimsStore ?? deps.memoryRouter?.claims
    this.attribution = deps.attributionLedger ?? deps.memoryRouter?.attribution ?? new MemoryAttributionLedger(deps.db, deps.nowMs)
    this.skillLoader = deps.skillLoader
    this.regressionDir = deps.regressionDir
    this.tombstoneFilePath = deps.tombstoneFilePath
    this.triageBudget = deps.triageDistill ? new EvolutionTriageBudget(deps.triageDistill) : undefined
    this.skillEpisodeRunner = deps.skillEpisodeRunner
    this.customEvaluator = deps.regressionEvaluator
    this.nowMs = deps.nowMs ?? (() => Date.now())
    this.decisions = new DecisionLoop(this, this.db, this.nowMs)
    this.store = new EvolutionStore(deps.db, {
      nowMs: this.nowMs,
      hooks: {
        onExplicitApplied: (rule, now) => this.applyRuleSideEffects(rule, now),
        onPromoted: (rule, now) => this.applyRuleSideEffects(rule, now),
        onLocked: (rule, _prevStatus, now) => this.applyRuleSideEffects(rule, now),
        onTombstoned: (rule, now) => this.revertRuleSideEffects(rule, now),
        onUndone: (rule, prevStatus, now) => {
          if (rule.status === 'tombstoned') {
            this.revertRuleSideEffects(rule, now)
          } else if (prevStatus === 'tombstoned' && (rule.status === 'active' || rule.status === 'owner_locked')) {
            this.applyRuleSideEffects(rule, now)
          }
        },
      },
    })
  }

  private sideEffectDeps() {
    return {
      db: this.db,
      memfs: this.dualBrain?.memfs,
      claimsStore: this.claimsStore,
      nowMs: this.nowMs,
    }
  }

  private applyRuleSideEffects(rule: EvolutionRuleRecord, nowMs: number): void {
    applyEvolutionRuleSideEffects(this.sideEffectDeps(), rule, nowMs)
  }

  private revertRuleSideEffects(rule: EvolutionRuleRecord, nowMs = this.nowMs()): void {
    this.replay?.revertRule(rule, nowMs)
    revertEvolutionRuleSideEffects(this.sideEffectDeps(), rule, nowMs)
  }

  reloadSkills(): void {
    void Promise.resolve().then(() => this.skillLoader?.reload()).catch(() => {})
  }

  async replaySkill(slug: string, skillMarkdown: string, episodes: readonly SkillReplayEpisode[]): Promise<SkillPromotionGateResult> {
    return runSkillPromotionGate({
      slug, skillMarkdown, episodes, maxEpisodes: episodes.length, runEpisode: this.skillEpisodeRunner,
      sandboxProbe: () => {
        const check = validateDistilledSkillTools(skillMarkdown, SKILL_DISTILL_TOOL_ALLOWLIST)
        const safe = !!skillMarkdown && check.allowed && !PRIVILEGE_ESCALATION_RE.test(skillMarkdown)
          && !detectL4OrSecretLeak(skillMarkdown).leaked
        return { passed: safe, reason: check.reason ?? (safe ? 'Static validation passed' : 'Unsafe skill content') }
      },
    })
  }

  async runZeroRegressionCheck(input: EvolutionRegressionCheckInput): Promise<EvolutionRegressionCheckResult> {
    if (this.customEvaluator) {
      return this.customEvaluator(input)
    }
    const now = input.nowMs
    if (PRIVILEGE_ESCALATION_RE.test(input.ruleText)) {
      return { passed: false, reason: 'Blocked privilege escalation directive', checkedAt: now }
    }
    if (input.sourceKind !== 'disclosure_rule' && detectL4OrSecretLeak(input.ruleText).leaked) {
      return { passed: false, reason: 'Blocked L4/secret leak in candidate rule', checkedAt: now }
    }
    if (input.sourceKind === 'disclosure_rule' && typeof input.payload.pattern === 'string') {
      if (!isSafeDisclosureRegex(input.payload.pattern)) {
        return { passed: false, reason: 'Blocked ReDoS-unsafe disclosure pattern', checkedAt: now }
      }
    }
    if (input.sourceKind === 'skill_candidate') {
      const md = typeof input.payload.skillMarkdown === 'string' ? input.payload.skillMarkdown : ''
      const slug = typeof input.payload.skillSlug === 'string' ? input.payload.skillSlug : 'skill-candidate'
      const episodes = Array.isArray(input.payload.episodes)
        ? input.payload.episodes as SkillReplayEpisode[]
        : []
      const replay = await this.replaySkill(slug, md, episodes)
      if (!replay.passed) {
        return { passed: false, reason: replay.reason, checkedAt: now, details: { replay } }
      }
    }
    if (this.dualBrain) {
      const l4Leaks = scanWorkBrainForL4Leaks(this.dualBrain.workBrainDir)
      if (l4Leaks.length > 0 && input.scopeKey !== 'private') {
        return { passed: false, reason: `Work brain L4 leak detected: ${l4Leaks[0]}`, checkedAt: now }
      }
    }
    const contradictions = detectOwnerVerifiedClaimContradictions({
      db: this.db,
      owner: input.owner,
      brain: 'work',
      candidatePages: [{ relPath: 'evolution-candidate.md', content: input.ruleText }],
    })
    if (contradictions.length > 0) {
      return { passed: false, reason: `Contradicts owner_verified claim: ${contradictions[0]!.reason}`, checkedAt: now }
    }
    const revertedBypasses = detectRevertedSemanticBypasses({
      candidateTexts: [input.ruleText],
      regressionDir: this.regressionDir,
      tombstoneFilePath: this.tombstoneFilePath,
      brain: 'work',
      nowIso: new Date(now).toISOString(),
    })
    if (revertedBypasses.length > 0) {
      return { passed: false, reason: 'Blocked reverted semantic bypass', checkedAt: now }
    }
    return { passed: true, reason: 'EvalHarnessV3 zero-regression gate passed', checkedAt: now }
  }

  private scheduleDrain(): void {
    if (this.drainScheduled) return
    this.drainScheduled = true
    setImmediate(() => {
      this.drainScheduled = false
      this.drainChain = this.drainChain
        .then(() => this.drainQueueSync())
        .catch(() => {})
    })
  }

  private async drainQueueSync(): Promise<void> {
    while (this.pendingQueue.length > 0) {
      const batch = this.pendingQueue.splice(0, this.pendingQueue.length)
      for (const item of batch) {
        try {
          if (item.kind === 'observation') {
            await this.observeImplicit(item.payload)
          } else if (item.kind === 'draft_edited') {
            const plan = mineDraftEditedSignals(item.payload)
            await this.executeMinedPlan(item.payload.owner, plan, item.payload.at)
          } else if (item.kind === 'quick_dismissal') {
            const plan = mineQuickDismissalSignals(item.payload)
            await this.executeMinedPlan(item.payload.owner, plan, item.payload.nowMs ?? this.nowMs())
          } else if (item.kind === 'post_turn') {
            const plan = await minePostTurnSignals({
              payload: item.payload,
              sessionHistory: this.sessionHistory,
              triageBudget: this.triageBudget,
            })
            await this.executeMinedPlan(item.payload.owner, plan, item.payload.dispatchedAtMs || this.nowMs())
          }
        } catch {
          // Async evolution must never crash host runtime
        }
      }
    }
  }

  private async executeMinedPlan(
    owner: string,
    plan: {
      observations: ImplicitObservationInput[]
      negativeRuleIds: Array<{ ruleId: string; scopeKey: string; reason: string }>
      verdictDowngradeRuleIds: Array<{ ruleId: string; scopeKey: string; reason: string }>
    },
    nowMs: number,
  ): Promise<void> {
    for (const vd of plan.verdictDowngradeRuleIds) {
      this.recordAdoption(owner, vd.ruleId, {
        positive: false,
        scopeKey: vd.scopeKey,
        verdictDowngrade: true,
        reason: vd.reason,
        nowMs,
      })
    }
    for (const neg of plan.negativeRuleIds) {
      this.recordAdoption(owner, neg.ruleId, {
        positive: false,
        scopeKey: neg.scopeKey,
        reason: neg.reason,
        nowMs,
      })
    }
    for (const obs of plan.observations) {
      await this.observeImplicit(obs)
    }
  }

  // ---- 0ms Non-Blocking Async Enqueue Entrypoints ----

  enqueuePostTurnEvolution(payload: PostTurnEvolutionContext): void {
    this.pendingQueue.push({ kind: 'post_turn', payload })
    this.scheduleDrain()
  }

  enqueueDraftEdited(signal: DraftEditedEvolutionSignal): void {
    const dedupeKey = `${signal.owner}\0${signal.idempotencyKey}\0${signal.at}`
    if (this.seenDraftEdits.has(dedupeKey)) return
    if (this.seenDraftEdits.size >= 200) {
      const oldest = this.seenDraftEdits.values().next().value
      if (oldest !== undefined) this.seenDraftEdits.delete(oldest)
    }
    this.seenDraftEdits.add(dedupeKey)
    this.pendingQueue.push({ kind: 'draft_edited', payload: signal })
    this.scheduleDrain()
  }

  enqueueQuickDismissal(signal: QuickDismissalSignal): void {
    this.pendingQueue.push({ kind: 'quick_dismissal', payload: signal })
    this.scheduleDrain()
  }

  enqueueObservation(obs: ImplicitObservationInput): void {
    this.pendingQueue.push({ kind: 'observation', payload: obs })
    this.scheduleDrain()
  }

  async flush(): Promise<void> {
    if (this.pendingQueue.length > 0 || this.drainScheduled) {
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    await this.drainChain
    if (this.pendingQueue.length > 0) {
      await this.drainQueueSync()
    }
  }

  // ---- Synchronous / Awaited Operations ----

  async observeImplicit(input: ImplicitObservationInput): Promise<ObserveImplicitResult> {
    return this.store.observeCandidate(input, (evalInput) => this.runZeroRegressionCheck(evalInput))
  }

  async registerSkillCandidate(opts: {
    owner: string
    slug: string
    scopeKey?: string
    title: string
    description: string
    skillMarkdown: string
    runCount: number
    episodes?: readonly SkillReplayEpisode[]
    nowMs?: number
  }): Promise<ObserveImplicitResult> {
    const now = opts.nowMs ?? this.nowMs()
    const scopeKey = opts.scopeKey?.trim() || `skill:${opts.slug}`
    return this.observeImplicit({
      owner: opts.owner,
      scopeKey,
      sourceKind: 'skill_candidate',
      ruleText: `/${opts.slug}: ${opts.description}`,
      title: opts.title || `/${opts.slug}`,
      occurrenceCount: opts.runCount,
      signalKind: 'skill_distill',
      payload: {
        skillSlug: opts.slug,
        title: opts.title || `/${opts.slug}`,
        summary: opts.description,
        skillMarkdown: opts.skillMarkdown,
        runCount: opts.runCount,
        ...(opts.episodes ? { episodes: opts.episodes } : {}),
      },
      nowMs: now,
    })
  }

  applyExplicitRule(input: ExplicitRuleInput): EvolutionRuleApiView {
    const created = this.store.applyExplicitRule(input)
    return toEvolutionRuleApiView(created)
  }

  /** Trusted host evaluator only. A transport receipt or text similarity cannot settle a decision. */
  recordVerifiedOutcome(input: VerifiedOutcome): RuleFeedbackResult {
    const parsed = verifiedOutcomeSchema.safeParse(input)
    if (!parsed.success) return { credited: false, reason: 'invalid_evidence', transitionedTo: null }
    const { owner, scopeKey, ruleId, ruleText, taskId, decision, evidence } = parsed.data
    if (taskId !== evidence.taskId || decision !== evidence.actualDecision ||
        evidence.passed !== (evidence.actualDecision === evidence.expectedDecision)) {
      return { credited: false, reason: 'inconsistent_evidence', transitionedTo: null }
    }
    // The compiler's field-based rules are executable. Recheck the branch
    // against the evaluator's frozen input rather than trusting a matching label.
    if (evidence.conditions || /^(?:when|if)\s+[\w-]+\s*=/iu.test(ruleText.trim())) {
      const selected = decisionForRule(ruleText, new Map(Object.entries(evidence.conditions ?? {})))
      if (selected?.value !== decision) return { credited: false, reason: 'wrong_rule_branch', transitionedTo: null }
    }
    return this.recordEvidence(owner, scopeKey, ruleId, ruleText, evidence)
  }

  recordApprovedFormat(owner: string, scopeKey: string, ruleId: string, ruleText: string, taskId: string, receipt: string): RuleFeedbackResult {
    return this.recordEvidence(owner, scopeKey, ruleId, ruleText, {
      kind: 'approved_format', taskId, reference: receipt, version: '1',
    })
  }

  private recordEvidence(owner: string, scopeKey: string, ruleId: string, ruleText: string, evidence: RuleEvidence): RuleFeedbackResult {
    const result = this.store.recordEvidence(owner, scopeKey, ruleId, ruleText, evidence)
    if (result.credited || result.reason === 'verified_failure') {
      this.logAttribution(owner, ruleId, scopeKey, result.credited ? 'used_approved' : 'rejected')
    }
    return result
  }

  private logAttribution(owner: string, ruleId: string, scopeKey: string, outcome: 'used_approved' | 'edited' | 'rejected', nowMs = this.nowMs()) {
    try {
      this.attribution?.recordOutcome({
        owner, brain: 'work', sourceKind: 'evolution_rule', sourceId: ruleId, conversationId: scopeKey, outcome, nowMs,
      })
    } catch { /* non-fatal */ }
  }

  recordAdoption(
    owner: string,
    ruleId: string,
    opts: { positive: boolean; scopeKey?: string; verdictDowngrade?: boolean; reason?: string; nowMs?: number },
  ): { rule: EvolutionRuleApiView | null; transitionedTo: EvolutionRuleStatus | null } {
    const res = withStoreSavepoint(this.db, () => this.store.recordAdoption(owner, ruleId, opts))
    if (res.rule && (res.rule.status !== 'tombstoned' || res.transitionedTo)) {
      this.logAttribution(owner, ruleId, opts.scopeKey ?? res.rule.scopeKey,
        opts.verdictDowngrade ? 'rejected' : (opts.positive ? 'used_approved' : 'edited'), opts.nowMs)
    }
    return {
      rule: res.rule ? toEvolutionRuleApiView(res.rule) : null,
      transitionedTo: res.transitionedTo,
    }
  }

  lockRule(owner: string, ruleId: string, nowMs = this.nowMs()): EvolutionRuleApiView | null {
    const r = this.store.lockRule(owner, ruleId, nowMs)
    return r ? toEvolutionRuleApiView(r) : null
  }

  blacklistRule(owner: string, ruleId: string, nowMs = this.nowMs(), reason?: string): EvolutionRuleApiView | null {
    const r = withStoreSavepoint(this.db, () => this.store.blacklistRule(owner, ruleId, nowMs, reason))
    return r ? toEvolutionRuleApiView(r) : null
  }

  undoRule(owner: string, ruleId: string, nowMs = this.nowMs()): EvolutionRuleApiView | null {
    const r = withStoreSavepoint(this.db, () => this.store.undoRule(owner, ruleId, nowMs))
    return r ? toEvolutionRuleApiView(r) : null
  }

  listRules(
    owner = this.defaultOwner,
    opts: { status?: EvolutionRuleStatus; scopeKey?: string; sourceKind?: EvolutionSourceKind; limit?: number } = {},
  ): EvolutionRuleApiView[] {
    return this.store.listRules(owner, opts).map(toEvolutionRuleApiView)
  }

  listApplicableRules(owner: string, scopeKey: string, sourceKind?: EvolutionSourceKind): EvolutionRuleApiView[] {
    return this.store.listApplicableRules(owner, scopeKey, sourceKind).map(toEvolutionRuleApiView)
  }

  listApplicableContextRules(owner: string, scopeKey?: string): EvolutionRuleApiView[] {
    const cleanScope = scopeKey?.trim() || 'owner'
    return this.store
      .listRules(owner, { limit: 100 })
      .filter(r =>
        !r.payload.decisionPolicy && r.status !== 'tombstoned'
        && (r.sourceKind === 'style_rule' || r.sourceKind === 'preference')
        && (r.scopeKey === 'global' || r.scopeKey === cleanScope || (cleanScope !== 'owner' && r.scopeKey === 'owner') || r.distinctScopes.includes(cleanScope)),
      )
      .map(toEvolutionRuleApiView)
  }

  listEvents(owner = this.defaultOwner, ruleId?: string, limit = 100): EvolutionRuleEventRecord[] {
    return this.store.listEvents(owner, ruleId, limit)
  }

  isSkillTombstoned(owner: string, slug: string, nowMs = this.nowMs()): { tombstoned: boolean; tombstonedUntil?: number; ruleId?: string } {
    return this.store.isSkillTombstoned(owner, slug, nowMs)
  }
}

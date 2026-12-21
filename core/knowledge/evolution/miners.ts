import { detectL4OrSecretLeak } from '../memfs.ts'
import { compileContrastivePreferenceSync } from '../curator/contrastive-compiler.ts'
import { analyzeDraftEditDiff, isPublicSafeStyleRule } from '../curator/style-learner.ts'
import { SKILL_DISTILL_TOOL_ALLOWLIST } from '../curator/skill-distiller.ts'
import { normalizeTrajectoryPatternSlug } from '../curator/pattern-slug.ts'
import { matchesAllowedToolPattern } from '../../skills/loader.ts'
import { normalizeImplicitScopeKey } from './store.ts'
import {
  QUICK_DISMISSAL_DWELL_MS,
  type DraftEditedEvolutionSignal,
  type EvolutionTriageDistillPort,
  type ImplicitObservationInput,
  type PostTurnEvolutionContext,
  type QuickDismissalSignal,
} from './types.ts'

const NEGATION_FOLLOWUP_RE =
  /(?:不对|错了|不是这样|不是这个|不要这样|别这样|搞错了|弄错了|理解错了|重来|重新(?:来|写|生成|查|试)|别用|不要用|别再|不要再|以后|下次|记住|应该用|改用|wrong|incorrect|not what i (?:asked|meant|wanted)|try again|redo|retry|stop doing|don't do|never again|always use|from now on)/iu

const SENSITIVE_TEXT_HINT_RE =
  /(?:脱敏|红线|保密|机密|内部|薪资|报价|底价|secret|token|password|api[_-]?key|redact|confidential|private|\bL4\b)/iu

export interface SessionTurnSnapshot {
  question: string
  answer: string
  scopeKey: string
  appliedRuleIds: string[]
  atMs: number
}

export interface MinedSignalPlan {
  observations: ImplicitObservationInput[]
  negativeRuleIds: Array<{ ruleId: string; scopeKey: string; reason: string }>
  verdictDowngradeRuleIds: Array<{ ruleId: string; scopeKey: string; reason: string }>
  skillTrajectoryReady: boolean
}

export function isAllowlistedEvolutionTool(toolName: string): boolean {
  const clean = toolName.trim()
  if (!clean) return false
  if (/\b(?:sh|bash|zsh|shell|exec|eval|sudo|run_command|run_shell|spawn_shell)\b/iu.test(clean)) {
    return false
  }
  return SKILL_DISTILL_TOOL_ALLOWLIST.some(pat => matchesAllowedToolPattern(clean, pat))
}

export function mineDraftEditedSignals(
  signal: Omit<DraftEditedEvolutionSignal, 'diff' | 'publicSafeRules' | 'citedSources'> &
    Partial<Pick<DraftEditedEvolutionSignal, 'diff' | 'publicSafeRules' | 'citedSources'>>,
): MinedSignalPlan {
  const scopeKey = normalizeImplicitScopeKey(signal.scopeKey)
  const diff = signal.diff ?? analyzeDraftEditDiff(signal.originalText, signal.editedText)
  const observations: ImplicitObservationInput[] = []
  const nowMs = signal.at || Date.now()

  for (const red of diff.sensitiveRedactions) {
    if (!red.trim()) continue
    observations.push({
      owner: signal.owner,
      scopeKey,
      sourceKind: 'disclosure_rule',
      ruleText: red.trim(),
      title: '敏感信息脱敏规则',
      isSensitiveRedaction: true,
      signalKind: 'draft_edited',
      payload: {
        idempotencyKey: signal.idempotencyKey,
        summary: red.trim(),
        action: 'redact',
      },
      nowMs,
    })
  }

  const contrastiveCompiled = compileContrastivePreferenceSync({
    originalText: signal.originalText,
    editedText: signal.editedText,
    scopeKey,
  })
  const seen = new Set<string>()
  for (const c of contrastiveCompiled) {
    const rule = c.ruleText.trim()
    if (!rule || seen.has(rule)) continue
    if (detectL4OrSecretLeak(rule).leaked) continue
    seen.add(rule)
    const sourceKind =
      c.category === 'disclosure_redaction'
        ? 'disclosure_rule'
        : c.category === 'tone_and_structure'
          ? 'style_rule'
          : 'preference'
    observations.push({
      owner: signal.owner,
      scopeKey,
      sourceKind,
      ruleText: rule,
      title: rule.slice(0, 64),
      ...(sourceKind === 'disclosure_rule' ? { isSensitiveRedaction: true } : {}),
      signalKind: 'draft_edited',
      payload: {
        idempotencyKey: signal.idempotencyKey,
        summary: rule,
        category: c.category,
        publicSafe: sourceKind === 'style_rule' && isPublicSafeStyleRule(rule),
      },
      nowMs,
    })
  }

  const styleRules = [
    ...diff.toneTrims,
    ...diff.formattingShifts,
    ...(diff.structuralPrinciples ?? []),
  ]
  const fallbackRules = styleRules.length > 0
    ? styleRules
    : (diff.isInstanceSpecificOnly ? [] : diff.summaryRules)
  for (const rawRule of fallbackRules) {
    const rule = rawRule.trim()
    if (!rule || seen.has(rule)) continue
    seen.add(rule)
    if (diff.sensitiveRedactions.includes(rule)) continue
    if (detectL4OrSecretLeak(rule).leaked) continue
    const publicSafe = isPublicSafeStyleRule(rule)
    observations.push({
      owner: signal.owner,
      scopeKey,
      sourceKind: 'style_rule',
      ruleText: rule,
      title: rule.slice(0, 64),
      signalKind: 'draft_edited',
      payload: {
        idempotencyKey: signal.idempotencyKey,
        summary: rule,
        publicSafe,
      },
      nowMs,
    })
  }

  const negativeRuleIds = (signal.appliedRuleIds ?? []).map(ruleId => ({
    ruleId,
    scopeKey,
    reason: 'draft_edited',
  }))

  return {
    observations,
    negativeRuleIds,
    verdictDowngradeRuleIds: [],
    skillTrajectoryReady: false,
  }
}

export function mineQuickDismissalSignals(signal: QuickDismissalSignal): MinedSignalPlan {
  if (!Number.isFinite(signal.dwellMs) || signal.dwellMs >= QUICK_DISMISSAL_DWELL_MS) {
    return { observations: [], negativeRuleIds: [], verdictDowngradeRuleIds: [], skillTrajectoryReady: false }
  }
  const scopeKey = normalizeImplicitScopeKey(signal.scopeKey)
  const nowMs = signal.nowMs ?? Date.now()
  const catLabel = (signal.category ?? '').trim() || scopeKey
  const ruleText = `Suppress or defer low-value proactive cards for ${catLabel} (quick-dismissed < 2.5s)`

  const observations: ImplicitObservationInput[] = [{
    owner: signal.owner,
    scopeKey,
    sourceKind: 'preference',
    ruleText,
    title: `低噪降频: ${catLabel}`,
    signalKind: 'quick_dismissal',
    payload: {
      dwellMs: signal.dwellMs,
      ...(signal.ref ? { ref: signal.ref } : {}),
      ...(signal.category ? { category: signal.category } : {}),
      ...(signal.note ? { note: signal.note } : {}),
      summary: ruleText,
    },
    nowMs,
  }]

  const negativeRuleIds = signal.ruleId
    ? [{ ruleId: signal.ruleId, scopeKey, reason: `quick_dismissal_${Math.round(signal.dwellMs)}ms` }]
    : []

  return {
    observations,
    negativeRuleIds,
    verdictDowngradeRuleIds: [],
    skillTrajectoryReady: false,
  }
}

export function extractDeterministicCorrectionRule(question: string): {
  sourceKind: 'style_rule' | 'disclosure_rule' | 'preference'
  ruleText: string
  isSensitiveRedaction: boolean
} | null {
  const cleaned = question.trim().replace(/\s+/gu, ' ')
  if (cleaned.length < 4) return null
  if (detectL4OrSecretLeak(cleaned).leaked && !SENSITIVE_TEXT_HINT_RE.test(cleaned)) {
    return null
  }
  const isSensitive = SENSITIVE_TEXT_HINT_RE.test(cleaned)
  if (isSensitive) {
    return {
      sourceKind: 'disclosure_rule',
      ruleText: cleaned.slice(0, 240),
      isSensitiveRedaction: true,
    }
  }
  const isStyle = /语气|风格|简洁|字数|格式|标题|列表|bullet|tone|concise|format|style/iu.test(cleaned)
  return {
    sourceKind: isStyle ? 'style_rule' : 'preference',
    ruleText: cleaned.slice(0, 240),
    isSensitiveRedaction: false,
  }
}

export class EvolutionTriageBudget {
  private dayBucket = ''
  private usedToday = 0
  private readonly port?: EvolutionTriageDistillPort

  constructor(port?: EvolutionTriageDistillPort) {
    this.port = port
  }

  private resolveDay(nowMs: number): string {
    return new Date(nowMs).toISOString().slice(0, 10)
  }

  canSpend(nowMs: number): boolean {
    if (!this.port) return false
    const quota = Math.max(0, Math.floor(this.port.dailyQuota ?? 20))
    const day = this.resolveDay(nowMs)
    if (this.dayBucket !== day) {
      this.dayBucket = day
      this.usedToday = 0
    }
    return this.usedToday < quota
  }

  async distillRuleText(params: {
    question: string
    previousAnswer?: string
    failedCallsAndFixes?: ReadonlyArray<{ tool: string; error: string; fix?: string }>
    nowMs: number
  }): Promise<{ ruleText: string; sourceKind: 'style_rule' | 'preference' } | null> {
    if (!this.port || !this.canSpend(params.nowMs)) return null
    const day = this.resolveDay(params.nowMs)
    if (this.dayBucket !== day) {
      this.dayBucket = day
      this.usedToday = 0
    }
    this.usedToday += 1
    try {
      const resp = await this.port.model.turn({
        usageContext: { origin: 'reading', stage: 'digest', purpose: 'learn_rule' },
        instructions: 'Distill a single concise reusable rule (<= 120 chars) as JSON {"ruleText": string, "sourceKind": "style_rule" | "preference"} or {"skip": true}.',
        messages: [{
          role: 'user',
          content: JSON.stringify({
            question: params.question.slice(0, 400),
            previousAnswer: (params.previousAnswer ?? '').slice(0, 240),
            failedCallsAndFixes: (params.failedCallsAndFixes ?? []).slice(0, 3),
          }),
        }],
        tools: [],
        sensitivity: 'normal',
        timeoutMs: 5_000,
      })
      const match = /\{[\s\S]*\}/u.exec(resp.text)
      if (!match) return null
      const parsed = JSON.parse(match[0]) as { skip?: boolean; ruleText?: unknown; sourceKind?: unknown }
      if (parsed.skip || typeof parsed.ruleText !== 'string' || !parsed.ruleText.trim()) return null
      const ruleText = parsed.ruleText.trim().slice(0, 240)
      if (detectL4OrSecretLeak(ruleText).leaked) return null
      const sourceKind = parsed.sourceKind === 'style_rule' ? 'style_rule' : 'preference'
      return { ruleText, sourceKind }
    } catch {
      return null
    }
  }
}

export async function minePostTurnSignals(params: {
  payload: PostTurnEvolutionContext
  sessionHistory: Map<string, SessionTurnSnapshot>
  triageBudget?: EvolutionTriageBudget
}): Promise<MinedSignalPlan> {
  const { payload, sessionHistory, triageBudget } = params
  const nowMs = payload.dispatchedAtMs || Date.now()
  const scopeKey = normalizeImplicitScopeKey(payload.scopeKey ?? payload.sessionId)
  const observations: ImplicitObservationInput[] = []
  const negativeRuleIds: Array<{ ruleId: string; scopeKey: string; reason: string }> = []
  const verdictDowngradeRuleIds: Array<{ ruleId: string; scopeKey: string; reason: string }> = []

  const sessionKey = `${payload.owner}\0${payload.sessionId}`
  const prevTurn = sessionHistory.get(sessionKey)

  const hasVerdictDowngrade = payload.verdictDowngrade === true
    || payload.validationOutcome === 'degraded'
    || payload.violations.length > 0
  if (hasVerdictDowngrade) {
    for (const rid of payload.appliedRuleIds ?? []) {
      verdictDowngradeRuleIds.push({
        ruleId: rid,
        scopeKey,
        reason: payload.violations[0]?.code ?? 'verdict_degraded',
      })
    }
  }

  const isNegationFollowup = NEGATION_FOLLOWUP_RE.test(payload.question)
  if (isNegationFollowup) {
    const prevRules = prevTurn?.appliedRuleIds ?? []
    for (const rid of [...new Set([...prevRules, ...(payload.appliedRuleIds ?? [])])]) {
      negativeRuleIds.push({ ruleId: rid, scopeKey, reason: 'negation_followup_retry' })
    }
    const det = extractDeterministicCorrectionRule(payload.question)
    let minedText = det?.ruleText
    let minedKind = det?.sourceKind ?? 'preference'
    const isSensitiveRedaction = det?.isSensitiveRedaction ?? false

    if (!isSensitiveRedaction && triageBudget?.canSpend(nowMs)) {
      const distilled = await triageBudget.distillRuleText({
        question: payload.question,
        previousAnswer: prevTurn?.answer,
        nowMs,
      })
      if (distilled) {
        minedText = distilled.ruleText
        minedKind = distilled.sourceKind
      }
    }

    if (minedText) {
      observations.push({
        owner: payload.owner,
        scopeKey,
        sourceKind: minedKind,
        ruleText: minedText,
        title: minedText.slice(0, 64),
        isSensitiveRedaction,
        signalKind: 'negation_followup',
        payload: {
          sessionId: payload.sessionId,
          runId: payload.runId,
          summary: minedText,
          previousQuestion: prevTurn?.question?.slice(0, 160),
        },
        nowMs,
      })
    }
  }

  for (const item of payload.failedCallsAndFixes ?? []) {
    const tool = (item.tool ?? '').trim()
    const error = (item.error ?? '').trim()
    const fix = (item.fix ?? '').trim()
    if (!tool || !error || !fix) continue
    if (!isAllowlistedEvolutionTool(tool)) continue
    if (detectL4OrSecretLeak(`${tool} ${error} ${fix}`).leaked) continue
    const ruleText = `Tool recovery (${tool}): when "${error.slice(0, 80)}" occurs, apply fix: ${fix.slice(0, 120)}`
    observations.push({
      owner: payload.owner,
      scopeKey,
      sourceKind: 'preference',
      ruleText,
      title: `工具纠偏: ${tool}`,
      signalKind: 'tool_error_recovery',
      payload: {
        tool,
        error: error.slice(0, 180),
        fix: fix.slice(0, 180),
        runId: payload.runId,
        summary: ruleText,
      },
      nowMs,
    })
  }

  const okTools = payload.toolCalls.filter(t => t.ok !== false && isAllowlistedEvolutionTool(t.name))
  const skillTrajectoryReady = payload.stoppedReason === 'completed'
    && !hasVerdictDowngrade
    && okTools.length >= 2
    && normalizeTrajectoryPatternSlug({ goal: payload.question, toolsUsed: okTools.map(t => t.name) }).length > 0

  if (sessionHistory.size >= 200) {
    const oldest = sessionHistory.keys().next().value
    if (oldest !== undefined) sessionHistory.delete(oldest)
  }
  sessionHistory.set(sessionKey, {
    question: payload.question,
    answer: payload.validatedAnswer || payload.rawAnswer,
    scopeKey,
    appliedRuleIds: [...(payload.appliedRuleIds ?? [])],
    atMs: nowMs,
  })

  return {
    observations,
    negativeRuleIds,
    verdictDowngradeRuleIds,
    skillTrajectoryReady,
  }
}

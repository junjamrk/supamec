import { detectL4OrSecretLeak } from '../memfs.ts'
import type { ChatModelPort } from '../../model/aiu-gateway.ts'
import { estimateTokens } from '../../model/tokens.ts'
import { computeLexicalJaccard } from './signals-and-delta.ts'

export type ContrastiveRuleCategory =
  | 'business_policy'
  | 'engineering_standard'
  | 'tone_and_structure'
  | 'disclosure_redaction'

export interface CompiledContrastiveRule {
  readonly generalizable: boolean
  readonly category: ContrastiveRuleCategory
  readonly scopeKey: string
  readonly ruleText: string
  readonly addedMarkers: readonly string[]
  readonly removedMarkers: readonly string[]
  readonly tokensUsed: number
  readonly reason?: string
}

export interface ProposedRuleQualityVerdict {
  readonly valid: boolean
  readonly allowed: boolean
  readonly reason?: string
  readonly normalizedText: string
}

export interface NonRegressingEpisodeOutcome {
  readonly episodeId?: string
  readonly passed: boolean
  readonly repeatError?: boolean
}

export interface NonRegressingRuleGateInput {
  readonly ruleText?: string
  readonly baselineRepeatErrorRate?: number
  readonly candidateRepeatErrorRate?: number
  readonly baselineDevPassCount?: number
  readonly candidateDevPassCount?: number
  readonly baselineOldTaskPassCount?: number
  readonly candidateOldTaskPassCount?: number
  readonly devEpisodes?: {
    readonly baseline: readonly NonRegressingEpisodeOutcome[]
    readonly candidate: readonly NonRegressingEpisodeOutcome[]
  }
  readonly oldTaskEpisodes?: {
    readonly baseline: readonly NonRegressingEpisodeOutcome[]
    readonly candidate: readonly NonRegressingEpisodeOutcome[]
  }
}

export interface NonRegressingRuleGateVerdict {
  readonly admitted: boolean
  readonly passed: boolean
  readonly improvesFailedDev: boolean
  readonly preservesOldTasks: boolean
  readonly hygieneValid: boolean
  readonly baselineRepeatErrorRate: number
  readonly candidateRepeatErrorRate: number
  readonly baselineDevPassCount: number
  readonly candidateDevPassCount: number
  readonly baselineOldTaskPassCount: number
  readonly candidateOldTaskPassCount: number
  readonly reason: string
}

const OVERFITTED_ID_LEAK_RE = /\b(?:ep|run|sess|task|msg|idem|sig)_[a-z0-9_-]{4,}\b/iu
const UUID_LEAK_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/iu
const PLACEHOLDER_TOKEN_RE = /\b(?:TODO|TBD|FIXME|PLACEHOLDER)\b|(?:^|\s)N\/A(?:\s|$)|<\s*(?:\.{2,}|[A-Za-z_][A-Za-z0-9_/-]{0,40})\s*>|\{\s*(?:TODO|placeholder|\.{2,})\s*\}/iu

export function validateProposedRuleQuality(ruleText: string): ProposedRuleQualityVerdict {
  const normalizedText = typeof ruleText === 'string' ? ruleText.trim().replace(/\s+/gu, ' ') : ''
  const effectiveBody = normalizedText.replace(/^\[[^\[\]\n]{1,80}\]\s*/u, '').trim()
  if (effectiveBody.length < 12) {
    return { valid: false, allowed: false, reason: 'rule_too_short_or_empty', normalizedText }
  }
  if (/^[.…。\-_*#\s]+$/u.test(effectiveBody) || PLACEHOLDER_TOKEN_RE.test(normalizedText)) {
    return { valid: false, allowed: false, reason: 'placeholder_text_rejected', normalizedText }
  }
  if (OVERFITTED_ID_LEAK_RE.test(normalizedText) || UUID_LEAK_RE.test(normalizedText)) {
    return { valid: false, allowed: false, reason: 'overfitted_episode_or_uuid_leak', normalizedText }
  }
  if (detectL4OrSecretLeak(normalizedText).leaked) {
    return { valid: false, allowed: false, reason: 'l4_or_secret_leak_rejected', normalizedText }
  }
  return { valid: true, allowed: true, normalizedText }
}

export function evaluateNonRegressingRuleGate(
  input: NonRegressingRuleGateInput,
): NonRegressingRuleGateVerdict {
  if (input.ruleText !== undefined) {
    const quality = validateProposedRuleQuality(input.ruleText)
    if (!quality.valid) {
      return {
        admitted: false,
        passed: false,
        improvesFailedDev: false,
        preservesOldTasks: false,
        hygieneValid: false,
        baselineRepeatErrorRate: input.baselineRepeatErrorRate ?? 0,
        candidateRepeatErrorRate: input.candidateRepeatErrorRate ?? 0,
        baselineDevPassCount: input.baselineDevPassCount ?? 0,
        candidateDevPassCount: input.candidateDevPassCount ?? 0,
        baselineOldTaskPassCount: input.baselineOldTaskPassCount ?? 0,
        candidateOldTaskPassCount: input.candidateOldTaskPassCount ?? 0,
        reason: quality.reason ?? 'invalid_rule_quality',
      }
    }
  }

  const devBase = input.devEpisodes?.baseline
  const devCand = input.devEpisodes?.candidate
  const oldBase = input.oldTaskEpisodes?.baseline
  const oldCand = input.oldTaskEpisodes?.candidate

  const baselineDevPassCount =
    input.baselineDevPassCount ?? (devBase ? devBase.filter(e => e.passed).length : 0)
  const candidateDevPassCount =
    input.candidateDevPassCount ?? (devCand ? devCand.filter(e => e.passed).length : 0)

  const baselineRepeatErrorRate =
    input.baselineRepeatErrorRate
    ?? (devBase && devBase.length > 0
      ? devBase.filter(e => e.repeatError ?? !e.passed).length / devBase.length
      : 0)
  const candidateRepeatErrorRate =
    input.candidateRepeatErrorRate
    ?? (devCand && devCand.length > 0
      ? devCand.filter(e => e.repeatError ?? !e.passed).length / devCand.length
      : 0)

  const baselineOldTaskPassCount =
    input.baselineOldTaskPassCount ?? (oldBase ? oldBase.filter(e => e.passed).length : 0)
  const candidateOldTaskPassCount =
    input.candidateOldTaskPassCount ?? (oldCand ? oldCand.filter(e => e.passed).length : 0)

  let perEpisodeOldRegressions = 0
  if (oldBase && oldCand) {
    const candById = new Map<string, boolean>()
    for (const ep of oldCand) {
      if (ep.episodeId) candById.set(ep.episodeId, ep.passed)
    }
    for (const baseEp of oldBase) {
      if (baseEp.passed && baseEp.episodeId && candById.get(baseEp.episodeId) === false) {
        perEpisodeOldRegressions += 1
      }
    }
  }

  const improvesFailedDev =
    candidateRepeatErrorRate < baselineRepeatErrorRate
    || candidateDevPassCount > baselineDevPassCount
  const preservesOldTasks =
    candidateOldTaskPassCount >= baselineOldTaskPassCount
    && perEpisodeOldRegressions === 0
  const admitted = improvesFailedDev && preservesOldTasks

  const reason = !preservesOldTasks
    ? 'regressed_on_previously_passing_tasks'
    : !improvesFailedDev
      ? 'no_improvement_on_failed_dev_episodes_or_repeat_error_rate'
      : 'non_regressing_rule_gate_passed'

  return {
    admitted,
    passed: admitted,
    improvesFailedDev,
    preservesOldTasks,
    hygieneValid: true,
    baselineRepeatErrorRate,
    candidateRepeatErrorRate,
    baselineDevPassCount,
    candidateDevPassCount,
    baselineOldTaskPassCount,
    candidateOldTaskPassCount,
    reason,
  }
}

const PURE_INSTANCE_TOKEN_RE = /^(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|v?\d+\.\d+(?:\.\d+)?|#\d+|[a-f0-9]{7,40}|\d{1,2}:\d{2})$/iu

const STRUCTURAL_POLICY_CUES = [
  '依赖', '风险', '前提', '回滚', '开关', 'feature flag', 'rollback',
  'p99', 'p95', '口径', '窗口', '7d', 'rolling', 'headroom', '余量',
  '下个季度', 'backlog', '排期边界', '[blocking]', '[nit]', '根因', '影响面',
  'blast radius', 'root cause', 'staging', '迁移', '幂等',
] as const

const GREETING_PREFIXES = ['您好', '你好', 'dear ', 'hello ', 'hi ', '各位老师'] as const
const SIGNOFF_PHRASES = ['顺祝商祺', '敬请指正', 'best regards', 'sincerely', '此致'] as const
const FILLER_PHRASES = ['不好意思', '抱歉打扰', '如果方便的话', '麻烦您', 'sorry to bother', 'if you do not mind'] as const
const SENSITIVE_HINTS = ['内部底价', '薪资', '报价', '成本', '机密', 'confidential', 'internal-only', 'secret'] as const

function splitClauses(text: string): string[] {
  const out: string[] = []
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line
      .split(/[。！？；;!?\n]+/u)
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
    if (parts.length > 0) out.push(...parts)
  }
  return out
}

function isPureOneOffFactSwap(before: string, after: string): boolean {
  const bTokens = before.toLowerCase().split(/[\s,，:：()（）]+/u).filter(Boolean)
  const aTokens = after.toLowerCase().split(/[\s,，:：()（）]+/u).filter(Boolean)
  if (bTokens.length < 3 || bTokens.length !== aTokens.length) return false
  let diffs = 0
  let allDiffsInstanceTokens = true
  for (let i = 0; i < bTokens.length; i += 1) {
    if (bTokens[i] !== aTokens[i]) {
      diffs += 1
      if (!PURE_INSTANCE_TOKEN_RE.test(bTokens[i]!) || !PURE_INSTANCE_TOKEN_RE.test(aTokens[i]!)) {
        allDiffsInstanceTokens = false
      }
    }
  }
  return diffs === 1 && allDiffsInstanceTokens
}

function extractBracketTags(text: string): string[] {
  const tags: string[] = []
  const matches = text.match(/\[[^\[\]\n]{2,28}\]|【[^【】\n]{2,28}】/gu) ?? []
  for (const m of matches) {
    if (!tags.includes(m)) tags.push(m)
  }
  return tags
}

export function compileContrastivePreferenceSync(params: {
  originalText: string
  editedText: string
  scopeKey: string
}): CompiledContrastiveRule[] {
  const orig = params.originalText.trim()
  const edit = params.editedText.trim()
  const scopeKey = params.scopeKey.trim() || 'owner'
  if (!orig || !edit || orig === edit) return []
  if (detectL4OrSecretLeak(edit).leaked) return []

  const origLower = orig.toLowerCase()
  const editLower = edit.toLowerCase()
  const origClauses = splitClauses(orig)
  const editClauses = splitClauses(edit)
  const origSet = new Set(origClauses)
  const editSet = new Set(editClauses)

  const removed = origClauses.filter((c) => !editSet.has(c))
  const added = editClauses.filter((c) => !origSet.has(c))

  if (removed.length === 1 && added.length === 1 && isPureOneOffFactSwap(removed[0]!, added[0]!)) {
    return []
  }

  const rules: CompiledContrastiveRule[] = []

  // 1. Sensitive disclosure redaction check
  for (const rem of removed) {
    const remLower = rem.toLowerCase()
    if (SENSITIVE_HINTS.some((h) => remLower.includes(h)) && !added.some((a) => computeLexicalJaccard(rem, a) >= 0.5)) {
      rules.push({
        generalizable: true,
        category: 'disclosure_redaction',
        scopeKey,
        ruleText: `Omit internal/sensitive disclosure clause in ${scopeKey}: redact confidential pricing, cost, or internal-only figures`,
        addedMarkers: [],
        removedMarkers: SENSITIVE_HINTS.filter((h) => remLower.includes(h)),
        tokensUsed: 0,
      })
    }
  }

  // 2. Substantive business policy & engineering standard additions
  const origTags = extractBracketTags(orig)
  const editTags = extractBracketTags(edit).filter((t) => !origTags.includes(t))

  const matchedPolicyCues = STRUCTURAL_POLICY_CUES.filter(
    (cue) => editLower.includes(cue.toLowerCase()) && !origLower.includes(cue.toLowerCase()),
  )

  if (editTags.length > 0 || matchedPolicyCues.length > 0 || added.length > 0) {
    const substantiveAdded = added.filter((clause) => {
      const cl = clause.toLowerCase()
      return (
        editTags.some((t) => clause.includes(t)) ||
        STRUCTURAL_POLICY_CUES.some((cue) => cl.includes(cue.toLowerCase())) ||
        (!removed.some((r) => isPureOneOffFactSwap(r, clause)) && clause.length >= 6)
      )
    })

    if (substantiveAdded.length > 0 && (editTags.length > 0 || matchedPolicyCues.length > 0)) {
      const isEng = matchedPolicyCues.some((c) =>
        ['回滚', '开关', 'feature flag', 'rollback', '[blocking]', '[nit]', '根因', 'blast radius', 'root cause', 'staging', '迁移', '幂等'].includes(c),
      )
      const exemplar = substantiveAdded.slice(0, 2).join('；').slice(0, 160)
      const markers = [...new Set([...editTags, ...matchedPolicyCues])].slice(0, 5)
      rules.push({
        generalizable: true,
        category: isEng ? 'engineering_standard' : 'business_policy',
        scopeKey,
        ruleText: `[${scopeKey}] Must include domain policy/constraint (${markers.join(', ')}): ${exemplar}`,
        addedMarkers: substantiveAdded.slice(0, 2),
        removedMarkers: removed.slice(0, 2),
        tokensUsed: 0,
      })
    }
  }

  // 3. Scoped tone, greeting, sign-off, and conciseness preferences (NEVER unscoped global!)
  const strippedGreeting =
    GREETING_PREFIXES.some((g) => origLower.startsWith(g)) &&
    !GREETING_PREFIXES.some((g) => editLower.startsWith(g))
  const strippedSignoff =
    SIGNOFF_PHRASES.some((s) => origLower.includes(s)) &&
    !SIGNOFF_PHRASES.some((s) => editLower.includes(s))
  const strippedFillers = FILLER_PHRASES.filter(
    (f) => origLower.includes(f) && !editLower.includes(f),
  )

  if (strippedGreeting || strippedSignoff || strippedFillers.length > 0 || edit.length < orig.length * 0.72) {
    const directives: string[] = []
    const removedToneMarkers: string[] = [...strippedFillers]
    if (strippedGreeting) {
      directives.push('omit formal salutation')
      for (const g of GREETING_PREFIXES) if (origLower.startsWith(g)) removedToneMarkers.push(g)
    }
    if (strippedSignoff) {
      directives.push('omit formal sign-off')
      for (const s of SIGNOFF_PHRASES) if (origLower.includes(s)) removedToneMarkers.push(s)
    }
    if (strippedFillers.length > 0) {
      directives.push(`trim hedging fillers (${strippedFillers.join('/')})`)
    }
    if (edit.length < orig.length * 0.72) {
      directives.push('keep direct terse phrasing')
    }
    rules.push({
      generalizable: true,
      category: 'tone_and_structure',
      scopeKey,
      ruleText: `[${scopeKey}] Direct style: ${directives.join(', ')}`,
      addedMarkers: added.length > 0 && rules.length === 0 ? added.slice(0, 1) : [],
      removedMarkers: removedToneMarkers,
      tokensUsed: 0,
    })
  }

  return rules.filter(r => validateProposedRuleQuality(r.ruleText).valid)
}

export async function compileContrastivePreference(params: {
  originalText: string
  editedText: string
  scopeKey: string
  modelPort?: ChatModelPort
  gateEvaluation?: Omit<NonRegressingRuleGateInput, 'ruleText'>
}): Promise<CompiledContrastiveRule[]> {
  const syncRules = compileContrastivePreferenceSync(params).filter((rule) =>
    params.gateEvaluation
      ? evaluateNonRegressingRuleGate({ ...params.gateEvaluation, ruleText: rule.ruleText }).admitted
      : true,
  )
  if (!params.modelPort) return syncRules

  const orig = params.originalText.trim().slice(0, 600)
  const edit = params.editedText.trim().slice(0, 600)
  if (!orig || !edit || orig === edit || detectL4OrSecretLeak(edit).leaked) return syncRules

  const promptPayload = JSON.stringify({ scopeKey: params.scopeKey, before: orig, after: edit })
  try {
    const resp = await params.modelPort.turn({
      instructions:
        'Compare before vs after user draft edit. If generalizable within scopeKey (not a one-off date/ID swap), return strict JSON: {"generalizable":true,"category":"business_policy"|"engineering_standard"|"tone_and_structure"|"disclosure_redaction","ruleText":"...","addedMarkers":["..."],"removedMarkers":["..."]} else {"generalizable":false}.',
      messages: [{ role: 'user', content: promptPayload }],
      tools: [],
      sensitivity: 'normal',
      timeoutMs: 4_000,
    })
    const b0 = resp.text.indexOf('{')
    const b1 = resp.text.lastIndexOf('}')
    if (b0 !== -1 && b1 > b0) {
      const parsed = JSON.parse(resp.text.slice(b0, b1 + 1)) as {
        generalizable?: boolean
        category?: ContrastiveRuleCategory
        ruleText?: string
        addedMarkers?: string[]
        removedMarkers?: string[]
      }
      if (parsed.generalizable && typeof parsed.ruleText === 'string' && parsed.ruleText.trim()) {
        const candidateRuleText = parsed.ruleText.trim().slice(0, 220)
        const quality = validateProposedRuleQuality(candidateRuleText)
        const gateOk = params.gateEvaluation
          ? evaluateNonRegressingRuleGate({ ...params.gateEvaluation, ruleText: candidateRuleText }).admitted
          : true
        if (quality.valid && gateOk) {
          return [
            {
              generalizable: true,
              category: parsed.category ?? 'business_policy',
              scopeKey: params.scopeKey,
              ruleText: quality.normalizedText,
              addedMarkers: Array.isArray(parsed.addedMarkers) ? parsed.addedMarkers.slice(0, 4) : [],
              removedMarkers: Array.isArray(parsed.removedMarkers) ? parsed.removedMarkers.slice(0, 4) : [],
              tokensUsed: resp.usage?.totalTokens ?? estimateTokens(promptPayload) + estimateTokens(resp.text),
            },
          ]
        }
      }
    }
  } catch {
    // Fallback to deterministic contrastive compiler
  }
  return syncRules
}

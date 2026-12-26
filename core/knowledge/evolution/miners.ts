import { detectL4OrSecretLeak } from '../memfs.ts'
import { SKILL_DISTILL_TOOL_ALLOWLIST } from '../curator/skill-distiller.ts'
import { matchesAllowedToolPattern } from '../../skills/loader.ts'
import { normalizeImplicitScopeKey } from './store.ts'
import type { ImplicitObservationInput, PostTurnEvolutionContext } from './types.ts'

export interface MinedSignalPlan {
  observations: ImplicitObservationInput[]
  verdictDowngradeRuleIds: Array<{ ruleId: string; scopeKey: string; reason: string }>
}

function isAllowlistedEvolutionTool(toolName: string): boolean {
  const clean = toolName.trim()
  if (!clean) return false
  if (/\b(?:sh|bash|zsh|shell|exec|eval|sudo|run_command|run_shell|spawn_shell)\b/iu.test(clean)) {
    return false
  }
  return SKILL_DISTILL_TOOL_ALLOWLIST.some(pat => matchesAllowedToolPattern(clean, pat))
}

/** What a finished turn recorded: the rules in use when its answer was not accepted, and tool errors with their fix. */
export function minePostTurnSignals(payload: PostTurnEvolutionContext): MinedSignalPlan {
  const nowMs = payload.dispatchedAtMs || Date.now()
  const scopeKey = normalizeImplicitScopeKey(payload.scopeKey ?? payload.sessionId)
  const observations: ImplicitObservationInput[] = []
  const verdictDowngradeRuleIds: MinedSignalPlan['verdictDowngradeRuleIds'] = []

  if (payload.verdictDowngrade === true || payload.validationOutcome === 'degraded' || payload.violations.length > 0) {
    for (const ruleId of payload.appliedRuleIds ?? []) {
      verdictDowngradeRuleIds.push({ ruleId, scopeKey, reason: payload.violations[0]?.code ?? 'verdict_degraded' })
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

  return { observations, verdictDowngradeRuleIds }
}

import { AUTO_UNDO_WINDOW_MS, type AutonomyAction, type AutonomyAudience, type ResolvedAutonomy, stricterLevel } from '../policy/autonomy.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import { OutboundError } from './intent-types.ts'
import type { SendTransportPlan } from './send-plan.ts'

/**
 * Applies the owner's autonomy matrix as a ceiling on an agent-initiated plan. An unset cell defers
 * to the scope override on the policy dials (which defaults to ask); a weak model caps either way.
 */
export function capPlanByAutonomy(
  policyGate: Pick<UnifiedPolicyGate, 'resolveAutonomy'> | undefined,
  owner: string,
  plan: SendTransportPlan,
  cell: { action: AutonomyAction, audience: AutonomyAudience },
): { plan: SendTransportPlan, autonomy?: ResolvedAutonomy } {
  if (!policyGate) return { plan }
  const autonomy = policyGate.resolveAutonomy(owner, cell.action, cell.audience, { defaultLevel: plan.level })
  if (autonomy.level === 'observe') {
    throw new OutboundError(403, 'p1_manual_only', `Autonomy for ${cell.action} to ${cell.audience} is observe-only`)
  }
  const level = stricterLevel(plan.level, autonomy.level)
  if (level === plan.level) return { plan, autonomy }
  if (level === 'auto_undo') {
    return {
      autonomy,
      plan: { ...plan, level, requiresHumanApproval: false, undoWindowMs: AUTO_UNDO_WINDOW_MS,
        downgradedFrom: plan.level, downgradedReason: 'autonomy_auto_undo' },
    }
  }
  const { undoWindowMs: _undo, ...rest } = plan
  return {
    autonomy,
    plan: {
      ...rest,
      level,
      requiresHumanApproval: true,
      appendAiCloneSuffix: false,
      suffix: '',
      jitterMs: 0,
      downgradedFrom: plan.level,
      downgradedReason: `autonomy_${autonomy.level}${autonomy.cappedBy.length ? `:${autonomy.cappedBy.join('+')}` : ''}`,
    },
  }
}

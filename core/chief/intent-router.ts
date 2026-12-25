import { z } from 'zod'
import {
  collectChiefHostFacts,
  hasIndependentVerificationReceipt,
  MUTATING_OR_HIGH_STAKES_CHIEF_TOOLS,
  shouldTriggerHardVerificationGate,
  type ChiefHostFacts,
} from './host-facts.ts'
import {
  buildChiefTurnContext,
  emitChiefPostTurnSignals,
  evaluateChiefBeforeToolCall,
  formatParameterizedTrajectorySteps,
} from './intent-helpers.ts'
import { estimateSemanticQueryUnits } from './lexicon-match.ts'

export {
  buildChiefTurnContext,
  collectChiefHostFacts,
  emitChiefPostTurnSignals,
  estimateSemanticQueryUnits,
  evaluateChiefBeforeToolCall,
  formatParameterizedTrajectorySteps,
  hasIndependentVerificationReceipt,
  MUTATING_OR_HIGH_STAKES_CHIEF_TOOLS,
  shouldTriggerHardVerificationGate,
  type ChiefHostFacts,
}

const executionMode = z.enum(['fast_path', 'parallel_readonly_swarm', 'generator_verifier_dag'])
export type ChiefExecutionMode = z.infer<typeof executionMode>

export interface ChiefIntentInput {
  question: string
  caller?: 'owner' | 'external' | 'subagent'
  toolNames?: readonly string[]
}

interface RoutingHint {
  mode: ChiefExecutionMode
  reason: string
  signals: string[]
  requiresVerification: boolean
  suggestedSubagentCount: number
  verifierRole?: string
}

type LocalPlan = RoutingHint & { status: 'planned'; confidence: number }
export type ChiefIntentClassification =
  | LocalPlan
  | (RoutingHint & { status: 'answered'; confidence: null })
  | (RoutingHint & { status: 'unavailable'; confidence: null; mode: 'fast_path' })

export function classifyChiefIntent(input: ChiefIntentInput): LocalPlan {
  // G2: Zero hardcoded regex or phrase-list swarm classification.
  // The Lead Agent enters its unified loop directly and decides whether to call tools inline,
  // consult orchestration SKILL.md playbooks, or delegate via invoke_subagent / run_workflow.
  return {
    status: 'planned',
    mode: 'fast_path',
    confidence: 0.9,
    reason: 'Lead Agent decides decomposition dynamically in unified loop',
    signals: ['lead_agent_decides'],
    requiresVerification: false,
    suggestedSubagentCount: 0,
  }
}

export class IntentRouter {
  classify(input: ChiefIntentInput): LocalPlan {
    return classifyChiefIntent(input)
  }
}

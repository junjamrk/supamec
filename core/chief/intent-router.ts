import { z } from 'zod'
import type { ChatModelPort, ModelPort } from '../ports.ts'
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
import type { SensitivityLevel } from './tools.ts'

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
  hasCodeEditIntent?: boolean
  hasOutboundIntent?: boolean
  hasMultiSourceResearch?: boolean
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

/**
 * Retired legacy dead fields `shouldSpawn` and `spawnMode` (`G2`).
 * Decomposition is decided dynamically by the Lead Agent guided by built-in orchestration `SKILL.md` playbooks.
 */
export interface RecommendedHarnessPlan {
  mode: ChiefExecutionMode
  requiresVerification: boolean
  verifierRole?: string
  readOnlyWorkers: boolean
}

export function classifyChiefIntent(input: ChiefIntentInput): LocalPlan {
  if (input.hasCodeEditIntent === true || input.hasOutboundIntent === true) {
    return {
      status: 'planned',
      mode: 'generator_verifier_dag',
      confidence: 0.95,
      reason: 'Caller supplied explicit mutating or outbound intent flag',
      signals: ['explicit_mutating_flag'],
      requiresVerification: true,
      suggestedSubagentCount: 2,
      verifierRole: 'verifier',
    }
  }
  if (input.hasMultiSourceResearch === true) {
    return {
      status: 'planned',
      mode: 'parallel_readonly_swarm',
      confidence: 0.92,
      reason: 'Caller supplied explicit multi-source research flag',
      signals: ['explicit_multisource_flag'],
      requiresVerification: false,
      suggestedSubagentCount: 3,
    }
  }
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

  async classifyAsync(
    input: ChiefIntentInput,
    _opts: {
      triageModel?: ChatModelPort | ModelPort
      sensitivity?: SensitivityLevel
      firstParty?: boolean
      timeoutMs?: number
      session?: string
      signal?: AbortSignal
    } = {},
  ): Promise<ChiefIntentClassification> {
    // G2: Zero pre-routing LLM overhead or regex swarm classification in TurnContextStage.
    // The Lead Agent enters its unified loop in 0ms and decides decomposition dynamically.
    return classifyChiefIntent(input)
  }

  recommendHarnessPlan(classification: ChiefIntentClassification): RecommendedHarnessPlan {
    if (classification.mode === 'generator_verifier_dag') {
      return {
        mode: 'generator_verifier_dag',
        requiresVerification: true,
        verifierRole: classification.verifierRole ?? 'verifier',
        readOnlyWorkers: false,
      }
    }
    if (classification.mode === 'parallel_readonly_swarm') {
      return {
        mode: 'parallel_readonly_swarm',
        requiresVerification: classification.requiresVerification,
        readOnlyWorkers: true,
      }
    }
    return {
      mode: 'fast_path',
      requiresVerification: classification.requiresVerification,
      readOnlyWorkers: true,
    }
  }

  formatRoutingHint(classification: ChiefIntentClassification): string {
    if (classification.status === 'unavailable') return ''
    return [
      `<orchestration_guidance hint="${classification.mode}">`,
      'You (Lead Agent) own decomposition. Use only host-granted tools and built-in orchestration skills (`read_skill`):',
      '- Direct lookups, memory queries, or local drafts: call read/KB/desk tools directly without spawning helpers.',
      '- Delegated work: call `list_agent_specs` to inspect available assistants (including writable isolated-worktree coding assistants), then `invoke_subagent` (reuse `sessionId` via `send_message` for follow-ups).',
      '- Multi-source research or generator->verifier DAGs: consult `multi-source-research` or `worktree-generator-verifier` skills and use `run_workflow` or `invoke_subagent` (`tasks` / `worktree`).',
      '- Host Verification Gate (`HOST_FACTS`): Any mutating/high-stakes execution automatically enforces an independent `VerificationReceipt` (`verifierSessionId !== claimedBySessionId`).',
      '</orchestration_guidance>',
    ].join('\n')
  }
}

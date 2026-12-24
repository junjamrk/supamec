import type { ChatModelPort, ChatTurnMessage } from '../../ports.ts'
import type { ExtractedSafetyMetadata, LcmContextManager } from '../lcm.ts'
import type {
  DurableToolCheckpoint,
  DurableToolStatus,
  DurableTranscriptMessage,
  ModelPromptContext,
  TranscriptAppend,
  ToolReplayPolicy,
} from '../schema.ts'

export type { ToolReplayPolicy }

export interface DurableLoopStore {
  appendTranscriptMessage(
    sessionId: string,
    msg: TranscriptAppend,
    nowMs?: number,
  ): number
  loadTranscript(sessionId: string, modelScope?: string): DurableTranscriptMessage[]
  beginToolCheckpoint(input: {
    sessionId: string
    toolCallId: string
    toolName: string
    argsJson: string
    replayPolicy: ToolReplayPolicy
    nowMs?: number
  }): void
  completeToolCheckpoint(input: {
    sessionId: string
    toolCallId: string
    status: Exclude<DurableToolStatus, 'pending'>
    resultJson?: string | null
    errorMessage?: string | null
    nowMs?: number
  }): void
  getToolCheckpoint(sessionId: string, toolCallId: string): DurableToolCheckpoint | null
  getSession?(sessionId: string): {
    turns?: number
    inputTokens?: number
    cachedInputTokens?: number
    outputTokens?: number
    usedTokens?: number
    costUsd?: number
  } | null
}

export interface HarnessLoopTool {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  /** Replay safety on crash recovery. Defaults strictly to `'unsafe'` when omitted. */
  readonly replay?: ToolReplayPolicy
  /** Optional flag for backwards-compat execution aliases that should not duplicate model tool definitions. */
  readonly hiddenFromModel?: boolean
  execute(
    params: Record<string, unknown>,
    ctx: { toolCallId: string; signal?: AbortSignal },
  ): Promise<unknown> | unknown
}

export function resolveToolReplayPolicy(tool: { replay?: ToolReplayPolicy; readOnly?: boolean }): ToolReplayPolicy {
  if (tool.replay === 'safe' || tool.replay === 'unsafe') return tool.replay
  return tool.readOnly === true ? 'safe' : 'unsafe'
}

export type HarnessLoopEvent =
  | { type: 'turn_start'; turn: number }
  | { type: 'text_delta'; delta: string }
  | { type: 'reasoning_delta'; delta: string }
  | { type: 'tool_start'; toolName: string; toolCallId: string; args: unknown }
  | { type: 'tool_end'; toolName: string; toolCallId: string; result: unknown; isError: boolean; elapsedMs: number }
  | { type: 'tool_replayed'; toolName: string; toolCallId: string }
  | { type: 'tool_interrupted'; toolName: string; toolCallId: string }
  | {
      type: 'context_compacted'
      level: 'soft_70' | 'hard_85'
      estimatedTokensBefore: number
      estimatedTokensAfter: number
      clearedToolResults: number
      summarizedMessages: number
    }
  | {
      type: 'turn_end'
      turn: number
      usage: { input: number; cachedInput: number; output: number; total: number; costUsd?: number }
    }
  | { type: 'completed'; text: string; turns: number; totalTokens: number; resumed: boolean }
  | { type: 'aborted'; reason: string }
  | { type: 'error'; message: string }

export interface ModelCostPricing {
  readonly inputPerMillionUsd: number
  readonly outputPerMillionUsd: number
  readonly cachedInputPerMillionUsd?: number
}

const DEFAULT_MODEL_COST_PRICING: ReadonlyArray<{ prefix: string; pricing: ModelCostPricing }> = [
  { prefix: 'claude-opus', pricing: { inputPerMillionUsd: 15.0, outputPerMillionUsd: 75.0, cachedInputPerMillionUsd: 1.5 } },
  { prefix: 'claude-sonnet', pricing: { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0, cachedInputPerMillionUsd: 0.3 } },
  { prefix: 'claude-haiku', pricing: { inputPerMillionUsd: 0.8, outputPerMillionUsd: 4.0, cachedInputPerMillionUsd: 0.08 } },
  { prefix: 'gpt-5', pricing: { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10.0, cachedInputPerMillionUsd: 0.25 } },
  { prefix: 'gpt-4o-mini', pricing: { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6, cachedInputPerMillionUsd: 0.075 } },
  { prefix: 'gpt-4', pricing: { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10.0, cachedInputPerMillionUsd: 1.25 } },
  { prefix: 'o3', pricing: { inputPerMillionUsd: 2.0, outputPerMillionUsd: 8.0, cachedInputPerMillionUsd: 0.5 } },
  { prefix: 'o4-mini', pricing: { inputPerMillionUsd: 1.1, outputPerMillionUsd: 4.4, cachedInputPerMillionUsd: 0.275 } },
  { prefix: 'gemini-2.5-pro', pricing: { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10.0, cachedInputPerMillionUsd: 0.31 } },
  { prefix: 'gemini-2.5-flash', pricing: { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6, cachedInputPerMillionUsd: 0.0375 } },
  { prefix: 'deepseek', pricing: { inputPerMillionUsd: 0.27, outputPerMillionUsd: 1.1, cachedInputPerMillionUsd: 0.07 } },
]

export function resolveTurnCostUsd(
  modelId: string,
  usage: { input: number; cachedInput: number; output: number; costTotal?: number },
  customPricing?: Record<string, ModelCostPricing>,
): number {
  if (typeof usage.costTotal === 'number' && Number.isFinite(usage.costTotal) && usage.costTotal > 0) {
    return usage.costTotal
  }
  const tokens = usage.input + usage.cachedInput + usage.output
  if (tokens <= 0) return 0
  const lower = modelId.toLowerCase()
  const baseName = lower.includes('/') ? lower.slice(lower.indexOf('/') + 1) : lower
  let pricing: ModelCostPricing | undefined =
    customPricing?.[modelId] ?? customPricing?.[lower] ?? customPricing?.[baseName]
  if (!pricing) {
    pricing = DEFAULT_MODEL_COST_PRICING.find(
      (entry) => lower.startsWith(entry.prefix) || baseName.startsWith(entry.prefix),
    )?.pricing
  }
  if (!pricing) {
    pricing = { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0, cachedInputPerMillionUsd: 0.3 }
  }
  const cachedRate = pricing.cachedInputPerMillionUsd ?? pricing.inputPerMillionUsd * 0.25
  const raw =
    (usage.input * pricing.inputPerMillionUsd +
      usage.cachedInput * cachedRate +
      usage.output * pricing.outputPerMillionUsd) /
    1_000_000
  return Math.round(raw * 1e9) / 1e9
}

export interface HarnessAgentLoopOptions {
  sessionId: string
  usagePurpose?: 'chief' | 'assistant'
  runId?: string
  model: string
  effort?: 'low' | 'medium' | 'high' | 'max'
  systemPrompt?: string
  modelContext?: ModelPromptContext
  stylePlaybook?: string
  sensitivity?: 'normal' | 'l4' | 'unknown'
  modelPort: ChatModelPort
  tools?: readonly HarnessLoopTool[]
  initialMessages?: readonly ChatTurnMessage[]
  durableStore?: DurableLoopStore
  lcm?: LcmContextManager
  initialCounters?: {
    turns?: number
    inputTokens?: number
    cachedInputTokens?: number
    outputTokens?: number
    totalTokens?: number
    costUsd?: number
  }
  maxTurns?: number
  budgetTokens?: number
  budgetCostUsd?: number
  /** Live per-turn run/external cost ceiling probe (re-evaluated dynamically so live updates/null clears take effect immediately). */
  isExternalCostBudgetExceeded?: (sessionCostUsd: number) => boolean
  priorCostUsd?: number
  modelPricing?: Record<string, ModelCostPricing>
  timeoutMs?: number
  contextWindowTokens?: number
  compactionThreshold70?: number
  compactionThreshold85?: number
  keepRecentMessages?: number
  nowMs?: () => number
  /** Optional formatter applied to serialized tool outputs before feeding back to the LLM (e.g. truncation + meter). */
  formatToolOutput?: (raw: string, meta: { turn: number; toolName: string; toolCallId: string }) => string
  onSafetyMetadataExtracted?: (meta: ExtractedSafetyMetadata, ctx: { toolName: string; toolCallId: string }) => void | Promise<void>
  onEvent?: (event: HarnessLoopEvent) => void | Promise<void>
  beforeToolCall?: (toolName: string, args: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>
  onTurnCompleteCheck?: (info: {
    turn: number
    maxTurns: number
    hasToolResults: boolean
    lastText: string
  }) => { action: 'end'; finalText?: string } | { action: 'steer'; prompt: string } | undefined
}

export interface HarnessAgentLoopResult {
  text: string
  turns: number
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  totalTokens: number
  costUsd?: number
  stoppedReason: 'completed' | 'max_turns' | 'budget_exceeded' | 'timeout' | 'aborted' | 'error'
  resumed: boolean
  replayedTools: string[]
  interruptedTools: string[]
  errorMessage?: string
}

export interface ContextCompactionResult {
  messages: ChatTurnMessage[]
  compacted: boolean
  level?: 'soft_70' | 'hard_85'
  estimatedTokensBefore: number
  estimatedTokensAfter: number
  clearedToolResults: number
  summarizedMessages: number
}

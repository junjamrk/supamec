import type { PromptResponse } from '@agentclientprotocol/sdk'
import { z } from 'zod'
import type { UsageReading } from '../../model/usage.ts'

// Only a prompt receipt describes the cost of this turn. A usage_update is
// a context-window snapshot and may include cumulative cost across turns.
const tokenCount = z.number().int().nonnegative().safe()
export const promptResult = z.object({
  stopReason: z.enum(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']),
})
const promptReceipt = z.object({
  usage: z.object({ inputTokens: tokenCount, outputTokens: tokenCount, cachedReadTokens: tokenCount.nullish() }),
})

export function promptUsage(response: PromptResponse | undefined): UsageReading {
  const receipt = promptReceipt.safeParse(response)
  if (!receipt.success) return { kind: 'unreported' }
  const { inputTokens: input, outputTokens: output, cachedReadTokens } = receipt.data.usage
  const cached = cachedReadTokens ?? 0
  if (cached > input || !Number.isSafeInteger(input + output)) return { kind: 'unreported' }
  return { kind: 'measured', input, output, cached, cacheReported: cachedReadTokens != null }
}

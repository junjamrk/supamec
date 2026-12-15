import { estimateTokens } from '../../model/tokens.ts'
import type { ChatTurnMessage } from '../../ports.ts'
import {
  extractSafetyMetadata,
  formatPreservedSafetyMetadataBlock,
  mergeAdjacentSameRoleMessages,
  mergeSafetyMetadata,
} from '../lcm.ts'
import type { ContextCompactionResult } from './types.ts'

function estimateTurnTokens(instructions: string, messages: readonly ChatTurnMessage[]): number {
  let total = estimateTokens(instructions)
  for (const m of messages) {
    if (m.role === 'user') {
      total += estimateTokens(m.content) + 4
    } else if (m.role === 'assistant') {
      total += estimateTokens(m.content) + 4
      if (m.toolCalls) {
        for (const tc of m.toolCalls) {
          total += estimateTokens(tc.name) + estimateTokens(tc.argumentsJson) + 4
        }
      }
    } else {
      total += estimateTokens(m.name) + estimateTokens(m.output) + 4
    }
  }
  return total
}

function adjustRecentSplitIndex(messages: readonly ChatTurnMessage[], targetIdx: number): number {
  let idx = Math.max(0, Math.min(messages.length, targetIdx))
  while (idx > 0 && idx < messages.length && messages[idx]!.role === 'tool') {
    idx -= 1
  }
  return idx
}

export function compactContextMessages(
  messages: readonly ChatTurnMessage[],
  opts: {
    instructions?: string
    contextWindowTokens?: number
    threshold70?: number
    threshold85?: number
    keepRecentMessages?: number
    observedInputTokens?: number
  } = {},
): ContextCompactionResult {
  const windowTokens = Math.max(1_000, opts.contextWindowTokens ?? 128_000)
  const threshold70 = opts.threshold70 ?? 0.70
  const threshold85 = opts.threshold85 ?? 0.85
  const keepRecent = Math.max(2, opts.keepRecentMessages ?? 6)
  const instructions = opts.instructions ?? ''

  const charEstimate = estimateTurnTokens(instructions, messages)
  const estimatedTokensBefore = Math.max(opts.observedInputTokens ?? 0, charEstimate)
  const ratio = estimatedTokensBefore / windowTokens

  if (ratio < threshold70 || messages.length <= keepRecent) {
    const merged = mergeAdjacentSameRoleMessages(messages)
    return {
      messages: merged,
      compacted: false,
      estimatedTokensBefore,
      estimatedTokensAfter: estimatedTokensBefore,
      clearedToolResults: 0,
      summarizedMessages: 0,
    }
  }

  // Tier 1 (70%): clear large historical tool results outside the recent window while preserving safety metadata
  const recentStartIdx = adjustRecentSplitIndex(messages, messages.length - keepRecent)
  let clearedToolResults = 0
  const tier1: ChatTurnMessage[] = messages.map((msg, idx) => {
    if (idx < recentStartIdx && msg.role === 'tool' && msg.output.length > 200) {
      clearedToolResults += 1
      const preserved = formatPreservedSafetyMetadataBlock(extractSafetyMetadata(msg.output, msg.name))
      return {
        ...msg,
        output: `[compacted tool result for ${msg.name} (${msg.output.length} chars); full record preserved in durable_transcript]${preserved ? `\n${preserved}` : ''}`,
      }
    }
    return msg
  })

  const afterTier1Tokens = estimateTurnTokens(instructions, tier1)
  const afterTier1Ratio = afterTier1Tokens / windowTokens

  if (afterTier1Ratio < threshold85 || tier1.length <= keepRecent + 1) {
    return {
      messages: mergeAdjacentSameRoleMessages(tier1),
      compacted: clearedToolResults > 0,
      ...(clearedToolResults > 0 ? { level: 'soft_70' as const } : {}),
      estimatedTokensBefore,
      estimatedTokensAfter: afterTier1Tokens,
      clearedToolResults,
      summarizedMessages: 0,
    }
  }

  // Tier 2 (85%): summarize middle turns into a deterministic state summary while preserving first user prompt & recent window
  const headCount = tier1[0]?.role === 'user' && recentStartIdx > 1 ? 1 : 0
  const middle = tier1.slice(headCount, recentStartIdx)
  if (middle.length === 0) {
    return {
      messages: tier1,
      compacted: clearedToolResults > 0,
      ...(clearedToolResults > 0 ? { level: 'soft_70' as const } : {}),
      estimatedTokensBefore,
      estimatedTokensAfter: afterTier1Tokens,
      clearedToolResults,
      summarizedMessages: 0,
    }
  }

  const userNotes: string[] = []
  const assistantNotes: string[] = []
  const toolsUsed = new Set<string>()
  for (const m of middle) {
    if (m.role === 'user' && m.content.trim()) {
      userNotes.push(m.content.trim().slice(0, 140))
    } else if (m.role === 'assistant') {
      if (m.content.trim()) assistantNotes.push(m.content.trim().slice(0, 140))
      for (const tc of m.toolCalls ?? []) toolsUsed.add(tc.name)
    } else if (m.role === 'tool') {
      toolsUsed.add(m.name)
    }
  }

  const middleMeta = mergeSafetyMetadata(
    ...middle.map((m) =>
      m.role === 'tool'
        ? extractSafetyMetadata(m.output, m.name)
        : extractSafetyMetadata(m.content),
    ),
  )
  const preservedMiddle = formatPreservedSafetyMetadataBlock(middleMeta)
  const summaryLines = [
    `[Compacted State Summary — ${middle.length} earlier messages preserved in durable_transcript]`,
    ...(userNotes.length > 0 ? [`- Earlier user instructions: ${userNotes.slice(-4).join(' | ')}`] : []),
    ...(toolsUsed.size > 0 ? [`- Tools invoked: ${[...toolsUsed].sort().join(', ')}`] : []),
    ...(assistantNotes.length > 0 ? [`- Key prior findings: ${assistantNotes.slice(-4).join(' | ')}`] : []),
    ...(preservedMiddle ? [preservedMiddle] : []),
  ]
  const summaryMessage: ChatTurnMessage = {
    role: 'user',
    content: summaryLines.join('\n'),
  }

  const compactedMessages = mergeAdjacentSameRoleMessages([
    ...tier1.slice(0, headCount),
    summaryMessage,
    ...tier1.slice(recentStartIdx),
  ])
  const estimatedTokensAfter = estimateTurnTokens(instructions, compactedMessages)
  return {
    messages: compactedMessages,
    compacted: true,
    level: 'hard_85',
    estimatedTokensBefore,
    estimatedTokensAfter,
    clearedToolResults,
    summarizedMessages: middle.length,
  }
}

export function sanitizeAndInjectStylePlaybook(systemPrompt: string, rawPlaybook?: string | null): string {
  if (!rawPlaybook) return systemPrompt
  const clean = rawPlaybook
    .replace(/<private_memory[^>]*>[\s\S]*?<\/private_memory>/giu, '')
    .replace(/<private[^>]*>[\s\S]*?<\/private>/giu, '')
    .replace(/^\s*\[private\].*$/gmu, '')
    .trim()
  if (!clean) return systemPrompt
  if (
    systemPrompt.includes('<style_playbook>') ||
    systemPrompt.includes('</style_playbook>') ||
    systemPrompt.includes(clean)
  ) {
    return systemPrompt
  }
  const block = `<style_playbook>\n${clean}\n</style_playbook>`
  return systemPrompt.trim() ? `${systemPrompt.trim()}\n\n${block}` : block
}

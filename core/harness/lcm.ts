import { z } from 'zod'
import { estimateTokens } from '../model/tokens.ts'
import type { ChatTurnMessage, ToolDefinitionSpec } from '../ports.ts'
import { mergeTaintTags, type DurableTranscriptMessage } from './schema.ts'
import type { HarnessStore, SummaryNodeRecord } from './store.ts'

export interface ExtractedCitation {
  claimId?: string
  source?: string
  title?: string
  quote?: string
  snippet?: string
}

export interface ExtractedSafetyMetadata {
  taintTags: string[]
  citations: Array<string | ExtractedCitation>
  draftKeys: string[]
}

const CITATION_STRING_RE = /\b(claim_[a-zA-Z0-9_-]{4,})\b/gu
const DRAFT_KEY_RE = /\b((?:draft|idemp)_[a-zA-Z0-9_-]{4,})\b/gu

export function mergeSafetyMetadata(
  ...items: readonly (Partial<ExtractedSafetyMetadata> | null | undefined)[]
): ExtractedSafetyMetadata {
  const taint: string[] = []
  const draftKeySet = new Set<string>()
  const citationMap = new Map<string, string | ExtractedCitation>()

  for (const item of items) {
    if (!item) continue
    if (Array.isArray(item.taintTags)) {
      taint.push(...item.taintTags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0))
    }
    if (Array.isArray(item.draftKeys)) {
      for (const dk of item.draftKeys) {
        if (typeof dk === 'string' && dk.trim()) {
          draftKeySet.add(dk.trim())
        }
      }
    }
    if (Array.isArray(item.citations)) {
      for (const c of item.citations) {
        if (typeof c === 'string') {
          const trimmed = c.trim()
          if (trimmed && !citationMap.has(`str:${trimmed}`)) {
            citationMap.set(`str:${trimmed}`, trimmed)
          }
        } else if (c && typeof c === 'object') {
          const rec = c as ExtractedCitation
          const key = rec.claimId
            ? `claim:${rec.claimId}`
            : `obj:${JSON.stringify({ s: rec.source, t: rec.title, q: rec.quote })}`
          if (!citationMap.has(key)) {
            citationMap.set(key, rec)
          }
        }
      }
    }
  }

  return {
    taintTags: mergeTaintTags([], taint),
    citations: [...citationMap.values()],
    draftKeys: [...draftKeySet].sort(),
  }
}

function collectMetadataFromValue(
  value: unknown,
  acc: {
    taintTags: string[]
    citations: Array<string | ExtractedCitation>
    draftKeys: string[]
  },
  depth = 0,
): void {
  if (depth > 5 || value === null || value === undefined) return
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        collectMetadataFromValue(parsed, acc, depth + 1)
        return
      } catch {
        // Fall through to regex extraction on raw text
      }
    }
    for (const m of trimmed.matchAll(CITATION_STRING_RE)) {
      if (m[1]) acc.citations.push(m[1])
    }
    for (const m of trimmed.matchAll(DRAFT_KEY_RE)) {
      if (m[1]) acc.draftKeys.push(m[1])
    }
    if (/\bsensitivity:l4\b/iu.test(trimmed) || /\bprivate-brain\b/iu.test(trimmed)) {
      acc.taintTags.push('sensitivity:l4')
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectMetadataFromValue(item, acc, depth + 1)
    }
    return
  }
  if (typeof value !== 'object') return

  const obj = value as Record<string, unknown>

  const rawTaint = obj.taintTags ?? obj.taint_tags
  if (Array.isArray(rawTaint)) {
    for (const t of rawTaint) {
      if (typeof t === 'string' && t.trim()) acc.taintTags.push(t.trim())
    }
  }
  if (typeof obj.sensitivity === 'string' && obj.sensitivity.trim()) {
    const sens = obj.sensitivity.trim().toLowerCase()
    if (sens === 'l4' || sens === 'unknown') {
      acc.taintTags.push(`sensitivity:${sens}`)
    }
  }

  for (const key of ['draftKey', 'draft_key', 'idempotencyKey', 'idempotency_key'] as const) {
    if (typeof obj[key] === 'string' && (obj[key] as string).trim()) {
      acc.draftKeys.push((obj[key] as string).trim())
    }
  }
  if (Array.isArray(obj.draftKeys)) {
    for (const dk of obj.draftKeys) {
      if (typeof dk === 'string' && dk.trim()) acc.draftKeys.push(dk.trim())
    }
  }

  for (const key of ['claimId', 'claim_id'] as const) {
    if (typeof obj[key] === 'string' && (obj[key] as string).trim()) {
      acc.citations.push({
        claimId: (obj[key] as string).trim(),
        ...(typeof obj.source === 'string' ? { source: obj.source } : {}),
        ...(typeof obj.title === 'string' ? { title: obj.title } : {}),
        ...(typeof obj.quote === 'string' ? { quote: obj.quote } : {}),
        ...(typeof obj.snippet === 'string' ? { snippet: obj.snippet } : {}),
      })
    }
  }

  for (const listKey of ['citations', 'citedClaims', 'claimIds', 'evidence'] as const) {
    const list = obj[listKey]
    if (!Array.isArray(list)) continue
    for (const c of list) {
      if (typeof c === 'string' && c.trim()) {
        acc.citations.push(c.trim())
      } else if (c && typeof c === 'object') {
        const rec = c as Record<string, unknown>
        acc.citations.push({
          ...(typeof rec.claimId === 'string' ? { claimId: rec.claimId } : {}),
          ...(typeof rec.claim_id === 'string' && typeof rec.claimId !== 'string' ? { claimId: rec.claim_id } : {}),
          ...(typeof rec.source === 'string' ? { source: rec.source } : {}),
          ...(typeof rec.title === 'string' ? { title: rec.title } : {}),
          ...(typeof rec.quote === 'string' ? { quote: rec.quote } : {}),
          ...(typeof rec.snippet === 'string' ? { snippet: rec.snippet } : {}),
        })
      }
    }
  }

  for (const [k, v] of Object.entries(obj)) {
    if (k === '_safetyMetadata' && v && typeof v === 'object') {
      collectMetadataFromValue(v, acc, depth + 1)
      continue
    }
    if (v && (typeof v === 'object' || typeof v === 'string')) {
      collectMetadataFromValue(v, acc, depth + 1)
    }
  }
}

/**
 * Extracts `{ taintTags, citations, draftKeys }` BEFORE any 8,000-char tool output
 * truncation occurs so safety & provenance metadata are never dropped.
 */
export function extractSafetyMetadata(rawOutput: unknown, toolName?: string): ExtractedSafetyMetadata {
  const acc: {
    taintTags: string[]
    citations: Array<string | ExtractedCitation>
    draftKeys: string[]
  } = {
    taintTags: [],
    citations: [],
    draftKeys: [],
  }

  collectMetadataFromValue(rawOutput, acc, 0)

  if (
    toolName &&
    (toolName === 'memory_search' ||
      toolName === 'memory_read' ||
      toolName === 'query_kb' ||
      toolName === 'query_knowledge_base')
  ) {
    const asText = typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput ?? '')
    if (/"sensitivity"\s*:\s*"l4"/iu.test(asText) || /private-brain/iu.test(asText)) {
      acc.taintTags.push('sensitivity:l4')
    }
  }

  return mergeSafetyMetadata(acc)
}

export function formatToolOutputWithMetadata(
  rawOutput: unknown,
  toolName?: string,
  maxChars = 8_000,
): {
  serialized: string
  truncated: boolean
  metadata: ExtractedSafetyMetadata
  checkpointJson: string
} {
  const fullSerialized =
    typeof rawOutput === 'string' ? rawOutput : (JSON.stringify(rawOutput) ?? 'null')
  const metadata = extractSafetyMetadata(rawOutput, toolName)
  const truncated = fullSerialized.length > maxChars
  const serialized = truncated
    ? `${fullSerialized.slice(0, maxChars)}\n... [truncated ${fullSerialized.length - maxChars} chars]`
    : fullSerialized

  let checkpointJson = serialized
  if (truncated) {
    checkpointJson = JSON.stringify({
      truncated: true,
      output: serialized,
      taintTags: metadata.taintTags,
      citations: metadata.citations,
      draftKeys: metadata.draftKeys,
      _safetyMetadata: metadata,
    })
  } else if (
    metadata.taintTags.length > 0 ||
    metadata.citations.length > 0 ||
    metadata.draftKeys.length > 0
  ) {
    try {
      const parsed = JSON.parse(serialized)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        checkpointJson = JSON.stringify({
          ...(parsed as Record<string, unknown>),
          _safetyMetadata: metadata,
        })
      }
    } catch {
      // Keep plain serialized string if non-JSON under limit
    }
  }

  return {
    serialized,
    truncated,
    metadata,
    checkpointJson,
  }
}

/**
 * Strictly merges adjacent same-role messages before sending to LLM APIs so providers
 * such as Anthropic never reject requests with HTTP 400 on consecutive user/assistant turns.
 */
export function mergeAdjacentSameRoleMessages(messages: readonly ChatTurnMessage[]): ChatTurnMessage[] {
  const out: ChatTurnMessage[] = []

  for (const msg of messages) {
    if (msg.role === 'user') {
      const prev = out[out.length - 1]
      if (prev && prev.role === 'user') {
        const joined = [prev.content, msg.content].filter((s) => s.length > 0).join('\n\n')
        out[out.length - 1] = { role: 'user', content: joined }
      } else {
        out.push({ role: 'user', content: msg.content })
      }
      continue
    }

    if (msg.role === 'assistant') {
      const prev = out[out.length - 1]
      if (prev && prev.role === 'assistant') {
        const mergedText = [prev.content, msg.content].filter((s) => s.length > 0).join('\n\n')
        const mergedCalls = [
          ...(prev.toolCalls ?? []),
          ...(msg.toolCalls ?? []),
        ]
        out[out.length - 1] = {
          role: 'assistant',
          content: mergedText,
          ...(mergedCalls.length > 0 ? { toolCalls: mergedCalls } : {}),
        }
      } else {
        out.push({
          role: 'assistant',
          content: msg.content,
          ...(msg.toolCalls && msg.toolCalls.length > 0 ? { toolCalls: [...msg.toolCalls] } : {}),
        })
      }
      continue
    }

    out.push({ ...msg })
  }

  return out
}

export function estimateChatTurnTokens(instructions: string, messages: readonly ChatTurnMessage[]): number {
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

export interface LcmCompactionEvent {
  node: SummaryNodeRecord
  level: number
  rollupNodesCreated: number
}

export interface LcmContextManagerOptions {
  store: HarnessStore
  sessionId: string
  contextWindowTokens?: number
  threshold70?: number
  keepRecentMessages?: number
  rollupThreshold?: number
  summarizer?: (promptText: string, level: number) => Promise<string> | string
  now?: () => number
  onCompacted?: (ev: LcmCompactionEvent) => void | Promise<void>
}

export class LcmContextManager {
  private readonly store: HarnessStore
  private readonly sessionId: string
  private readonly contextWindowTokens: number
  private readonly threshold70: number
  private readonly keepRecentMessages: number
  private readonly rollupThreshold: number
  private readonly summarizer: (promptText: string, level: number) => Promise<string> | string
  private readonly now: () => number
  private readonly onCompacted?: (ev: LcmCompactionEvent) => void | Promise<void>
  private pendingCompaction: Promise<SummaryNodeRecord | null> | null = null

  constructor(opts: LcmContextManagerOptions) {
    this.store = opts.store
    this.sessionId = opts.sessionId
    this.contextWindowTokens = Math.max(500, opts.contextWindowTokens ?? 128_000)
    this.threshold70 = opts.threshold70 ?? 0.70
    this.keepRecentMessages = Math.max(2, opts.keepRecentMessages ?? 6)
    this.rollupThreshold = Math.max(2, opts.rollupThreshold ?? 4)
    this.summarizer = opts.summarizer ?? defaultDeterministicSummarizer
    this.now = opts.now ?? (() => Date.now())
    this.onCompacted = opts.onCompacted
  }

  /**
   * Aligns split index backward so an assistant tool_calls turn and its tool outputs are never separated.
   */
  findToolCallAlignedSplit(messages: readonly DurableTranscriptMessage[], rawTargetIdx: number): number {
    let idx = Math.max(0, Math.min(messages.length, rawTargetIdx))
    while (idx > 0 && idx < messages.length && messages[idx]!.role === 'tool') {
      idx -= 1
    }
    if (
      idx > 0 &&
      idx < messages.length &&
      messages[idx - 1]!.role === 'assistant' &&
      (messages[idx - 1]!.toolCalls?.length ?? 0) > 0 &&
      messages[idx]!.role === 'tool'
    ) {
      idx -= 1
    }
    return idx
  }

  /**
   * Assembles the effective prompt message list from unparented LCM `summary_nodes`
   * followed by unsummarized recent transcript entries, Tier 1 folded stale tool outputs,
   * and strictly role-merged messages.
   */
  assembleMessages(
    instructions: string,
    transcript: readonly DurableTranscriptMessage[],
    opts: { observedInputTokens?: number } = {},
  ): {
    messages: ChatTurnMessage[]
    summaryNodes: SummaryNodeRecord[]
    estimatedTokens: number
    utilization: number
  } {
    const activeNodes = this.store.listSummaryNodes(this.sessionId, { unparentedOnly: true })
    const allNodes = activeNodes.length > 0 ? this.store.listSummaryNodes(this.sessionId) : []
    const maxSummarizedSeq = allNodes.reduce((acc, n) => Math.max(acc, n.endSeq), 0)

    const summaryMessages: ChatTurnMessage[] = activeNodes.map((node) => {
      const metaTags = Array.isArray(node.metadata.taintTags) ? (node.metadata.taintTags as string[]) : []
      const tagSuffix = metaTags.length > 0 ? ` [taint=${metaTags.join(',')}]` : ''
      return {
        role: 'user',
        content: `[LCM Summary node=${node.nodeId} L${node.level} seq=${node.startSeq}-${node.endSeq}${tagSuffix}]\n${node.summaryText}`,
      }
    })

    const tailTranscript = transcript.filter((m) => m.seq > maxSummarizedSeq)
    const rawTail = durableToChatTurnMessages(tailTranscript)

    // Tier 1: fold stale large tool outputs (> 200 chars) outside recent window
    const staleBoundary = Math.max(0, rawTail.length - this.keepRecentMessages)
    const foldedTail: ChatTurnMessage[] = rawTail.map((m, idx) => {
      if (idx < staleBoundary && m.role === 'tool' && m.output.length > 200) {
        return {
          ...m,
          output: `[LCM Tier-1 folded tool result for ${m.name} (${m.output.length} chars); use lcm_grep/lcm_expand if needed]`,
        }
      }
      return m
    })

    const merged = mergeAdjacentSameRoleMessages([...summaryMessages, ...foldedTail])
    const estimatedTokens = Math.max(
      opts.observedInputTokens ?? 0,
      estimateChatTurnTokens(instructions, merged),
    )
    return {
      messages: merged,
      summaryNodes: activeNodes,
      estimatedTokens,
      utilization: estimatedTokens / this.contextWindowTokens,
    }
  }

  /**
   * Schedules asynchronous compaction when context utilization reaches `threshold70` (default 70%).
   */
  scheduleAsyncCompaction(
    instructions: string,
    opts: { observedInputTokens?: number } = {},
  ): Promise<SummaryNodeRecord | null> {
    if (this.pendingCompaction) {
      return this.pendingCompaction
    }
    const transcript = this.store.loadTranscript(this.sessionId)
    const assembled = this.assembleMessages(instructions, transcript, opts)
    if (assembled.utilization < this.threshold70) {
      return Promise.resolve(null)
    }

    const work = this.compactOldestSpan(transcript).finally(() => {
      if (this.pendingCompaction === work) {
        this.pendingCompaction = null
      }
    })
    this.pendingCompaction = work
    return work
  }

  async flushPendingCompaction(): Promise<SummaryNodeRecord | null> {
    if (!this.pendingCompaction) return null
    return await this.pendingCompaction
  }

  /**
   * Summarizes the oldest contiguous tool-call-aligned unsummarized span in `durable_transcript`
   * into a `level = 0` `summary_nodes` row (without mutating `durable_transcript`), and synthesizes
   * `level = L + 1` parent DAG nodes whenever unparented nodes at level L reach `rollupThreshold`.
   */
  async compactOldestSpan(transcriptInput?: readonly DurableTranscriptMessage[]): Promise<SummaryNodeRecord | null> {
    const transcript = transcriptInput ?? this.store.loadTranscript(this.sessionId)
    const existingNodes = this.store.listSummaryNodes(this.sessionId)
    const maxSummarizedSeq = existingNodes.reduce((acc, n) => Math.max(acc, n.endSeq), 0)
    const unsummarized = transcript.filter((m) => m.seq > maxSummarizedSeq)

    if (unsummarized.length <= this.keepRecentMessages) {
      return null
    }

    const rawSplit = Math.max(1, unsummarized.length - this.keepRecentMessages)
    let splitIdx = this.findToolCallAlignedSplit(unsummarized, rawSplit)
    if (splitIdx <= 0) {
      // Ensure forward progress without splitting assistant->tool pairs
      splitIdx = Math.min(unsummarized.length - 2, rawSplit)
      while (splitIdx > 0 && unsummarized[splitIdx]?.role === 'tool') {
        splitIdx -= 1
      }
      if (splitIdx <= 0) return null
    }

    const span = unsummarized.slice(0, splitIdx)
    if (span.length === 0) return null

    const startSeq = span[0]!.seq
    const endSeq = span[span.length - 1]!.seq
    const metadata = this.extractSpanSafetyMetadata(span)
    const spanText = formatSpanForSummary(span)
    const summaryText = await this.summarizer(spanText, 0)
    const tokenCount = estimateTokens(summaryText)

    const node = this.store.insertSummaryNode({
      sessionId: this.sessionId,
      level: 0,
      childIds: [],
      summaryText,
      tokenCount,
      metadata: {
        taintTags: metadata.taintTags,
        citations: metadata.citations,
        draftKeys: metadata.draftKeys,
        messageCount: span.length,
      },
      startSeq,
      endSeq,
      nowMs: this.now(),
    })

    const rollupNodesCreated = await this.rollupDagIfNeeded()
    await this.onCompacted?.({
      node,
      level: 0,
      rollupNodesCreated,
    })
    return node
  }

  private async rollupDagIfNeeded(): Promise<number> {
    let created = 0
    for (let level = 0; level < 5; level += 1) {
      const unparented = this.store.listSummaryNodes(this.sessionId, {
        level,
        unparentedOnly: true,
      })
      if (unparented.length < this.rollupThreshold) {
        break
      }
      const batch = unparented.slice(0, this.rollupThreshold)
      const startSeq = batch.reduce((acc, n) => Math.min(acc, n.startSeq), batch[0]!.startSeq)
      const endSeq = batch.reduce((acc, n) => Math.max(acc, n.endSeq), batch[0]!.endSeq)
      const mergedMeta = mergeSafetyMetadata(
        ...batch.map((n) => n.metadata as Partial<ExtractedSafetyMetadata>),
      )
      const combinedText = batch
        .map((n) => `[${n.nodeId} L${n.level} seq=${n.startSeq}-${n.endSeq}]\n${n.summaryText}`)
        .join('\n\n')
      const summaryText = await this.summarizer(combinedText, level + 1)
      const parent = this.store.insertSummaryNode({
        sessionId: this.sessionId,
        level: level + 1,
        childIds: batch.map((b) => b.nodeId),
        summaryText,
        tokenCount: estimateTokens(summaryText),
        metadata: {
          taintTags: mergedMeta.taintTags,
          citations: mergedMeta.citations,
          draftKeys: mergedMeta.draftKeys,
          childCount: batch.length,
        },
        startSeq,
        endSeq,
        nowMs: this.now(),
      })
      this.store.linkSummaryChildren(batch.map((b) => b.nodeId), parent.nodeId)
      created += 1
    }
    return created
  }

  private extractSpanSafetyMetadata(span: readonly DurableTranscriptMessage[]): ExtractedSafetyMetadata {
    const collected: Partial<ExtractedSafetyMetadata>[] = []
    const callIds = new Set<string>()
    for (const msg of span) {
      collected.push(extractSafetyMetadata(msg.content, msg.toolName))
      if (msg.toolCallId) callIds.add(msg.toolCallId)
      if (msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          callIds.add(tc.callId)
          collected.push(extractSafetyMetadata(tc.argumentsJson, tc.name))
        }
      }
    }
    if (callIds.size > 0) {
      const ckpts = this.store.listToolCheckpoints(this.sessionId)
      for (const ckpt of ckpts) {
        if (!callIds.has(ckpt.toolCallId)) continue
        if (ckpt.resultJson) {
          collected.push(extractSafetyMetadata(ckpt.resultJson, ckpt.toolName))
        }
      }
    }
    return mergeSafetyMetadata(...collected)
  }

  getAggregatedPersistedSafetyMetadata(): ExtractedSafetyMetadata {
    const items: Partial<ExtractedSafetyMetadata>[] = []
    for (const node of this.store.listSummaryNodes(this.sessionId)) {
      items.push(node.metadata as Partial<ExtractedSafetyMetadata>)
    }
    for (const ckpt of this.store.listToolCheckpoints(this.sessionId)) {
      if (ckpt.resultJson) {
        items.push(extractSafetyMetadata(ckpt.resultJson, ckpt.toolName))
      }
    }
    return mergeSafetyMetadata(...items)
  }
}

export function durableToChatTurnMessages(transcript: readonly DurableTranscriptMessage[]): ChatTurnMessage[] {
  const out: ChatTurnMessage[] = []
  for (const row of transcript) {
    if (row.role === 'user') {
      out.push({ role: 'user', content: row.content })
    } else if (row.role === 'assistant') {
      out.push({
        role: 'assistant',
        content: row.content,
        ...(row.toolCalls && row.toolCalls.length > 0
          ? {
              toolCalls: row.toolCalls.map((tc) => ({
                callId: tc.callId,
                name: tc.name,
                argumentsJson: tc.argumentsJson,
              })),
            }
          : {}),
      })
    } else {
      out.push({
        role: 'tool',
        callId: row.toolCallId ?? `call_missing_${row.seq}`,
        name: row.toolName ?? 'tool',
        output: row.content,
      })
    }
  }
  return out
}

function formatSpanForSummary(span: readonly DurableTranscriptMessage[]): string {
  return span
    .map((m) => {
      const head =
        m.role === 'tool'
          ? `[seq=${m.seq} tool:${m.toolName ?? 'unknown'} callId=${m.toolCallId ?? ''}]`
          : m.toolCalls && m.toolCalls.length > 0
            ? `[seq=${m.seq} assistant tools=${m.toolCalls.map((t) => t.name).join(',')}]`
            : `[seq=${m.seq} ${m.role}]`
      const clipped = m.content.length > 400 ? `${m.content.slice(0, 400)}...` : m.content
      return `${head} ${clipped}`
    })
    .join('\n')
}

function defaultDeterministicSummarizer(promptText: string, level: number): string {
  const lines = promptText
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
  const preview = lines.slice(0, 8).map((l) => (l.length > 180 ? `${l.slice(0, 180)}...` : l))
  return `Summary(L${level}, ${lines.length} entries):\n${preview.join('\n')}`
}

// ---- Unified LCM Tool Definitions (`lcm_grep`, `lcm_describe`, `lcm_expand`) ----

export const lcmGrepSchema = z.object({
  sessionId: z.string().trim().min(1).optional(),
  query: z.string().trim().min(1),
  limit: z.number().int().min(1).max(100).default(20),
}).strict()

export const lcmDescribeSchema = z.object({
  nodeId: z.string().trim().min(1),
}).strict()

export const lcmExpandSchema = z.object({
  nodeId: z.string().trim().min(1).optional(),
  sessionId: z.string().trim().min(1).optional(),
  startSeq: z.number().int().min(1).optional(),
  endSeq: z.number().int().min(1).optional(),
  includeTranscript: z.boolean().default(true),
}).strict()

export interface LcmToolSpec<I = Record<string, unknown>> extends ToolDefinitionSpec {
  inputSchema: z.ZodType<I, z.ZodTypeDef, unknown>
  readOnly: true
  execute: (rawArgs: Record<string, unknown>, defaultSessionId?: string) => unknown
}

export function createLcmTools(store: HarnessStore): LcmToolSpec[] {
  return [
    {
      name: 'lcm_grep',
      description: 'Search across lossless durable_transcript history and LCM summary_nodes without losing compacted details.',
      readOnly: true,
      inputSchema: lcmGrepSchema,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string', description: 'Optional target sessionId; defaults to current session.' },
          query: { type: 'string', description: 'Substring to match across transcript and summary nodes.' },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
        required: ['query'],
      },
      execute: (rawArgs, defaultSessionId) => {
        const parsed = lcmGrepSchema.parse(rawArgs)
        const sessionId = parsed.sessionId ?? defaultSessionId
        if (!sessionId) {
          throw new Error('lcm_grep requires sessionId')
        }
        const res = store.grepTranscriptAndSummaries(sessionId, parsed.query, { limit: parsed.limit })
        return {
          sessionId,
          query: parsed.query,
          summaryMatches: res.summaryMatches.map((s) => ({
            nodeId: s.nodeId,
            level: s.level,
            startSeq: s.startSeq,
            endSeq: s.endSeq,
            summaryText: s.summaryText,
            metadata: s.metadata,
          })),
          transcriptMatches: res.transcriptMatches.map((t) => ({
            seq: t.seq,
            role: t.role,
            toolName: t.toolName ?? null,
            toolCallId: t.toolCallId ?? null,
            content: t.content,
          })),
        }
      },
    },
    {
      name: 'lcm_describe',
      description: 'Inspect metadata, seq bounds, parent/child DAG links, and safety metadata of an LCM summary node.',
      readOnly: true,
      inputSchema: lcmDescribeSchema,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          nodeId: { type: 'string' },
        },
        required: ['nodeId'],
      },
      execute: (rawArgs) => {
        const parsed = lcmDescribeSchema.parse(rawArgs)
        const node = store.getSummaryNode(parsed.nodeId)
        if (!node) {
          throw new Error(`Summary node not found: ${parsed.nodeId}`)
        }
        const children = node.childIds
          .map((id) => store.getSummaryNode(id))
          .filter((c): c is SummaryNodeRecord => c !== null)
          .map((c) => ({
            nodeId: c.nodeId,
            level: c.level,
            startSeq: c.startSeq,
            endSeq: c.endSeq,
            tokenCount: c.tokenCount,
          }))
        return {
          ...node,
          children,
        }
      },
    },
    {
      name: 'lcm_expand',
      description: 'Expand an LCM summary node or seq range back into child summary nodes and original durable_transcript turns.',
      readOnly: true,
      inputSchema: lcmExpandSchema,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          nodeId: { type: 'string' },
          sessionId: { type: 'string' },
          startSeq: { type: 'integer', minimum: 1 },
          endSeq: { type: 'integer', minimum: 1 },
          includeTranscript: { type: 'boolean' },
        },
      },
      execute: (rawArgs, defaultSessionId) => {
        const parsed = lcmExpandSchema.parse(rawArgs)
        if (parsed.nodeId) {
          const node = store.getSummaryNode(parsed.nodeId)
          if (!node) {
            throw new Error(`Summary node not found: ${parsed.nodeId}`)
          }
          const children = node.childIds
            .map((id) => store.getSummaryNode(id))
            .filter((c): c is SummaryNodeRecord => c !== null)
          const transcript = parsed.includeTranscript
            ? store.listTranscriptRange(node.sessionId, node.startSeq, node.endSeq)
            : []
          return {
            node,
            children,
            transcript,
          }
        }
        const sessionId = parsed.sessionId ?? defaultSessionId
        if (!sessionId || parsed.startSeq === undefined || parsed.endSeq === undefined) {
          throw new Error('lcm_expand requires nodeId or (sessionId, startSeq, endSeq)')
        }
        return {
          sessionId,
          startSeq: parsed.startSeq,
          endSeq: parsed.endSeq,
          transcript: store.listTranscriptRange(sessionId, parsed.startSeq, parsed.endSeq),
        }
      },
    },
  ]
}

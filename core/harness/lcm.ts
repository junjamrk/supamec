import type { ChatModelPort } from '../ports.ts'
import { estimateTokens } from '../model/tokens.ts'
import type { ChatTurnMessage } from '../ports.ts'
import type { DurableTranscriptMessage } from './schema.ts'
import type { HarnessStore, SummaryNodeRecord } from './store.ts'
import {
  assembleInheritedLcmPrefix,
  extractInheritedForkSafetyMetadata,
  resolveLcmForkAnchor,
} from './lcm-fork.ts'
import {
  buildStructuredDeterministicSummary,
  createModelLcmSummarizer,
  durableToChatTurnMessages,
  estimateChatTurnTokens,
  extractSafetyMetadata,
  formatPreservedSafetyMetadataBlock,
  formatSpanForSummary,
  formatToolOutputWithMetadata,
  mergeAdjacentSameRoleMessages,
  mergeSafetyMetadata,
  type ExtractedCitation,
  type ExtractedSafetyMetadata,
} from './lcm/safety-metadata.ts'
import {
  createLcmTools,
  lcmDescribeSchema,
  lcmExpandSchema,
  lcmGrepSchema,
  type LcmToolSpec,
} from './lcm/tools.ts'

export {
  buildStructuredDeterministicSummary,
  createLcmTools,
  createModelLcmSummarizer,
  durableToChatTurnMessages,
  estimateChatTurnTokens,
  extractSafetyMetadata,
  formatPreservedSafetyMetadataBlock,
  formatToolOutputWithMetadata,
  lcmDescribeSchema,
  lcmExpandSchema,
  lcmGrepSchema,
  mergeAdjacentSameRoleMessages,
  mergeSafetyMetadata,
  type ExtractedCitation,
  type ExtractedSafetyMetadata,
  type LcmToolSpec,
}

export interface LcmCompactionEvent {
  node: SummaryNodeRecord
  level: number
  rollupNodesCreated: number
}

interface LcmPrompt {
  messages: ChatTurnMessage[]
  estimatedTokens: number
  utilization: number
}

export interface LcmContextManagerOptions {
  store: HarnessStore
  sessionId: string
  contextWindowTokens?: number
  threshold70?: number
  keepRecentMessages?: number
  foldBatchSize?: number
  rollupThreshold?: number
  summarizer?: (promptText: string, level: number) => Promise<string> | string
  modelPort?: ChatModelPort
  now?: () => number
  onCompacted?: (ev: LcmCompactionEvent) => void | Promise<void>
}

export class LcmContextManager {
  private readonly store: HarnessStore
  private readonly sessionId: string
  private readonly contextWindowTokens: number
  private readonly threshold70: number
  private readonly keepRecentMessages: number
  private readonly foldBatchSize: number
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
    const batch = opts.foldBatchSize ?? 2
    this.foldBatchSize = Number.isSafeInteger(batch) && batch >= 2 ? batch : 2
    this.rollupThreshold = Math.max(2, opts.rollupThreshold ?? 4)
    const rawSummarizer = opts.summarizer
      ?? (opts.modelPort ? createModelLcmSummarizer(opts.modelPort) : buildStructuredDeterministicSummary)
    this.summarizer = async (promptText: string, level: number) => {
      try {
        const out = await rawSummarizer(promptText, level)
        if (typeof out === 'string' && out.trim().length > 0) {
          return out
        }
      } catch {
        // Fall through to structured deterministic fallback
      }
      return buildStructuredDeterministicSummary(promptText, level)
    }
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

  hasInheritedForkPrefix(): boolean {
    const anchor = resolveLcmForkAnchor(this.store, this.sessionId)
    return Boolean(anchor && anchor.segments.length > 0)
  }

  /**
   * Assembles the effective prompt message list from inherited zero-copy fork LCM prefixes (if any),
   * unparented LCM `summary_nodes`, and unsummarized recent transcript entries, Tier 1 folded stale
   * tool outputs, and strictly role-merged messages.
   */
  assembleMessages(
    instructions: string,
    transcript: readonly DurableTranscriptMessage[],
    opts: { observedInputTokens?: number } = {},
  ): LcmPrompt & {
    summaryNodes: SummaryNodeRecord[]
    forCache: () => LcmPrompt
  } {
    const inherited = assembleInheritedLcmPrefix(this.store, this.sessionId)
    const activeNodes = this.store.listSummaryNodes(this.sessionId, { unparentedOnly: true })
    const allNodes = activeNodes.length > 0 ? this.store.listSummaryNodes(this.sessionId) : []
    const maxSummarizedSeq = allNodes.reduce((acc, n) => Math.max(acc, n.endSeq), 0)

    const summaryMessages: ChatTurnMessage[] = activeNodes.map((node) => {
      const metaTags = Array.isArray(node.metadata.taintTags) ? (node.metadata.taintTags as string[]) : []
      const tagSuffix = metaTags.length > 0 ? ` [taint=${metaTags.join(',')}]` : ''
      const preserved = formatPreservedSafetyMetadataBlock(node.metadata as Partial<ExtractedSafetyMetadata>)
      return {
        role: 'user',
        content: `[LCM Summary node=${node.nodeId} L${node.level} seq=${node.startSeq}-${node.endSeq}${tagSuffix}]\n${node.summaryText}${preserved ? `\n${preserved}` : ''}`,
      }
    })

    const tailTranscript = transcript.filter((m) => m.seq > maxSummarizedSeq)
    const rawTail = durableToChatTurnMessages(tailTranscript)
    const combinedRaw = [...inherited.messages, ...summaryMessages, ...rawTail]

    // Derive completed Tier-1 batches from the append-only prefix, including after a restart.
    let staleBoundary = 0
    let eligible = 0
    for (let i = 0; i < combinedRaw.length - this.keepRecentMessages; i++) {
      const message = combinedRaw[i]!
      if (message.role !== 'tool' || message.output.length <= 200) continue
      eligible++
      if (eligible % this.foldBatchSize === 0) staleBoundary = i + 1
    }
    const foldedAll: ChatTurnMessage[] = !staleBoundary ? combinedRaw : combinedRaw.map((m, idx) => {
      if (idx < staleBoundary && m.role === 'tool' && m.output.length > 200) {
        const preserved = formatPreservedSafetyMetadataBlock(extractSafetyMetadata(m.output, m.name))
        return {
          ...m,
          output: `[LCM Tier-1 folded tool result for ${m.name} (${m.output.length} chars); use lcm_grep/lcm_expand if needed]${preserved ? `\n${preserved}` : ''}`,
        }
      }
      return m
    })

    const measure = (items: ChatTurnMessage[]): LcmPrompt => {
      const messages = mergeAdjacentSameRoleMessages(items)
      const estimatedTokens = Math.max(opts.observedInputTokens ?? 0, estimateChatTurnTokens(instructions, messages))
      return { messages, estimatedTokens, utilization: estimatedTokens / this.contextWindowTokens }
    }
    const prompt = measure(foldedAll)
    let unfolded = staleBoundary ? undefined : prompt
    return {
      ...prompt,
      summaryNodes: [...inherited.summaryNodes, ...activeNodes],
      forCache: () => unfolded ??= measure(combinedRaw),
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
    const items: Partial<ExtractedSafetyMetadata>[] = [
      extractInheritedForkSafetyMetadata(this.store, this.sessionId),
    ]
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

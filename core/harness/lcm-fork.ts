import type { ChatTurnMessage } from '../ports.ts'
import {
  durableToChatTurnMessages,
  extractSafetyMetadata,
  formatPreservedSafetyMetadataBlock,
  mergeSafetyMetadata,
  type ExtractedSafetyMetadata,
} from './lcm/safety-metadata.ts'
import { isExternalCliRuntime, type DurableTranscriptMessage, type HarnessSession } from './schema.ts'
import type { HarnessStore, SummaryNodeRecord } from './store.ts'
import {
  HarnessPolicyError,
  type ForkBranchSpec,
  type ForkSessionInput,
  type ForkSessionResult,
  type HarnessCoreState,
  type SpawnInput,
  type SpawnResult,
} from './types.ts'

export interface LcmForkPrefixSegment {
  readonly sourceSessionId: string
  readonly startSeq: number
  readonly upToSeq: number
  readonly pinnedSummaryNodeIds: readonly string[]
  readonly maxSummarizedSeq: number
}

export interface LcmForkAnchorPayload {
  readonly parentSessionId: string
  readonly parentUpToSeq: number
  readonly segments: readonly LcmForkPrefixSegment[]
  readonly forkedAt: number
}

/**
 * Selects the highest-level non-overlapping LCM summary nodes covering spans `<= upToSeq`.
 * If a higher-level rollup node crosses `upToSeq`, falls back to its child nodes that fit `<= upToSeq`.
 */
export function selectPinnedSummaryNodesUpToSeq(
  allNodes: readonly SummaryNodeRecord[],
  upToSeq: number,
): { pinnedNodes: SummaryNodeRecord[]; maxSummarizedSeq: number } {
  if (upToSeq <= 0 || allNodes.length === 0) {
    return { pinnedNodes: [], maxSummarizedSeq: 0 }
  }
  const byId = new Map(allNodes.map((n) => [n.nodeId, n]))
  const roots = allNodes.filter((n) => n.parentId === null)
  const selected: SummaryNodeRecord[] = []

  const collectFitting = (node: SummaryNodeRecord): void => {
    if (node.startSeq > upToSeq) return
    if (node.endSeq <= upToSeq) {
      selected.push(node)
      return
    }
    for (const childId of node.childIds) {
      const child = byId.get(childId)
      if (child) collectFitting(child)
    }
  }

  for (const root of roots) {
    collectFitting(root)
  }

  selected.sort((a, b) => a.startSeq - b.startSeq || b.level - a.level)
  const deduped: SummaryNodeRecord[] = []
  let coveredSeq = 0
  for (const node of selected) {
    if (node.endSeq <= coveredSeq) continue
    deduped.push(node)
    coveredSeq = Math.max(coveredSeq, node.endSeq)
  }
  return {
    pinnedNodes: deduped,
    maxSummarizedSeq: coveredSeq,
  }
}

export function resolveParentMaxSeq(store: HarnessStore, sessionId: string, requestedUpToSeq?: number): number {
  const transcript = store.loadTranscript(sessionId)
  const actualMax = transcript.reduce((acc, m) => Math.max(acc, m.seq), 0)
  if (requestedUpToSeq !== undefined && Number.isFinite(requestedUpToSeq)) {
    return Math.max(0, Math.min(actualMax, Math.floor(requestedUpToSeq)))
  }
  return actualMax
}

export function resolveLcmForkAnchor(store: HarnessStore, sessionId: string): LcmForkAnchorPayload | null {
  const cache = store.forkAnchors
  const hit = cache.get(sessionId)
  if (hit) return hit

  const sess = store.getSession(sessionId)
  if (!sess) return null
  const events = store.listEvents(sess.runId, {
    sessionId,
    kind: 'lcm.fork_anchor',
    limit: 5,
  })
  const latest = events.at(-1)
  if (!latest || !latest.payload || typeof latest.payload !== 'object') {
    return null
  }
  const raw = latest.payload as Partial<LcmForkAnchorPayload>
  if (typeof raw.parentSessionId !== 'string' || !Array.isArray(raw.segments)) {
    return null
  }
  const anchor: LcmForkAnchorPayload = {
    parentSessionId: raw.parentSessionId,
    parentUpToSeq: typeof raw.parentUpToSeq === 'number' ? raw.parentUpToSeq : 0,
    segments: raw.segments,
    forkedAt: typeof raw.forkedAt === 'number' ? raw.forkedAt : latest.createdAt,
  }
  cache.set(sessionId, anchor)
  return anchor
}

export function recordZeroCopyLcmForkAnchor(
  core: HarnessCoreState,
  parent: HarnessSession,
  childSessionId: string,
  opts: { upToSeq?: number; nowMs?: number } = {},
): LcmForkAnchorPayload {
  const now = opts.nowMs ?? core.nowMs()
  const parentUpToSeq = resolveParentMaxSeq(core.store, parent.sessionId, opts.upToSeq)
  const parentInherited = resolveLcmForkAnchor(core.store, parent.sessionId)
  const parentNodes = core.store.listSummaryNodes(parent.sessionId)
  const { pinnedNodes, maxSummarizedSeq } = selectPinnedSummaryNodesUpToSeq(parentNodes, parentUpToSeq)

  const segments: LcmForkPrefixSegment[] = [
    ...(parentInherited ? parentInherited.segments : []),
  ]
  if (parentUpToSeq > 0 || pinnedNodes.length > 0) {
    segments.push({
      sourceSessionId: parent.sessionId,
      startSeq: 1,
      upToSeq: parentUpToSeq,
      pinnedSummaryNodeIds: pinnedNodes.map((n) => n.nodeId),
      maxSummarizedSeq,
    })
  }

  const anchor: LcmForkAnchorPayload = {
    parentSessionId: parent.sessionId,
    parentUpToSeq,
    segments,
    forkedAt: now,
  }

  core.store.forkAnchors.set(childSessionId, anchor)
  const child = core.store.getSession(childSessionId)
  core.emitAndRecordEvent({
    runId: parent.runId,
    sessionId: childSessionId,
    kind: 'lcm.fork_anchor',
    taintTags: child?.taintTags ?? parent.taintTags,
    payload: anchor,
    nowMs: now,
  })
  return anchor
}

export function assembleInheritedLcmPrefix(
  store: HarnessStore,
  sessionId: string,
): {
  hasInheritedPrefix: boolean
  summaryNodes: SummaryNodeRecord[]
  messages: ChatTurnMessage[]
} {
  const anchor = resolveLcmForkAnchor(store, sessionId)
  if (!anchor || anchor.segments.length === 0) {
    return { hasInheritedPrefix: false, summaryNodes: [], messages: [] }
  }

  const summaryNodes: SummaryNodeRecord[] = []
  const messages: ChatTurnMessage[] = []

  for (const seg of anchor.segments) {
    for (const nodeId of seg.pinnedSummaryNodeIds) {
      const node = store.getSummaryNode(nodeId)
      if (!node) continue
      summaryNodes.push(node)
      const metaTags = Array.isArray(node.metadata.taintTags) ? (node.metadata.taintTags as string[]) : []
      const tagSuffix = metaTags.length > 0 ? ` [taint=${metaTags.join(',')}]` : ''
      const preserved = formatPreservedSafetyMetadataBlock(node.metadata as Partial<ExtractedSafetyMetadata>)
      messages.push({
        role: 'user',
        content: `[LCM Summary node=${node.nodeId} L${node.level} seq=${node.startSeq}-${node.endSeq}${tagSuffix}]\n${node.summaryText}${preserved ? `\n${preserved}` : ''}`,
      })
    }

    const tailStart = Math.max(seg.startSeq, seg.maxSummarizedSeq + 1)
    if (seg.upToSeq >= tailStart) {
      const tailRows = store.listTranscriptRange(seg.sourceSessionId, tailStart, seg.upToSeq)
      messages.push(...durableToChatTurnMessages(tailRows))
    }
  }

  return {
    hasInheritedPrefix: true,
    summaryNodes,
    messages,
  }
}

export function extractInheritedForkSafetyMetadata(
  store: HarnessStore,
  sessionId: string,
): ExtractedSafetyMetadata {
  const anchor = resolveLcmForkAnchor(store, sessionId)
  if (!anchor || anchor.segments.length === 0) {
    return mergeSafetyMetadata()
  }
  const items: Partial<ExtractedSafetyMetadata>[] = []
  for (const seg of anchor.segments) {
    for (const nodeId of seg.pinnedSummaryNodeIds) {
      const node = store.getSummaryNode(nodeId)
      if (node) {
        items.push(node.metadata as Partial<ExtractedSafetyMetadata>)
      }
    }
    const tailStart = Math.max(seg.startSeq, seg.maxSummarizedSeq + 1)
    if (seg.upToSeq >= tailStart) {
      const rows = store.listTranscriptRange(seg.sourceSessionId, tailStart, seg.upToSeq)
      const callIds = new Set<string>()
      for (const m of rows) {
        items.push(extractSafetyMetadata(m.content, m.toolName))
        if (m.toolCallId) callIds.add(m.toolCallId)
      }
      if (callIds.size > 0) {
        for (const ckpt of store.listToolCheckpoints(seg.sourceSessionId)) {
          if (callIds.has(ckpt.toolCallId) && ckpt.resultJson) {
            items.push(extractSafetyMetadata(ckpt.resultJson, ckpt.toolName))
          }
        }
      }
    }
  }
  return mergeSafetyMetadata(...items)
}

export function grepForkAwareTranscriptAndSummaries(
  store: HarnessStore,
  sessionId: string,
  query: string,
  opts: { limit?: number } = {},
): {
  transcriptMatches: Array<DurableTranscriptMessage & { sourceSessionId?: string }>
  summaryMatches: SummaryNodeRecord[]
} {
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 30)))
  const own = store.grepTranscriptAndSummaries(sessionId, query, { limit })
  const anchor = resolveLcmForkAnchor(store, sessionId)
  if (!anchor || anchor.segments.length === 0) {
    return own
  }

  const q = query.trim().toLowerCase()
  if (!q) return { transcriptMatches: [], summaryMatches: [] }

  const inheritedSummaries: SummaryNodeRecord[] = []
  const inheritedTranscript: Array<DurableTranscriptMessage & { sourceSessionId?: string }> = []

  for (const seg of anchor.segments) {
    for (const nodeId of seg.pinnedSummaryNodeIds) {
      const node = store.getSummaryNode(nodeId)
      if (!node) continue
      const hay = `${node.summaryText}\n${JSON.stringify(node.metadata)}`.toLowerCase()
      if (hay.includes(q)) {
        inheritedSummaries.push(node)
      }
    }
    if (seg.upToSeq >= seg.startSeq) {
      const rows = store.listTranscriptRange(seg.sourceSessionId, seg.startSeq, seg.upToSeq)
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const row = rows[i]!
        const hay = `${row.content}\n${row.toolName ?? ''}\n${JSON.stringify(row.toolCalls ?? '')}`.toLowerCase()
        if (hay.includes(q)) {
          inheritedTranscript.push({ ...row, sourceSessionId: seg.sourceSessionId })
        }
      }
    }
  }

  return {
    summaryMatches: [...own.summaryMatches, ...inheritedSummaries].slice(0, limit),
    transcriptMatches: [...own.transcriptMatches, ...inheritedTranscript].slice(0, limit),
  }
}

export async function executeForkSessionOnSpawner(
  store: HarnessStore,
  spawnFn: (input: SpawnInput) => Promise<SpawnResult>,
  input: ForkSessionInput,
): Promise<ForkSessionResult> {
  const parent = store.getSession(input.parentSessionId)
  if (!parent) {
    throw new HarnessPolicyError('not_found', 'I1', `Parent session not found: ${input.parentSessionId}`)
  }
  const runId = input.runId ?? parent.runId
  const forkUpToSeq = resolveParentMaxSeq(store, parent.sessionId, input.forkUpToSeq)
  const useZeroCopy = input.zeroCopyLcm !== false && !isExternalCliRuntime(parent.runtimeId)

  const branchSpecs: readonly ForkBranchSpec[] =
    input.branches && input.branches.length > 0
      ? input.branches
      : [
          {
            role: input.role,
            prompt: input.prompt,
            systemPrompt: input.systemPrompt,
            summary: input.summary,
            model: input.model,
            outputSchema: input.outputSchema,
            strictOutputSchema: input.strictOutputSchema,
            budgetTokens: input.budgetTokens,
          },
        ]

  // Spawn all fork branches concurrently or sequentially under atomic CAS budget governance
  const sessions: HarnessSession[] = []
  for (const branch of branchSpecs) {
    const spawned = await spawnFn({
      runId,
      parentSessionId: parent.sessionId,
      source: input.source,
      mode: 'fork',
      forkUpToSeq,
      zeroCopyLcm: useZeroCopy,
      readOnly: input.readOnly,
      workspaceMode: input.workspaceMode,
      role: branch.role ?? input.role,
      model: branch.model ?? input.model,
      prompt: branch.prompt ?? input.prompt,
      systemPrompt: branch.systemPrompt ?? input.systemPrompt,
      summary: branch.summary ?? input.summary,
      outputSchema: branch.outputSchema ?? input.outputSchema,
      strictOutputSchema: branch.strictOutputSchema ?? input.strictOutputSchema,
      budgetTokens: branch.budgetTokens ?? input.budgetTokens,
      autoStart: input.autoStart,
      maxTurns: input.maxTurns,
      postResultToBoard: input.postResultToBoard,
      timeoutMs: input.timeoutMs,
    })
    if (spawned.sessions[0]) {
      sessions.push(spawned.sessions[0])
    }
  }

  return {
    parentSessionId: parent.sessionId,
    forkUpToSeq,
    zeroCopyLcm: useZeroCopy,
    sessions,
  }
}

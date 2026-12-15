import type { ChatModelPort } from '../../model/aiu-gateway.ts'
import { estimateTokens } from '../../model/tokens.ts'
import type { ChatTurnMessage } from '../../ports.ts'
import { mergeTaintTags, type DurableTranscriptMessage } from '../schema.ts'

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

const CITATION_STRING_RE = /\b((?:clm|claim)_[a-zA-Z0-9_-]{4,})\b/gu
const DRAFT_KEY_RE = /\b((?:draft|idemp)_[a-zA-Z0-9_-]{4,})\b/gu
const FILE_PATH_RE = /(?:^|[\s`("'])(?!https?:\/\/)(\/?(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]{1,10})(?=$|[\s`)"',:;.])/gu
const PRESERVED_META_BLOCK_RE = /<preserved_safety_metadata>\s*([\s\S]*?)\s*<\/preserved_safety_metadata>/giu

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
        // Fall through to regex / preserved block extraction on raw text
      }
    }
    for (const blockMatch of trimmed.matchAll(PRESERVED_META_BLOCK_RE)) {
      const jsonBody = blockMatch[1]?.trim()
      if (!jsonBody) continue
      try {
        const parsedBlock = JSON.parse(jsonBody)
        collectMetadataFromValue(parsedBlock, acc, depth + 1)
      } catch {
        // Ignore malformed block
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

export function formatPreservedSafetyMetadataBlock(meta: Partial<ExtractedSafetyMetadata> | null | undefined): string {
  const merged = mergeSafetyMetadata(meta)
  if (merged.taintTags.length === 0 && merged.citations.length === 0 && merged.draftKeys.length === 0) {
    return ''
  }
  return `<preserved_safety_metadata>\n${JSON.stringify(merged)}\n</preserved_safety_metadata>`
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

function extractKeyRefsFromText(text: string): {
  claimRefs: string[]
  draftRefs: string[]
  filePaths: string[]
} {
  const claimRefs = new Set<string>()
  const draftRefs = new Set<string>()
  const filePaths = new Set<string>()

  for (const m of text.matchAll(CITATION_STRING_RE)) {
    if (m[1]) claimRefs.add(m[1])
  }
  for (const m of text.matchAll(DRAFT_KEY_RE)) {
    if (m[1]) draftRefs.add(m[1])
  }
  for (const m of text.matchAll(FILE_PATH_RE)) {
    if (m[1]) filePaths.add(m[1])
  }

  return {
    claimRefs: [...claimRefs],
    draftRefs: [...draftRefs],
    filePaths: [...filePaths],
  }
}

export function formatSpanForSummary(span: readonly DurableTranscriptMessage[]): string {
  return span
    .map((m) => {
      const head =
        m.role === 'tool'
          ? `[seq=${m.seq} tool:${m.toolName ?? 'unknown'} callId=${m.toolCallId ?? ''}]`
          : m.toolCalls && m.toolCalls.length > 0
            ? `[seq=${m.seq} assistant tools=${m.toolCalls.map((t) => t.name).join(',')}]`
            : `[seq=${m.seq} ${m.role}]`
      if (m.content.length <= 400) {
        return `${head} ${m.content}`
      }
      const tailRefs = extractKeyRefsFromText(m.content.slice(400))
      const preserved = [...tailRefs.claimRefs, ...tailRefs.draftRefs, ...tailRefs.filePaths].slice(0, 8)
      const refSuffix = preserved.length > 0 ? ` [refs: ${preserved.join(', ')}]` : ''
      return `${head} ${m.content.slice(0, 400)}...${refSuffix}`
    })
    .join('\n')
}

export function buildStructuredDeterministicSummary(promptText: string, level: number): string {
  const lines = promptText
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)

  const { claimRefs, draftRefs, filePaths } = extractKeyRefsFromText(promptText)
  const decisionRe = /\b(?:decid(?:e|ed|ing)|decision|agreed|confirm(?:ed)?|approv(?:ed)?|reject(?:ed)?|resolv(?:ed)?|fix(?:ed)?|complet(?:ed)?|migrat(?:ed)?|rollback|error|failed|blocked)\b|结论|决定|确认|已修复|批准|拒绝|回滚/iu

  const decisions: string[] = []
  const seenDecisions = new Set<string>()
  for (const line of lines) {
    if (decisionRe.test(line) || /^\[seq=\d+\s+assistant\b/iu.test(line)) {
      const clipped = line.length > 180 ? `${line.slice(0, 180)}...` : line
      if (!seenDecisions.has(clipped)) {
        seenDecisions.add(clipped)
        decisions.push(clipped)
      }
    }
  }

  const head = lines.slice(0, 4)
  const tail = lines.length > 4 ? lines.slice(-4) : []
  const highlights: string[] = []
  const seenHighlights = new Set<string>()
  for (const line of [...head, ...tail]) {
    const clipped = line.length > 160 ? `${line.slice(0, 160)}...` : line
    if (!seenHighlights.has(clipped)) {
      seenHighlights.add(clipped)
      highlights.push(clipped)
    }
  }

  const sections: string[] = [`Summary(L${level}, ${lines.length} entries):`]
  if (decisions.length > 0) {
    sections.push(`Decisions & Outcomes:\n${decisions.slice(0, 6).map(d => `- ${d}`).join('\n')}`)
  }
  if (filePaths.length > 0) {
    sections.push(`Files: ${filePaths.slice(0, 12).join(', ')}`)
  }
  if (claimRefs.length > 0 || draftRefs.length > 0) {
    sections.push(`Refs: ${[...claimRefs, ...draftRefs].slice(0, 16).join(', ')}`)
  }
  if (highlights.length > 0) {
    sections.push(`Highlights:\n${highlights.join('\n')}`)
  }
  return sections.join('\n')
}

export function createModelLcmSummarizer(
  modelPort: ChatModelPort,
): (promptText: string, level: number) => Promise<string> {
  return async (promptText: string, level: number): Promise<string> => {
    const refs = extractKeyRefsFromText(promptText)
    try {
      const resp = await modelPort.turn({
        instructions: [
          `Summarize this Level-${level} conversation span concisely into structured bullet points.`,
          'You MUST preserve all key decisions, outcomes, exact file paths, and exact claim/draft IDs (`clm_*`, `claim_*`, `draft_*`).',
          'Do not invent facts or omit technical identifiers.',
        ].join(' '),
        messages: [{ role: 'user', content: promptText }],
        tools: [],
        sensitivity: 'normal',
      })
      const text = resp.text.trim()
      if (!text) {
        return buildStructuredDeterministicSummary(promptText, level)
      }
      const missingRefs = [...refs.claimRefs, ...refs.draftRefs, ...refs.filePaths]
        .filter(r => !text.includes(r))
      if (missingRefs.length > 0) {
        return `${text}\nPreserved Refs: ${missingRefs.slice(0, 16).join(', ')}`
      }
      return text
    } catch {
      return buildStructuredDeterministicSummary(promptText, level)
    }
  }
}

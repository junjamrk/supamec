import { immutableSet } from '../../sdk/collections.ts'
import type { ChiefObligationSummary } from '../../contract/validate.ts'
import type { Ref } from '../../domain.ts'
import { extractSafetyMetadata } from '../../harness/lcm.ts'
import {
  sensitivityFromTaintTags,
  type DurableToolCheckpoint,
  type DurableTranscriptMessage,
} from '../../harness/schema.ts'
import { TRUST_TAGS, type TrustTag } from '../../knowledge/trust.ts'
import type { ChiefToolContext, ChiefToolTraceLike, SensitivityLevel } from '../tools.ts'

const VALID_TRUST_TAG_SET = immutableSet<string>(TRUST_TAGS)

function inferSensitivityFromRecord(rec: { project: string; key: string; sourceRef: string }): SensitivityLevel {
  const combined = `${rec.project}\0${rec.key}\0${rec.sourceRef}`
  return /\b(?:l4|private-brain|private_brain|secret|credential|password)\b/iu.test(combined) ? 'l4' : 'normal'
}

function parsePersistedToolJson(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const meterIdx = trimmed.lastIndexOf('\n[meter ')
  const body = meterIdx >= 0 ? trimmed.slice(0, meterIdx).trim() : trimmed
  try {
    const parsed: unknown = JSON.parse(body)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch { /* skip non-JSON */ }
  return null
}

export function collectToolGrounding(
  toolName: string,
  result: unknown,
  obligations: ChiefObligationSummary[],
  entityKeys: Set<string>,
  eventRefs: Set<string>,
): void {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return
  const obj = result as Record<string, unknown>
  if (toolName === 'get_entity_status') {
    if (obj.found === true && typeof obj.entityKey === 'string' && obj.entityKey.trim()) {
      entityKeys.add(obj.entityKey)
      obligations.push({ conclusion: `${String(obj.entityType ?? '业务实体')} ${obj.entityKey}`.slice(0, 40), entityKey: obj.entityKey })
    }
    return
  }
  if (toolName === 'search_events' || toolName === 'get_thread') {
    for (const rawItem of (Array.isArray(obj.items) ? obj.items : [])) {
      if (!rawItem || typeof rawItem !== 'object') continue
      const item = rawItem as Record<string, unknown>
      if (typeof item.id === 'string' && item.id.startsWith('ref:')) {
        eventRefs.add(item.id)
        const text = typeof item.text === 'string' && item.text.trim() ? item.text.trim() : item.id
        obligations.push({ conclusion: text.slice(0, 40), eventRef: item.id as Ref })
      }
    }
    return
  }
  if (toolName === 'list_obligations') {
    for (const bucket of ['interrupt', 'pending_me', 'waiting_other', 'brief', 'done_today', 'snoozed'] as const) {
      for (const rawEntry of (Array.isArray(obj[bucket]) ? obj[bucket] : [])) {
        if (!rawEntry || typeof rawEntry !== 'object') continue
        const entry = rawEntry as Record<string, unknown>
        const title = typeof entry.title === 'string' ? entry.title.trim() : ''
        const ek = typeof entry.entityKey === 'string' && entry.entityKey.trim() ? entry.entityKey : undefined
        const anchor = typeof entry.anchor === 'string' && entry.anchor.startsWith('ref:') ? entry.anchor as Ref : undefined
        if (ek) entityKeys.add(ek)
        if (anchor) eventRefs.add(anchor)
        if (title) obligations.push({ conclusion: title.slice(0, 40), ...(ek ? { entityKey: ek } : {}), ...(anchor ? { eventRef: anchor } : {}) })
      }
    }
  }
}

export function rehydrateChiefStateFromPersistedTools(
  rows: readonly DurableTranscriptMessage[],
  checkpoints: readonly DurableToolCheckpoint[],
  opts: {
    includeGroundingAndDrafts: boolean
    processedCallIds: Set<string>
    recordedCallIds: Set<string>
    baseCtx: Omit<ChiefToolContext, 'onCitation' | 'onDraftCreated'>
    citations: Set<string>
    draftKeys: string[]
    citedTrustTags: Set<TrustTag>
    citedObligations: ChiefObligationSummary[]
    citedEntityKeys: Set<string>
    citedEventRefs: Set<string>
    citedKnowledgeRevisions: Set<string>
    citedClaimRevisions: Set<string>
    citedKbPageShas: Set<string>
    toolCalls: ChiefToolTraceLike[]
    recordTurnTaint: (level: SensitivityLevel, tags?: readonly string[]) => void
    summaryNodes?: readonly { metadata?: Record<string, unknown> }[]
  },
): void {
  const absorbMeta = (metaRaw: unknown, toolName?: string) => {
    const meta = extractSafetyMetadata(metaRaw, toolName)
    if (meta.taintTags.length > 0) opts.recordTurnTaint(sensitivityFromTaintTags(meta.taintTags, 'normal'), meta.taintTags)
    if (!opts.includeGroundingAndDrafts) return
    for (const dk of meta.draftKeys) if (!opts.draftKeys.includes(dk)) opts.draftKeys.push(dk)
    for (const c of meta.citations) {
      if (typeof c === 'string') opts.citations.add(c)
      else if (c.claimId) { opts.citations.add(`claim:${c.claimId}`); opts.citedClaimRevisions.add(c.claimId) }
    }
  }
  for (const node of opts.summaryNodes ?? []) if (node.metadata && typeof node.metadata === 'object') absorbMeta(node.metadata)
  for (const ckpt of checkpoints) if (ckpt.resultJson) absorbMeta(ckpt.resultJson, ckpt.toolName)
  const entries: Array<{ callId: string; toolName: string; content: string; isError: boolean }> = []
  const seenInRows = new Set<string>()
  const currentCalls = new Set<string>()
  for (const row of rows) {
    if (row.role === 'user') currentCalls.clear()
    for (const call of row.toolCalls ?? []) currentCalls.add(call.callId)
    if (row.role !== 'tool' || !row.toolName) continue
    const callId = row.toolCallId ?? `seq_${row.seq}`
    currentCalls.add(callId)
    seenInRows.add(callId)
    entries.push({ callId, toolName: row.toolName, content: row.content, isError: Boolean(row.isError) })
  }
  for (const ckpt of checkpoints) {
    if (seenInRows.has(ckpt.toolCallId) || (ckpt.status !== 'completed' && ckpt.status !== 'error') || !ckpt.resultJson) continue
    entries.push({ callId: ckpt.toolCallId, toolName: ckpt.toolName, content: ckpt.resultJson, isError: ckpt.status === 'error' })
  }
  for (const entry of entries) {
    if (opts.processedCallIds.has(entry.callId)) continue
    opts.processedCallIds.add(entry.callId)
    const parsed = parsePersistedToolJson(entry.content)
    const resultOk = !entry.isError && parsed?.ok !== false
    if (opts.includeGroundingAndDrafts && !opts.recordedCallIds.has(entry.callId)) {
      opts.recordedCallIds.add(entry.callId)
      opts.toolCalls.push({
        turn: 0,
        name: entry.toolName,
        args: {},
        ok: resultOk,
        elapsedMs: 0,
        summary: resultOk ? 'resumed from transcript' : 'resumed error/interrupted',
      })
    }
    if (!parsed) continue
    if (parsed._safetyMetadata && typeof parsed._safetyMetadata === 'object') absorbMeta(parsed._safetyMetadata, entry.toolName)
    if (entry.toolName === 'query_knowledge_base' || entry.toolName === 'query_kb' || entry.toolName === 'memory_search') {
      for (const rawHit of (Array.isArray(parsed.hits) ? parsed.hits : [])) {
        if (!rawHit || typeof rawHit !== 'object') continue
        const hit = rawHit as Record<string, unknown>
        if (typeof hit.trustTag === 'string' && VALID_TRUST_TAG_SET.has(hit.trustTag)) opts.citedTrustTags.add(hit.trustTag as TrustTag)
        const brain = typeof hit.brain === 'string' ? hit.brain : undefined
        const slug = typeof hit.slug === 'string' ? hit.slug : undefined
        const pageSha = typeof hit.pageSha === 'string' ? hit.pageSha : undefined
        if (opts.includeGroundingAndDrafts && brain && slug) {
          opts.citations.add(`${brain}:${slug}`)
          opts.citedKnowledgeRevisions.add(pageSha ? `${brain}:${slug}@${pageSha}` : `${brain}:${slug}`)
          if (pageSha) opts.citedKbPageShas.add(`${brain}:${slug}:${pageSha}`)
        }
        if (brain === 'private' || hit.sensitivity === 'l4') {
          opts.recordTurnTaint('l4', ['kb:private', ...(brain && slug ? [`kb:${brain}:${slug}`] : [])])
        } else if (hit.sensitivity === 'unknown') {
          opts.recordTurnTaint('unknown')
        }
      }
      for (const rawClaim of (Array.isArray(parsed.claims) ? parsed.claims : [])) {
        if (!rawClaim || typeof rawClaim !== 'object') continue
        const claimId = typeof (rawClaim as Record<string, unknown>).claimId === 'string'
          ? String((rawClaim as Record<string, unknown>).claimId)
          : undefined
        if (opts.includeGroundingAndDrafts && claimId) {
          opts.citations.add(`claim:${claimId}`)
          opts.citedClaimRevisions.add(claimId)
          opts.citedKnowledgeRevisions.add(`claim:${claimId}`)
        }
      }
    } else if (entry.toolName === 'write_knowledge_page') {
      const brain = typeof parsed.brain === 'string' ? parsed.brain : undefined
      const slug = typeof parsed.slug === 'string' ? parsed.slug : undefined
      const sha = typeof parsed.commitSha === 'string' ? parsed.commitSha : undefined
      if (opts.includeGroundingAndDrafts && brain && slug) {
        opts.citations.add(`${brain}:${slug}`)
        opts.citedKnowledgeRevisions.add(sha ? `${brain}:${slug}@${sha}` : `${brain}:${slug}`)
        if (sha) opts.citedKbPageShas.add(`${brain}:${slug}:${sha}`)
      }
    } else if (entry.toolName === 'manage_memory') {
      for (const rawItem of (Array.isArray(parsed.items) ? parsed.items : [])) {
        if (!rawItem || typeof rawItem !== 'object') continue
        const item = rawItem as Record<string, unknown>
        const sourceRef = typeof item.sourceRef === 'string' ? item.sourceRef : ''
        opts.citedTrustTags.add(sourceRef.startsWith('dream:') ? 'agent_dreamed' : sourceRef.startsWith('im:') ? 'third_party_untrusted' : 'owner_verified')
        const recSens = inferSensitivityFromRecord({ project: String(item.project ?? ''), key: String(item.key ?? ''), sourceRef })
        if (recSens === 'l4') opts.recordTurnTaint('l4', ['memory:l4'])
        else if (sourceRef.startsWith('ref:') && opts.baseCtx.streamSensitivity) {
          opts.recordTurnTaint(opts.baseCtx.streamSensitivity(sourceRef as Ref), [`stream:${sourceRef}`])
        }
      }
    } else if (entry.toolName === 'create_draft') {
      if (Array.isArray(parsed.memoryTrustTags)) {
        for (const t of parsed.memoryTrustTags) if (typeof t === 'string' && VALID_TRUST_TAG_SET.has(t)) opts.citedTrustTags.add(t as TrustTag)
      }
      if (opts.includeGroundingAndDrafts && parsed.ok === true && typeof parsed.idempotencyKey === 'string' && parsed.idempotencyKey && !opts.draftKeys.includes(parsed.idempotencyKey)) {
        opts.draftKeys.push(parsed.idempotencyKey)
      }
    } else if (entry.toolName === 'harness_board' || entry.toolName === 'harness_spawn') {
      const msgs = Array.isArray(parsed.messages) ? parsed.messages : Array.isArray(parsed.boardMessages) ? parsed.boardMessages : []
      for (const rawMsg of msgs) {
        if (!rawMsg || typeof rawMsg !== 'object') continue
        const msg = rawMsg as Record<string, unknown>
        if (typeof msg.trustTag === 'string' && VALID_TRUST_TAG_SET.has(msg.trustTag)) opts.citedTrustTags.add(msg.trustTag as TrustTag)
        if (Array.isArray(msg.taintTags)) {
          const tags = msg.taintTags.filter((t): t is string => typeof t === 'string')
          if (tags.includes('l4')) opts.recordTurnTaint('l4', tags)
          else if (tags.includes('unknown')) opts.recordTurnTaint('unknown', tags)
        }
      }
    }
    if (entry.toolName === 'search_events' || entry.toolName === 'get_thread') {
      for (const rawItem of (Array.isArray(parsed.items) ? parsed.items : [])) {
        if (!rawItem || typeof rawItem !== 'object') continue
        const item = rawItem as Record<string, unknown>
        if (typeof item.stream === 'string' && opts.baseCtx.streamSensitivity) {
          opts.recordTurnTaint(opts.baseCtx.streamSensitivity(item.stream as Ref), [`stream:${item.stream}`])
        }
        if (opts.includeGroundingAndDrafts && typeof item.id === 'string' && item.id.startsWith('ref:')) opts.citations.add(item.id)
      }
    } else if (entry.toolName === 'get_entity_status' && parsed.found === true && typeof parsed.entityKey === 'string') {
      if (opts.baseCtx.entitySensitivity) opts.recordTurnTaint(opts.baseCtx.entitySensitivity(parsed.entityKey))
      else if (/(?:^|[:/_-])l4(?:$|[:/_-])|private[-_]brain/iu.test(parsed.entityKey)) opts.recordTurnTaint('l4', ['entity:l4'])
      if (opts.includeGroundingAndDrafts) opts.citations.add(parsed.entityKey)
    } else if (entry.toolName === 'list_obligations') {
      for (const bucket of ['interrupt', 'pending_me', 'waiting_other', 'brief'] as const) {
        for (const rawEntry of (Array.isArray(parsed[bucket]) ? parsed[bucket] : [])) {
          if (!rawEntry || typeof rawEntry !== 'object') continue
          const item = rawEntry as Record<string, unknown>
          if (typeof item.stream === 'string' && opts.baseCtx.streamSensitivity) {
            opts.recordTurnTaint(opts.baseCtx.streamSensitivity(item.stream as Ref), [`stream:${item.stream}`])
          }
          if (opts.includeGroundingAndDrafts && typeof item.id === 'string') opts.citations.add(item.id)
        }
      }
    }
    // Taint survives across questions. The evidence used for this draft belongs to the resumed question.
    if (opts.includeGroundingAndDrafts && currentCalls.has(entry.callId)) {
      collectToolGrounding(entry.toolName, parsed, opts.citedObligations, opts.citedEntityKeys, opts.citedEventRefs)
    }
  }
}

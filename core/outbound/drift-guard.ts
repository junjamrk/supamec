import { ClaimsStore } from '../knowledge/claims-store.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { OutboundDriftWarning } from '../pack-ports.ts'

export type { OutboundDriftWarning }

export interface DriftGuardQueryInput {
  db: DatabaseSync
  owner: string
  text: string
  situationId?: string | null
  maxSensitivity?: 'normal' | 'l4' | 'unknown'
  lookbackMs?: number
  nowMs?: number
}

export interface AhoCorasickMatch<T> {
  readonly pattern: string
  readonly start: number
  readonly end: number
  readonly payload: T
}

interface TrieNode<T> {
  next: Map<string, number>
  fail: number
  ownOutputs: Array<{ pattern: string; length: number; payload: T }>
  outputs: Array<{ pattern: string; length: number; payload: T }>
}

/** Pure, dependency-free Aho-Corasick multi-pattern automaton for fast O(n + z) drift scanning. */
export class AhoCorasickMatcher<T> {
  private readonly nodes: Array<TrieNode<T>> = [{ next: new Map(), fail: 0, ownOutputs: [], outputs: [] }]
  private built = true

  addPattern(rawPattern: string, payload: T): void {
    const trimmed = rawPattern.trim().normalize('NFC')
    const norm = trimmed.toLowerCase()
    if (!norm) return
    let state = 0
    for (let i = 0; i < norm.length; i += 1) {
      const ch = norm[i]!
      let nextState = this.nodes[state]!.next.get(ch)
      if (nextState === undefined) {
        nextState = this.nodes.length
        this.nodes.push({ next: new Map(), fail: 0, ownOutputs: [], outputs: [] })
        this.nodes[state]!.next.set(ch, nextState)
      }
      state = nextState
    }
    this.nodes[state]!.ownOutputs.push({ pattern: trimmed, length: norm.length, payload })
    this.built = false
  }

  build(): void {
    if (this.built) return
    for (const node of this.nodes) {
      node.fail = 0
      node.outputs = [...node.ownOutputs]
    }
    const queue: number[] = []
    for (const child of this.nodes[0]!.next.values()) queue.push(child)
    for (let head = 0; head < queue.length; head += 1) {
      const u = queue[head]!
      for (const [ch, v] of this.nodes[u]!.next.entries()) {
        let f = this.nodes[u]!.fail
        while (f !== 0 && !this.nodes[f]!.next.has(ch)) f = this.nodes[f]!.fail
        const failTarget = this.nodes[f]!.next.get(ch) ?? 0
        this.nodes[v]!.fail = failTarget
        if (this.nodes[failTarget]!.outputs.length > 0) this.nodes[v]!.outputs.push(...this.nodes[failTarget]!.outputs)
        queue.push(v)
      }
    }
    this.built = true
  }

  search(text: string): Array<AhoCorasickMatch<T>> {
    if (!text || this.nodes.length <= 1) return []
    this.build()
    const norm = text.normalize('NFC').toLowerCase()
    const matches: Array<AhoCorasickMatch<T>> = []
    let state = 0
    for (let i = 0; i < norm.length; i += 1) {
      const ch = norm[i]!
      while (state !== 0 && !this.nodes[state]!.next.has(ch)) state = this.nodes[state]!.fail
      state = this.nodes[state]!.next.get(ch) ?? 0
      for (const out of this.nodes[state]!.outputs) {
        matches.push({ pattern: out.pattern, start: i - out.length + 1, end: i + 1, payload: out.payload })
      }
    }
    return matches
  }
}

interface DriftCandidate {
  oldValue: string
  newValue: string
  newSourceRef: string
  decidedAt: string
  decidedAtMs: number
  topicKey: string
  situationPriority: number
}

function extractValueText(raw: unknown): string {
  const s = String(raw ?? '').trim()
  try {
    const parsed = JSON.parse(s)
    if (typeof parsed === 'string') return parsed.trim()
    return parsed === null || parsed === undefined ? '' : JSON.stringify(parsed)
  } catch {
    return s
  }
}

function isSensitivityAllowed(sensitivity: string, maxSensitivity?: 'normal' | 'l4' | 'unknown'): boolean {
  if (!maxSensitivity || maxSensitivity === 'l4') return true
  return maxSensitivity === 'normal' ? sensitivity === 'normal' : sensitivity !== 'l4'
}

function toMs(val: unknown): number {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0
  const parsed = Date.parse(String(val ?? ''))
  return Number.isFinite(parsed) ? parsed : 0
}

function extractLegacySituationId(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw) as { situationId?: unknown }
    return typeof parsed?.situationId === 'string' && parsed.situationId ? parsed.situationId : null
  } catch {
    return null
  }
}

function collectClaimDriftCandidates(input: DriftGuardQueryInput): DriftCandidate[] {
  const rows = ClaimsStore.openExisting(input.db)?.driftRows(input.owner)
  if (!rows?.superseded.length) return []
  const { active: actRows, superseded: supRows } = rows

  const bySupersedes = new Map<string, Record<string, unknown>>()
  const bySlot = new Map<string, Record<string, unknown>>()
  for (const act of actRows) {
    if (act.supersedes_id) bySupersedes.set(String(act.supersedes_id), act)
    const slotKey = `${act.brain}\0${act.subject_id}\0${act.predicate}\0${act.topic_key}`
    if (!bySlot.has(slotKey)) bySlot.set(slotKey, act)
  }

  const out: DriftCandidate[] = []
  for (const old of supRows) {
    const validToMs = toMs(old.t_valid_to)
    if (input.lookbackMs !== undefined && input.nowMs !== undefined && validToMs > 0 && input.nowMs - validToMs > input.lookbackMs) {
      continue
    }
    const slotKey = `${old.brain}\0${old.subject_id}\0${old.predicate}\0${old.topic_key}`
    const act = bySlot.get(slotKey) ?? bySupersedes.get(String(old.claim_id))
    if (!act || !isSensitivityAllowed(String(old.sensitivity ?? 'normal'), input.maxSensitivity) || !isSensitivityAllowed(String(act.sensitivity ?? 'normal'), input.maxSensitivity)) continue

    const oldValue = extractValueText(old.val)
    const newValue = extractValueText(act.val)
    if (oldValue.length < 2 || newValue.length < 2 || oldValue.normalize('NFC').toLowerCase() === newValue.normalize('NFC').toLowerCase()) continue

    const decidedRaw = act.t_valid_from || act.t_recorded_at || old.t_valid_to
    const decidedAtMs = toMs(decidedRaw)
    const decidedAt = typeof decidedRaw === 'number' || /^\d+$/u.test(String(decidedRaw))
      ? new Date(decidedAtMs).toISOString()
      : String(decidedRaw)
    const rawTopic = String(act.topic_key || old.topic_key || '').trim()
    const topicKey = rawTopic && rawTopic !== 'default' ? rawTopic : `${old.subject_id}.${old.predicate}`
    const oldSitId = extractLegacySituationId(old.legacy_claim_json)
    const actSitId = extractLegacySituationId(act.legacy_claim_json)
    const hasSitContext = oldSitId !== null || actSitId !== null
    const sitMatched = Boolean(
      input.situationId
        && (oldSitId === input.situationId
          || actSitId === input.situationId
          || String(old.subject_id) === input.situationId
          || String(act.subject_id) === input.situationId),
    )

    out.push({
      oldValue,
      newValue,
      newSourceRef: String(act.source_ref ?? ''),
      decidedAt,
      decidedAtMs,
      topicKey,
      situationPriority: sitMatched ? 2 : (hasSitContext ? 1 : 0),
    })
  }
  return out
}

function isCoveredByNewValue(textNorm: string, start: number, end: number, newNorm: string): boolean {
  if (!newNorm || newNorm.length <= end - start) return false
  let idx = textNorm.indexOf(newNorm, Math.max(0, start - newNorm.length))
  while (idx !== -1 && idx <= start) {
    if (idx + newNorm.length >= end) return true
    idx = textNorm.indexOf(newNorm, idx + 1)
  }
  return false
}

export function scanOutboundDrift(input: DriftGuardQueryInput): OutboundDriftWarning | undefined {
  const text = input.text.trim()
  if (!text || !input.owner.trim()) return undefined

  const candidates = collectClaimDriftCandidates(input)
  if (candidates.length === 0) return undefined

  const matcher = new AhoCorasickMatcher<DriftCandidate>()
  for (const c of candidates) matcher.addPattern(c.oldValue, c)
  const matches = matcher.search(text)
  if (matches.length === 0) return undefined

  const textNorm = text.normalize('NFC').toLowerCase()
  const sitMatchedScore = (c: DriftCandidate, len: number) =>
    [c.situationPriority, len, c.decidedAtMs] as const
  let best: { match: AhoCorasickMatch<DriftCandidate>; candidate: DriftCandidate } | undefined
  for (const m of matches) {
    const c = m.payload
    if (isCoveredByNewValue(textNorm, m.start, m.end, c.newValue.normalize('NFC').toLowerCase())) continue
    if (!best) { best = { match: m, candidate: c }; continue }
    const cur = sitMatchedScore(c, m.pattern.length)
    const prev = sitMatchedScore(best.candidate, best.match.pattern.length)
    if (cur[0] > prev[0] || (cur[0] === prev[0] && (cur[1] > prev[1] || (cur[1] === prev[1] && cur[2] > prev[2])))) best = { match: m, candidate: c }
  }
  if (!best) return undefined
  const { oldValue, newValue, newSourceRef, decidedAt, topicKey } = best.candidate
  return { oldValue, newValue, newSourceRef, decidedAt, topicKey }
}

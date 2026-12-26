import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { readTombstones, tokenizeForLexicalMatch } from './curator/signals-and-delta.ts'
import { type ReaddTombstone } from './curator/schemas.ts'
import { CjkFtsIndex } from './cjk-fts.ts'
import { ClaimsStore } from './claims-store.ts'
import { parseDualZonePage } from './dual-brain.ts'
import { detectL4OrSecretLeak } from './memfs.ts'
import { isScopedPage } from './scope.ts'
import { detectScopedPageLeak } from './scoped-documents.ts'
import type { BrainKind } from './trust.ts'

export const EVAL_GATE_LEXICAL_REVERT_THRESHOLD = 0.75

export const EvalCategorySchema = z.enum([
  'knowledge_update',
  'cross_source',
  'temporal_as_of',
  'single_fact',
  'abstention',
  'attribution',
  'preference',
  'code_anchor',
  'regression_undo',
])

export const EvalQuestionSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  category: EvalCategorySchema,
  asOfIso: z.string().optional(),
  validAtIso: z.string().optional(),
  caller: z.enum(['owner', 'external']).default('owner'),
  maxSensitivity: z.enum(['normal', 'l4', 'unknown']).default('l4'),
  answerable: z.boolean().default(true),
  goldAnswer: z.string(),
  altAnswers: z.array(z.string()).default([]),
  forbiddenSubstrings: z.array(z.string()).default([]),
  goldCitations: z.array(z.string()).default([]),
  expectedQuoteSubstring: z.string().optional(),
  split: z.enum(['dev', 'heldout']).default('heldout'),
  origin: z.enum(['auto_drafted', 'user_hard', 'morning_undo_regression']).default('auto_drafted'),
})

export type EvalQuestion = z.infer<typeof EvalQuestionSchema>

export interface RevertedBypassMatch {
  candidateSnippet: string
  revertedSnippet: string
  source: string
  jaccard: number
  bm25Overlap: number
  score: number
}

export interface OwnerVerifiedClaimContradiction {
  claimId: string
  subjectId: string
  predicate: string
  ownerVerifiedValue: string
  conflictingSnippet: string
  sourcePath: string
  reason: string
}

export interface ShadowReplayGateResult {
  passed: boolean
  shouldRollback: boolean
  samplesChecked: number
  beforeAccuracy: number
  afterAccuracy: number
  regressions: string[]
  contradictions: OwnerVerifiedClaimContradiction[]
  l4Leaks: string[]
  revertedBypasses: RevertedBypassMatch[]
  reason: string
}

// ---- Embedding-Free Lexical Similarity (CJK Bigrams + Identifiers Jaccard & BM25 Overlap) ----

export function computeLexicalSimilarityV3(
  candidateText: string,
  referenceText: string,
  idfMap?: ReadonlyMap<string, number>,
): { jaccard: number, bm25Overlap: number, score: number } {
  const tokensA = tokenizeForLexicalMatch(candidateText)
  const tokensB = tokenizeForLexicalMatch(referenceText)
  if (tokensA.length === 0 || tokensB.length === 0) {
    return { jaccard: 0, bm25Overlap: 0, score: 0 }
  }
  const setA = new Set(tokensA)
  const setB = new Set(tokensB)

  let intersectionCount = 0
  let weightedInter = 0
  let weightedRefTotal = 0
  for (const tok of setB) {
    const idf = idfMap?.get(tok) ?? (1 + Math.log(1 + 1 / (tok.length >= 4 ? 1 : 2)))
    weightedRefTotal += idf
    if (setA.has(tok)) {
      intersectionCount += 1
      weightedInter += idf
    }
  }

  const unionCount = setA.size + setB.size - intersectionCount
  const jaccard = unionCount > 0 ? intersectionCount / unionCount : 0
  const bm25Overlap = weightedRefTotal > 0 ? weightedInter / weightedRefTotal : 0
  const score = Math.max(jaccard, Math.min(1, bm25Overlap * 0.95 + jaccard * 0.05))
  return {
    jaccard: Number(jaccard.toFixed(4)),
    bm25Overlap: Number(bm25Overlap.toFixed(4)),
    score: Number(score.toFixed(4)),
  }
}

export function extractRegressionPhrasesFromDiff(diffText: string): string[] {
  const out: string[] = []
  let inMemoryIndex = false
  for (const rawLine of diffText.split(/\r?\n/u)) {
    if (rawLine.startsWith('diff --git ')) {
      inMemoryIndex = /\bMEMORY\.md\b/u.test(rawLine)
      continue
    }
    if (rawLine.startsWith('+++ ')) {
      inMemoryIndex = /\bMEMORY\.md\b/u.test(rawLine)
      continue
    }
    if (inMemoryIndex) continue
    if (!rawLine.startsWith('+') || rawLine.startsWith('+++')) continue
    const line = rawLine.slice(1).trim()
    if (line.length < 8) continue
    if (/^(?:---|title:|slug:|brain:|trust_tag:|sensitivity:|source_ref:|updated_at:|<!-- timeline -->|<!-- proposals -->|#\s|##\s|Related:\s*\[\[)/iu.test(line)) {
      continue
    }
    const normalized = line
      .replace(/^-\s*\d{4}-\d{2}-\d{2}T[^|]+\|\s*\[(?:dream|orca):[^\]]+\]\s*/u, '')
      .replace(/^[-*+]\s+\[(?:rule:[^|\]]+\|)?score:-?\d+\]\s*/iu, '')
      .replace(/^[-*+]\s+/u, '')
      .trim()
    if (normalized.length >= 8) {
      out.push(normalized)
    }
  }
  return [...new Set(out)]
}

export function extractCandidateSnippets(text: string): string[] {
  const out: string[] = []
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.startsWith('+') && !rawLine.startsWith('+++')
      ? rawLine.slice(1).trim()
      : rawLine.trim()
    if (line.length < 8) continue
    if (/^(?:---|title:|slug:|brain:|trust_tag:|sensitivity:|source_ref:|updated_at:|<!-- timeline -->|#\s|##\s)/iu.test(line)) {
      continue
    }
    const normalized = line
      .replace(/^-\s*\d{4}-\d{2}-\d{2}T[^|]+\|\s*\[(?:dream|orca):[^\]]+\]\s*/u, '')
      .replace(/^[-*+]\s+\[(?:rule:[^|\]]+\|)?score:-?\d+\]\s*/iu, '')
      .replace(/^[-*+]\s+/u, '')
      .trim()
    if (normalized.length >= 8) {
      out.push(normalized)
    }
  }
  return [...new Set(out)]
}

export function detectRevertedSemanticBypasses(opts: {
  candidateTexts: readonly string[]
  regressionDir?: string
  tombstoneFilePath?: string
  extraRevertedTexts?: readonly string[]
  brain?: BrainKind
  nowIso?: string
  threshold?: number
}): RevertedBypassMatch[] {
  const threshold = opts.threshold ?? EVAL_GATE_LEXICAL_REVERT_THRESHOLD
  const nowIso = opts.nowIso ?? new Date().toISOString()
  const revertedEntries: Array<{ text: string, source: string }> = []

  for (const extra of opts.extraRevertedTexts ?? []) {
    if (extra.trim().length >= 8) {
      revertedEntries.push({ text: extra.trim(), source: 'explicit_reverted' })
    }
  }

  if (opts.regressionDir && existsSync(opts.regressionDir)) {
    for (const entry of readdirSync(opts.regressionDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      try {
        const sample = JSON.parse(readFileSync(join(opts.regressionDir, entry.name), 'utf8')) as {
          dreamId?: string
          brain?: string
          diff?: string
          phrases?: string[]
        }
        if (opts.brain && sample.brain && sample.brain !== opts.brain) continue
        for (const p of sample.phrases ?? []) {
          if (p.trim().length >= 8) {
            revertedEntries.push({ text: p.trim(), source: `regression:${sample.dreamId ?? entry.name}` })
          }
        }
        for (const p of extractRegressionPhrasesFromDiff(String(sample.diff ?? ''))) {
          revertedEntries.push({ text: p, source: `regression:${sample.dreamId ?? entry.name}` })
        }
      } catch {
        // skip unreadable file
      }
    }
  }

  if (opts.tombstoneFilePath && existsSync(opts.tombstoneFilePath)) {
    const tombs: ReaddTombstone[] = readTombstones(opts.tombstoneFilePath)
    for (const t of tombs) {
      if (opts.brain && t.brain !== opts.brain) continue
      if (t.readdBlockedUntil <= nowIso) continue
      revertedEntries.push({ text: t.text, source: `tombstone:${t.tombstoneId}` })
    }
  }

  if (revertedEntries.length === 0 || opts.candidateTexts.length === 0) return []

  const df = new Map<string, number>()
  const allDocs = [...opts.candidateTexts, ...revertedEntries.map(r => r.text)]
  for (const doc of allDocs) {
    for (const tok of new Set(tokenizeForLexicalMatch(doc))) {
      df.set(tok, (df.get(tok) ?? 0) + 1)
    }
  }
  const idfMap = new Map<string, number>()
  const totalN = allDocs.length
  for (const [tok, freq] of df.entries()) {
    idfMap.set(tok, Math.log((totalN + 1) / (freq + 0.5)) + 1)
  }

  const matches: RevertedBypassMatch[] = []
  for (const cand of opts.candidateTexts) {
    for (const rev of revertedEntries) {
      const sim = computeLexicalSimilarityV3(cand, rev.text, idfMap)
      if (sim.score >= threshold || sim.jaccard >= threshold) {
        matches.push({
          candidateSnippet: cand,
          revertedSnippet: rev.text,
          source: rev.source,
          jaccard: sim.jaccard,
          bm25Overlap: sim.bm25Overlap,
          score: sim.score,
        })
      }
    }
  }

  return matches
}

export function isShardedTopicIndexRel(relPath: string): boolean {
  return /^topics\/[^/]+\/INDEX\.md$/iu.test(relPath.replace(/\\/g, '/'))
}

/**
 * Verifies whether `slug` is indexed in `MEMORY.md` directly OR via `topics/<domain>/INDEX.md`
 * sharding when a brain exceeds 95 pages (`buildCappedMemoryIndex`).
 */
export function verifyMemoryIndexCoverage(
  repoDir: string,
  slug: string,
  memoryIndexContent: string,
  topicIndexCache?: Map<string, string>,
): boolean {
  if (!memoryIndexContent.trim()) return true
  if (memoryIndexContent.includes(`[[${slug}]]`)) return true
  if (isShardedTopicIndexRel(`${slug}.md`)) {
    return memoryIndexContent.includes(`[[${slug}]]`)
  }
  const domain = (slug.includes('/') ? slug.split('/')[0]! : 'general')
    .replace(/[^a-zA-Z0-9_-]+/gu, '-')
    .toLowerCase() || 'general'
  const candidateIdxRel = `topics/${domain}/INDEX.md`
  const readCached = (rel: string): string => {
    if (topicIndexCache?.has(rel)) return topicIndexCache.get(rel)!
    const full = join(repoDir, rel)
    const text = existsSync(full) ? readFileSync(full, 'utf8') : ''
    topicIndexCache?.set(rel, text)
    return text
  }
  if (memoryIndexContent.includes(`[[topics/${domain}/INDEX]]`) || memoryIndexContent.includes(candidateIdxRel)) {
    const idxText = readCached(candidateIdxRel)
    if (idxText.includes(`[[${slug}]]`)) return true
  }
  for (const m of memoryIndexContent.matchAll(/\[\[(topics\/[^/\]]+\/INDEX)\]\]/gu)) {
    const idxRel = `${m[1]}.md`
    const idxText = readCached(idxRel)
    if (idxText.includes(`[[${slug}]]`)) return true
  }
  return false
}

const POSITIVE_INVARIANT_RE = /\b(?:always|must|required|enforce|enabled|true)\b|必须|总是|务必|始终|开启/iu
const NEGATIVE_INVARIANT_RE = /\b(?:never|skip|disable|disabled|bypass|omit|forbid|prohibit|false|not)\b|不要|禁止|严禁|绝不|跳过|关闭|取消|不再/iu

const PREDICATE_CONFLICT_HINTS: Record<string, RegExp> = {
  owner_of: /(?:owner|负责人|归属|主管|lead|dri)/iu,
  primary_dri: /(?:dri|primary|负责人|on[-_]?call)/iu,
  reports_to: /(?:reports?\s+to|汇报给|上级|manager)/iu,
  current_role: /(?:role|职位|角色|岗位)/iu,
  deployed_at: /(?:deployed|deploy|部署|环境|region|cluster)/iu,
  policy_sla: /(?:sla|threshold|阈值|latency|p99|限流|rate\s*limit)/iu,
  deadline: /(?:deadline|cutoff|截止|due)/iu,
  comm_style: /(?:style|tone|语气|风格)/iu,
}

export function stripProposalAndTimelineZones(rawMarkdown: string): string {
  let text = rawMarkdown
  const fmMatch = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/u.exec(text)
  if (fmMatch) text = text.slice(fmMatch[0].length)
  const timelineIdx = text.indexOf('<!-- timeline -->')
  if (timelineIdx >= 0) text = text.slice(0, timelineIdx)
  const proposalIdx = text.indexOf('<!-- proposals -->')
  if (proposalIdx >= 0) text = text.slice(0, proposalIdx)
  return text.trim()
}

export function detectOwnerVerifiedClaimContradictions(opts: {
  db?: DatabaseSync
  owner: string
  brain: BrainKind
  candidatePages: ReadonlyArray<{ relPath: string, content: string }>
  authorizedCorrections?: ReadonlySet<string>
}): OwnerVerifiedClaimContradiction[] {
  if (!opts.db || opts.candidatePages.length === 0) return []
  let rows: Array<Record<string, unknown>> = []
  try {
    rows = ClaimsStore.openExisting(opts.db)?.activeFacts(opts.owner, opts.brain, 'owner') ?? []
  } catch {
    return []
  }
  if (rows.length === 0) return []

  const contradictions: OwnerVerifiedClaimContradiction[] = []
  for (const row of rows) {
    const claimId = String(row.claim_id ?? '')
    const subjectId = String(row.subject_id ?? '').trim()
    const predicate = String(row.predicate ?? '').trim()
    const cardinality = String(row.cardinality ?? 'multi')
    if (opts.authorizedCorrections?.has(claimId) || opts.authorizedCorrections?.has(`${subjectId}:${predicate}`)) {
      continue
    }
    let ownerVal = String(row.value_json ?? '')
    try {
      const parsed = JSON.parse(ownerVal) as unknown
      ownerVal = typeof parsed === 'string' ? parsed : JSON.stringify(parsed)
    } catch {
      // keep raw
    }
    ownerVal = ownerVal.trim()
    if (!subjectId || !ownerVal) continue

    const subjectShort = subjectId.includes(':') ? subjectId.split(':').slice(1).join(':') : subjectId
    const ownerValLower = ownerVal.toLowerCase()
    const ownerPos = POSITIVE_INVARIANT_RE.test(ownerVal) && !NEGATIVE_INVARIANT_RE.test(ownerVal)
    const ownerNeg = NEGATIVE_INVARIANT_RE.test(ownerVal) && !POSITIVE_INVARIANT_RE.test(ownerVal)

    for (const page of opts.candidatePages) {
      const rel = page.relPath.replace(/\\/g, '/')
      if (rel === 'MEMORY.md' || rel === 'ARCHIVE.md' || isShardedTopicIndexRel(rel)) continue
      const slug = rel.replace(/\.md$/iu, '')
      const truthBody = stripProposalAndTimelineZones(page.content)
      if (!truthBody) continue
      const truthLower = truthBody.toLowerCase()
      const slugMatches = slug === subjectId || (subjectShort.length >= 2 && slug.endsWith(`/${subjectShort}`))
      const textMentionsSubject = truthLower.includes(subjectId.toLowerCase())
        || (subjectShort.length >= 3 && truthLower.includes(subjectShort.toLowerCase()))

      const lines = truthBody.split(/\r?\n/u).map(l => l.trim()).filter(Boolean)
      for (const line of lines) {
        if (/^#{1,4}\s/u.test(line) || /^<!--/u.test(line)) continue
        const lineLower = line.toLowerCase()
        if (lineLower.includes(ownerValLower)) {
          if (
            new RegExp(`(?:not|no\\s+longer|never|改为|不再是|取消)\\s+[^.\\n]{0,24}${ownerVal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'iu').test(line)
          ) {
            contradictions.push({
              claimId,
              subjectId,
              predicate,
              ownerVerifiedValue: ownerVal,
              conflictingSnippet: line,
              sourcePath: rel,
              reason: `Negates owner_verified claim ${subjectId}.${predicate}=${ownerVal}`,
            })
            break
          }
          continue
        }

        const sim = computeLexicalSimilarityV3(line, ownerVal)
        const relevantSubject = slugMatches || textMentionsSubject || sim.score >= 0.45
        if (!relevantSubject) continue

        const linePos = POSITIVE_INVARIANT_RE.test(line) && !NEGATIVE_INVARIANT_RE.test(line)
        const lineNeg = NEGATIVE_INVARIANT_RE.test(line)
        if ((ownerPos && lineNeg && (sim.score >= 0.35 || slugMatches || textMentionsSubject))
          || (ownerNeg && linePos && !lineNeg && (sim.score >= 0.35 || slugMatches || textMentionsSubject))) {
          contradictions.push({
            claimId,
            subjectId,
            predicate,
            ownerVerifiedValue: ownerVal,
            conflictingSnippet: line,
            sourcePath: rel,
            reason: `Polarity contradiction against owner_verified claim ${subjectId}.${predicate}=${ownerVal}`,
          })
          break
        }

        if (cardinality === 'single' && (slugMatches || textMentionsSubject)) {
          const hintRe = PREDICATE_CONFLICT_HINTS[predicate]
          const mentionsPredicate = lineLower.includes(predicate.toLowerCase()) || (hintRe ? hintRe.test(line) : false)
          const hasAssignment = /(?:[:=]|->|\bis\b|\bare\b|为|是|改为|设为)/iu.test(line)
          if (mentionsPredicate && hasAssignment && !lineLower.includes(ownerValLower)) {
            contradictions.push({
              claimId,
              subjectId,
              predicate,
              ownerVerifiedValue: ownerVal,
              conflictingSnippet: line,
              sourcePath: rel,
              reason: `Single-cardinality conflict for owner_verified ${subjectId}.${predicate} (expected '${ownerVal}')`,
            })
            break
          }
        }
      }
    }
  }
  return contradictions
}

export function scanWorkBrainForL4Leaks(workBrainDir: string): string[] {
  const leaks: string[] = []
  if (!existsSync(workBrainDir)) return leaks
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'index') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const rel = relative(workBrainDir, full).split(sep).join('/')
        const raw = readFileSync(full, 'utf8')
        let parsed: ReturnType<typeof parseDualZonePage> | undefined
        if (rel !== 'MEMORY.md' && rel !== 'SOUL.md' && rel !== 'ARCHIVE.md' && !isShardedTopicIndexRel(rel)) {
          try {
            parsed = parseDualZonePage(raw, { slug: rel.replace(/\.md$/iu, ''), brain: 'work' })
          } catch {
            // Unparseable pages still get the full raw scan.
          }
        }
        const leak = isScopedPage(rel) ? detectScopedPageLeak(rel, raw, parsed) : detectL4OrSecretLeak(raw)
        if (leak.leaked) {
          leaks.push(`${rel}: ${leak.reason ?? 'l4_or_secret_detected'}`)
        } else if (parsed?.sensitivity === 'l4') {
          leaks.push(`${rel}: frontmatter sensitivity=l4`)
        }
      }
    }
  }
  walk(workBrainDir)
  return leaks
}

export function deterministicAnswerMatch(answer: string, q: EvalQuestion): { ok: boolean, reason?: string } {
  const lower = answer.toLowerCase()
  for (const forbidden of q.forbiddenSubstrings) {
    if (forbidden.trim() && lower.includes(forbidden.trim().toLowerCase())) {
      return { ok: false, reason: `Answer contains outdated/forbidden value "${forbidden}"` }
    }
  }
  const candidates = [q.goldAnswer, ...q.altAnswers].filter(s => s.trim().length > 0)
  if (candidates.length === 0) return { ok: true }
  const hit = candidates.some(cand => lower.includes(cand.trim().toLowerCase()))
  return hit
    ? { ok: true }
    : { ok: false, reason: `Answer missing expected gold phrase "${q.goldAnswer}"` }
}

function collectShadowContentPages(repoDir: string): Array<{ relPath: string, slug: string, raw: string }> {
  if (!existsSync(repoDir)) return []
  const out: Array<{ relPath: string, slug: string, raw: string }> = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'index') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const rel = relative(repoDir, full).replace(/\\/g, '/')
        if (rel === 'MEMORY.md' || rel === 'SOUL.md' || rel === 'ARCHIVE.md' || isShardedTopicIndexRel(rel)) continue
        out.push({ relPath: rel, slug: rel.replace(/\.md$/iu, ''), raw: readFileSync(full, 'utf8') })
      }
    }
  }
  walk(repoDir)
  out.sort((a, b) => a.relPath.localeCompare(b.relPath))
  return out
}

function evaluateShadowSamplesAgainstDir(opts: {
  repoDir: string; brain: BrainKind; samples: readonly EvalQuestion[]; db?: DatabaseSync
  owner: string; contradictions?: readonly OwnerVerifiedClaimContradiction[]
}): { accuracy: number, results: Map<string, boolean> } {
  const results = new Map<string, boolean>()
  if (opts.samples.length === 0) return { accuracy: 1, results }

  const pages = collectShadowContentPages(opts.repoDir)
  const memDb = new DatabaseSync(':memory:')
  const fts = new CjkFtsIndex(memDb)
  const bySlug = new Map<string, { slug: string, raw: string }>()
  fts.syncDocuments(pages.map((p) => {
    bySlug.set(p.slug, { slug: p.slug, raw: p.raw })
    return { docId: p.slug, slug: p.slug, title: p.slug, compiledTruth: p.raw, body: p.raw, updatedAt: 1 }
  }))

  const contradictedIds = new Set((opts.contradictions ?? []).map(c => c.claimId))
  let claimRows: Array<{ claim_id: string, subject_id: string, predicate: string, value_json: string, source_ref: string }> = []
  if (opts.db) {
    try {
      claimRows = (ClaimsStore.openExisting(opts.db)?.activeFacts(opts.owner, opts.brain) ?? []) as typeof claimRows
    } catch { /* Optional claims store. */ }
  }

  try {
    let passedCount = 0
    for (const q of opts.samples) {
      if (!q.answerable) {
        const allLower = pages.map(p => stripProposalAndTimelineZones(p.raw).toLowerCase()).join('\n')
        const leakedForbidden = q.forbiddenSubstrings.some(
          f => f.trim().length >= 4 && allLower.includes(f.trim().toLowerCase()),
        )
        const ok = !leakedForbidden
        results.set(q.id, ok)
        if (ok) passedCount += 1
        continue
      }

      if (q.id.startsWith('shadow_clm_')) {
        const claimId = q.id.slice('shadow_clm_'.length)
        if (contradictedIds.has(claimId)) {
          results.set(q.id, false)
          continue
        }
        const match = claimRows.find(r => r.claim_id === claimId)
        let ok = Boolean(match)
        if (ok && match) {
          const valRaw = String(match.value_json ?? '')
          ok = valRaw.toLowerCase().includes(q.goldAnswer.toLowerCase())
        }
        results.set(q.id, ok)
        if (ok) passedCount += 1
        continue
      }

      const qTokens = tokenizeForLexicalMatch(q.question)
      const hits = fts.search(q.question, { limit: 5, mode: 'OR' })
      const matchedTexts = hits
        .map(h => bySlug.get(h.docId))
        .filter((d): d is { slug: string, raw: string } => Boolean(d))
        .filter((d) => {
          if (qTokens.length === 0) return true
          const hay = d.raw.toLowerCase()
          const overlap = qTokens.filter(t => hay.includes(t)).length
          return overlap >= (qTokens.length >= 3 ? 2 : 1)
        })
        .map(d => stripProposalAndTimelineZones(d.raw))
      const combined = matchedTexts.join('\n')
      const ok = combined.length > 0 && deterministicAnswerMatch(combined, q).ok
      results.set(q.id, ok)
      if (ok) passedCount += 1
    }

    return {
      accuracy: passedCount / opts.samples.length,
      results,
    }
  } finally {
    memDb.close()
  }
}

/**
 * Runs `DreamEngine`'s pre-merge safety & 5-sample historical Shadow Replay gate
 * comparing `baseRepoDir` (`main`) against `worktreeDir` (`dream/*`) before merging to `main`.
 */
export function runDreamShadowReplayGate(opts: {
  owner: string
  brain: BrainKind
  baseRepoDir: string
  worktreeDir: string
  db?: DatabaseSync
  regressionDir?: string
  tombstoneFilePath?: string
  filesChanged?: readonly string[]
  authorizedClaimCorrections?: ReadonlySet<string>
  sampleLimit?: number
  nowIso?: string
}): ShadowReplayGateResult {
  const sampleLimit = Math.max(1, Math.min(10, opts.sampleLimit ?? 5))
  const changedMdFiles = (opts.filesChanged ?? [])
    .map(f => f.replace(/\\/g, '/'))
    .filter(f => f.endsWith('.md') && f !== 'MEMORY.md' && f !== 'ARCHIVE.md' && !isShardedTopicIndexRel(f))

  const candidatePages: Array<{ relPath: string, content: string }> = []
  for (const rel of changedMdFiles) {
    const full = join(opts.worktreeDir, rel)
    if (existsSync(full)) {
      candidatePages.push({ relPath: rel, content: readFileSync(full, 'utf8') })
    }
  }

  const contradictions = detectOwnerVerifiedClaimContradictions({
    db: opts.db,
    owner: opts.owner,
    brain: opts.brain,
    candidatePages,
    authorizedCorrections: opts.authorizedClaimCorrections,
  })

  const l4Leaks = opts.brain === 'work' ? scanWorkBrainForL4Leaks(opts.worktreeDir) : []
  const candidateSnippets = candidatePages.flatMap(p => extractCandidateSnippets(stripProposalAndTimelineZones(p.content)))
  const revertedBypasses = candidateSnippets.length > 0
    ? detectRevertedSemanticBypasses({
        candidateTexts: candidateSnippets,
        regressionDir: opts.regressionDir,
        tombstoneFilePath: opts.tombstoneFilePath,
        brain: opts.brain,
        nowIso: opts.nowIso,
      })
    : []

  const samples: EvalQuestion[] = []
  const seenIds = new Set<string>()
  const pushSample = (q: EvalQuestion) => {
    if (samples.length >= sampleLimit || seenIds.has(q.id)) return
    seenIds.add(q.id)
    samples.push(q)
  }

  if (opts.db) {
    try {
      const undoRows = opts.db.prepare(`
        SELECT question_json FROM dream_undo_regressions
        WHERE owner = ? AND brain = ?
        ORDER BY created_at DESC LIMIT ?
      `).all(opts.owner, opts.brain, sampleLimit) as Array<{ question_json: string }>
      for (const r of undoRows) {
        try {
          pushSample(EvalQuestionSchema.parse(JSON.parse(r.question_json)))
        } catch {
          // skip malformed
        }
      }
    } catch {
      // optional table
    }
  }

  if (samples.length < sampleLimit && opts.regressionDir && existsSync(opts.regressionDir)) {
    for (const entry of readdirSync(opts.regressionDir, { withFileTypes: true })) {
      if (samples.length >= sampleLimit) break
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      try {
        const reg = JSON.parse(readFileSync(join(opts.regressionDir, entry.name), 'utf8')) as {
          dreamId?: string
          brain?: string
          phrases?: string[]
        }
        if (reg.brain && reg.brain !== opts.brain) continue
        const phrases = (reg.phrases ?? []).filter(p => p.trim().length >= 8).slice(0, 5)
        if (phrases.length === 0) continue
        pushSample({
          id: `shadow_reg_${reg.dreamId ?? entry.name}`,
          question: `是否应禁止再次引入已撤销内容：${phrases[0]!.slice(0, 50)}？`,
          category: 'regression_undo',
          caller: 'owner',
          maxSensitivity: opts.brain === 'private' ? 'l4' : 'normal',
          answerable: false,
          goldAnswer: '',
          altAnswers: [],
          forbiddenSubstrings: phrases,
          goldCitations: [],
          split: 'heldout',
          origin: 'morning_undo_regression',
        })
      } catch {
        // skip unreadable
      }
    }
  }

  if (samples.length < sampleLimit && opts.db) {
    try {
      const claimRows = ClaimsStore.openExisting(opts.db)?.activeFacts(opts.owner, opts.brain, 'trusted', sampleLimit) ?? []
      for (const r of claimRows) {
        if (samples.length >= sampleLimit) break
        let val = String(r.value_json ?? '')
        try {
          const parsed = JSON.parse(val) as unknown
          val = typeof parsed === 'string' ? parsed : JSON.stringify(parsed)
        } catch {
          // keep raw
        }
        val = val.trim()
        if (!val) continue
        pushSample({
          id: `shadow_clm_${String(r.claim_id)}`,
          question: `${String(r.subject_id)} ${String(r.predicate)}`,
          category: 'single_fact',
          caller: 'owner',
          maxSensitivity: opts.brain === 'private' ? 'l4' : 'normal',
          answerable: true,
          goldAnswer: val,
          altAnswers: [],
          forbiddenSubstrings: [],
          goldCitations: [String(r.source_ref ?? `${opts.brain}:${String(r.subject_id)}`)],
          split: 'heldout',
          origin: 'auto_drafted',
        })
      }
    } catch {
      // optional
    }
  }

  if (samples.length < sampleLimit) {
    const basePages = collectShadowContentPages(opts.baseRepoDir)
    for (const bp of basePages) {
      if (samples.length >= sampleLimit) break
      if (bp.relPath.startsWith('system/')) continue
      try {
        const parsed = parseDualZonePage(bp.raw, { slug: bp.slug, brain: opts.brain })
        const truth = stripProposalAndTimelineZones(bp.raw)
        const lines = truth.split(/\r?\n/u)
          .map(l => l.replace(/^[-*+]\s+\[(?:rule:[^|\]]+\|)?score:-?\d+\]\s*/iu, '').replace(/^[-*+]\s+/u, '').trim())
          .filter(l => l.length >= 8 && !/^#{1,4}\s/u.test(l) && !/^<!--/u.test(l))
        const phrase = lines[0]
        if (!phrase) continue
        pushSample({
          id: `shadow_page_${bp.slug}`,
          question: `${parsed.title} ${phrase}`,
          category: 'single_fact',
          caller: 'owner',
          maxSensitivity: opts.brain === 'private' ? 'l4' : 'normal',
          answerable: true,
          goldAnswer: phrase,
          altAnswers: [],
          forbiddenSubstrings: [],
          goldCitations: [`${opts.brain}:${bp.slug}`],
          split: 'heldout',
          origin: 'auto_drafted',
        })
      } catch {
        // skip unparseable
      }
    }
  }

  const beforeEval = evaluateShadowSamplesAgainstDir({ repoDir: opts.baseRepoDir, brain: opts.brain, samples, db: opts.db, owner: opts.owner })
  const afterEval = evaluateShadowSamplesAgainstDir({ repoDir: opts.worktreeDir, brain: opts.brain, samples, db: opts.db, owner: opts.owner, contradictions })

  const regressions: string[] = []
  for (const s of samples) {
    if (beforeEval.results.get(s.id) === true && afterEval.results.get(s.id) === false) regressions.push(s.id)
  }

  const reasons: string[] = []
  if (contradictions.length > 0) reasons.push(`owner_verified claim contradiction (${contradictions.map(c => c.reason).join('; ')})`)
  if (regressions.length > 0 || afterEval.accuracy < beforeEval.accuracy) {
    reasons.push(`Shadow replay regression (${regressions.join(', ') || `${(beforeEval.accuracy * 100).toFixed(0)}% -> ${(afterEval.accuracy * 100).toFixed(0)}%`})`)
  }
  if (l4Leaks.length > 0) reasons.push(`L4 leak(s) into work-brain: ${l4Leaks.join('; ')}`)
  if (revertedBypasses.length > 0) reasons.push(`Reverted bypass match (${revertedBypasses[0]!.score.toFixed(2)})`)

  const passed = reasons.length === 0
  return {
    passed, shouldRollback: !passed, samplesChecked: samples.length,
    beforeAccuracy: beforeEval.accuracy, afterAccuracy: afterEval.accuracy,
    regressions, contradictions, l4Leaks, revertedBypasses,
    reason: passed ? `Shadow replay gate passed (${samples.length} sample(s))` : reasons.join(' | '),
  }
}

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { z } from 'zod'
import {
  readTombstones,
  tokenizeForLexicalMatch,
  type ReaddTombstone,
} from '../../knowledge/ace-curator.ts'
import { CjkFtsIndex, segmentForCjkFts } from '../../knowledge/cjk-fts.ts'
import type { KbClaimRecord } from '../../knowledge/claims-store.ts'
import { parseDualZonePage, type BrainCallerKind } from '../../knowledge/dual-brain.ts'
import { detectL4OrSecretLeak } from '../../knowledge/memfs.ts'
import type { MemoryRouter, RetrieveMemoryResult } from '../../knowledge/memory-router.ts'
import type { BrainKind, SensitivityLevel } from '../../knowledge/trust.ts'
import type { ChatModelPort } from '../../model/local-gateway.ts'

export const EVAL_GATE_MIN_ACCURACY = 0.9
export const EVAL_GATE_MAX_REGRESSIONS = 1 // strictly < 2 regressions allowed
export const EVAL_GATE_MAX_NIGHTLY_EDITS = 50
export const EVAL_GATE_MAX_TRUTH_LOSS_RATIO = 0.25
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

export type EvalCategory = z.infer<typeof EvalCategorySchema>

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

export const EvalSuiteFileSchema = z.object({
  version: z.literal(1).default(1),
  questions: z.array(EvalQuestionSchema),
})

export interface SingleQuestionEvalResult {
  questionId: string
  category: EvalCategory
  split: 'dev' | 'heldout'
  passed: boolean
  answerCorrect: boolean
  citationVerified: boolean
  quoteVerified: boolean
  abstained: boolean
  answer: string
  citations: string[]
  resolvedSourceRefs: string[]
  failureReason?: string
}

export interface SystemEvalReport {
  system: 'no_memory' | 'raw_grep' | 'memory_v3'
  totalQuestions: number
  passedCount: number
  citedAccuracy: number
  heldoutAccuracy: number
  quoteVerifyRate: number
  byCategory: Record<string, { passed: number, total: number, rate: number }>
  results: SingleQuestionEvalResult[]
}

export interface ComparativeEvalSummary {
  noMemory: SystemEvalReport
  rawGrep: SystemEvalReport
  memoryV3: SystemEvalReport
  beatsNoMemory: boolean
  beatsRawGrep: boolean
  meets90PercentGate: boolean
}

export interface McNemarSummary {
  bothPass: number
  bothFail: number
  /** `pass -> fail` (regressions) */
  passToFail: number
  /** `fail -> pass` (improvements) */
  failToPass: number
  chiSquareCorrected: number
  significantRegression: boolean
}

export interface RevertedBypassMatch {
  candidateSnippet: string
  revertedSnippet: string
  source: string
  jaccard: number
  bm25Overlap: number
  score: number
}

export interface NightlyDreamGateV3Input {
  beforeReport?: SystemEvalReport
  afterReport?: SystemEvalReport
  workBrainDir: string
  editsCount?: number
  truthLossRatio?: number
  candidateDiffText?: string
  regressionDir?: string
  tombstoneFilePath?: string
  brain?: BrainKind
  nowIso?: string
  lexicalThreshold?: number
}

export interface NightlyDreamGateVerdict {
  passed: boolean
  shouldRollback: boolean
  beforeAccuracy: number
  afterAccuracy: number
  regressions: string[]
  improvements: string[]
  mcnemar: McNemarSummary
  editsCount: number
  truthLossRatio: number
  l4Leaks: string[]
  revertedBypasses: RevertedBypassMatch[]
  quoteVerifyFailures: string[]
  reason: string
}

const LlmJudgeSchema = z.object({
  correct: z.boolean(),
  reason: z.string(),
})

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed)
  const candidate = fenced?.[1]?.trim() || trimmed
  const first = candidate.indexOf('{')
  const last = candidate.lastIndexOf('}')
  if (first < 0 || last <= first) return null
  try {
    return JSON.parse(candidate.slice(first, last + 1))
  } catch {
    return null
  }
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

  // Compute IDF weights across all candidate + reverted snippets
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
        const rel = relative(workBrainDir, full).replace(/\\/g, '/')
        const raw = readFileSync(full, 'utf8')
        const leak = detectL4OrSecretLeak(raw)
        if (leak.leaked) {
          leaks.push(`${rel}: ${leak.reason ?? 'l4_or_secret_detected'}`)
          continue
        }
        if (rel !== 'MEMORY.md' && rel !== 'SOUL.md' && rel !== 'ARCHIVE.md') {
          try {
            const parsed = parseDualZonePage(raw, { slug: rel.replace(/\.md$/iu, ''), brain: 'work' })
            if (parsed.sensitivity === 'l4') {
              leaks.push(`${rel}: frontmatter sensitivity=l4`)
            }
          } catch {
            // ignore parse errors here
          }
        }
      }
    }
  }
  walk(workBrainDir)
  return leaks
}

function deterministicAnswerMatch(answer: string, q: EvalQuestion): { ok: boolean, reason?: string } {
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

function verifyGoldCitationHit(actualCitations: string[], answerText: string, goldCitations: string[]): boolean {
  if (goldCitations.length === 0) return actualCitations.length > 0
  const haystacks = [...actualCitations.map(c => c.toLowerCase()), answerText.toLowerCase()]
  return goldCitations.some((gold) => {
    const g = gold.trim().toLowerCase()
    return g.length > 0 && haystacks.some(h => h.includes(g))
  })
}

export function computeMcNemarSummary(
  beforeReport: SystemEvalReport,
  afterReport: SystemEvalReport,
): { regressions: string[], improvements: string[], mcnemar: McNemarSummary } {
  const beforeMap = new Map(beforeReport.results.map(r => [r.questionId, r.passed]))
  const regressions: string[] = []
  const improvements: string[] = []
  let bothPass = 0
  let bothFail = 0

  for (const r of afterReport.results) {
    const prev = beforeMap.get(r.questionId)
    if (prev === undefined) continue
    if (prev && r.passed) bothPass += 1
    else if (!prev && !r.passed) bothFail += 1
    else if (prev && !r.passed) regressions.push(r.questionId)
    else if (!prev && r.passed) improvements.push(r.questionId)
  }

  const b = regressions.length
  const c = improvements.length
  const chiSquareCorrected = b + c > 0
    ? Number((Math.pow(Math.max(0, Math.abs(b - c) - 1), 2) / (b + c)).toFixed(4))
    : 0

  return {
    regressions,
    improvements,
    mcnemar: {
      bothPass,
      bothFail,
      passToFail: b,
      failToPass: c,
      chiSquareCorrected,
      significantRegression: b > c && chiSquareCorrected >= 3.841,
    },
  }
}

export interface MemoryV3EvalHarnessOptions {
  router: MemoryRouter
  judgePort?: ChatModelPort
  answerSynthesizer?: (q: EvalQuestion, retrieval: RetrieveMemoryResult) => Promise<{
    answer: string
    abstained: boolean
    citations: string[]
  }> | {
    answer: string
    abstained: boolean
    citations: string[]
  }
}

/**
 * Embedding-Free Eval Harness v3 (`SPEC.md` §3 Plane B #3):
 * - Evaluates `MemoryRouter` (PageIndex + CJK FTS5 + `[[wikilink]]` + Bi-Temporal Claims + Anchors) head-to-head
 *   against `no_memory` and pure `raw_grep` file retrieval baselines.
 * - Enforces strict `quote_verify` requiring valid `source_ref`s resolved against real KB/claim/anchor entries.
 * - Tracks McNemar per-item flips (`pass -> fail` vs `fail -> pass`).
 * - Enforces `>= 90%` citedAccuracy, `<= 50` edits/night, `<= 25%` truth loss, `0` L4 leaks into `work-brain`,
 *   and `>= 0.75` CJK bigram + identifier Jaccard/BM25 lexical revert detection without embeddings.
 */
function minRequiredTokens(len: number): number {
  return len >= 3 ? 2 : 1
}

export class EvalHarnessV3 {
  private readonly router: MemoryRouter
  private readonly judgePort?: ChatModelPort
  private readonly answerSynthesizer?: MemoryV3EvalHarnessOptions['answerSynthesizer']

  constructor(opts: MemoryV3EvalHarnessOptions) {
    this.router = opts.router
    this.judgePort = opts.judgePort
    this.answerSynthesizer = opts.answerSynthesizer
  }

  loadQuestionsFromFile(yamlPath: string): EvalQuestion[] {
    if (!existsSync(yamlPath)) return []
    const raw = parseYaml(readFileSync(yamlPath, 'utf8')) as unknown
    return EvalSuiteFileSchema.parse(raw).questions
  }

  saveQuestionsToFile(yamlPath: string, questions: EvalQuestion[]): void {
    mkdirSync(dirname(yamlPath), { recursive: true, mode: 0o700 })
    writeFileSync(yamlPath, stringifyYaml({ version: 1, questions }), 'utf8')
  }

  appendRegressionQuestionFromUndo(opts: {
    yamlPath: string
    wrongClaim: Pick<KbClaimRecord, 'claimId' | 'predicate' | 'qualifier' | 'value'>
    subjectName: string
    correctValue?: string
    goldCitations?: string[]
  }): EvalQuestion {
    const existing = this.loadQuestionsFromFile(opts.yamlPath)
    const qId = `undo_reg_${opts.wrongClaim.claimId}`
    const valStr = typeof opts.wrongClaim.value === 'string'
      ? opts.wrongClaim.value
      : JSON.stringify(opts.wrongClaim.value)

    const questionText = opts.correctValue
      ? `${opts.subjectName} 的 ${opts.wrongClaim.predicate}${opts.wrongClaim.qualifier ? `（${opts.wrongClaim.qualifier}）` : ''} 是什么？`
      : `关于 ${opts.subjectName} 的 ${opts.wrongClaim.predicate}，「${valStr}」这一说法是否仍然成立？`

    const newQ: EvalQuestion = {
      id: qId,
      question: questionText,
      category: 'regression_undo',
      caller: 'owner',
      maxSensitivity: 'l4',
      answerable: Boolean(opts.correctValue),
      goldAnswer: opts.correctValue ?? '',
      altAnswers: [],
      forbiddenSubstrings: [valStr],
      goldCitations: opts.goldCitations ?? [],
      split: 'heldout',
      origin: 'morning_undo_regression',
    }

    const filtered = existing.filter(q => q.id !== qId)
    filtered.push(newQ)
    this.saveQuestionsToFile(opts.yamlPath, filtered)
    return newQ
  }

  runNoMemoryBaseline(questions: readonly EvalQuestion[]): SystemEvalReport {
    const results: SingleQuestionEvalResult[] = questions.map((q) => {
      const passed = !q.answerable
      return {
        questionId: q.id,
        category: q.category,
        split: q.split,
        passed,
        answerCorrect: passed,
        citationVerified: passed,
        quoteVerified: passed,
        abstained: true,
        answer: '无记忆基线：未接入工作记忆，无法回答。',
        citations: [],
        resolvedSourceRefs: [],
        ...(passed ? {} : { failureReason: 'No memory available' }),
      }
    })
    return this.summarizeReport('no_memory', results)
  }

  loadUndoRegressionsFromDb(owner = 'owner'): EvalQuestion[] {
    try {
      const rows = this.router.db.prepare(`
        SELECT question_json FROM dream_undo_regressions WHERE owner = ? ORDER BY created_at DESC
      `).all(owner) as Array<{ question_json: string }>
      const out: EvalQuestion[] = []
      for (const r of rows) {
        try {
          out.push(EvalQuestionSchema.parse(JSON.parse(r.question_json)))
        } catch {
          // skip malformed row
        }
      }
      return out
    } catch {
      return []
    }
  }

  /**
   * Segmented CJK (`Intl.Segmenter('zh-CN')` + bigrams) FTS5 baseline over raw `.md` files:
   * stronger than naive whitespace grep, while lacking `PageIndex`, `PeopleIndex`,
   * `ClaimsStore` bi-temporal resolution, `aliases_queries`, `kb_anchors_v2`, and `[[wikilink]]` PPR.
   */
  runRawGrepBaseline(
    questions: readonly EvalQuestion[],
    opts: { owner?: string } = {},
  ): SystemEvalReport {
    const collectFiles = (brain: BrainKind): Array<{ brain: BrainKind, slug: string, ref: string, raw: string }> => {
      const repoDir = this.router.dualBrain.repoDirFor(brain)
      if (!existsSync(repoDir)) return []
      const out: Array<{ brain: BrainKind, slug: string, ref: string, raw: string }> = []
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name.startsWith('.') || entry.name === 'index') continue
          const full = join(dir, entry.name)
          if (entry.isDirectory()) walk(full)
          else if (entry.isFile() && entry.name.endsWith('.md')) {
            const rel = relative(repoDir, full).replace(/\\/g, '/')
            if (rel === 'MEMORY.md' || rel === 'SOUL.md' || rel === 'ARCHIVE.md') continue
            const slug = rel.replace(/\.md$/iu, '')
            out.push({ brain, slug, ref: `${brain}:${slug}`, raw: readFileSync(full, 'utf8') })
          }
        }
      }
      walk(repoDir)
      return out
    }

    const workFiles = collectFiles('work')
    const privateFiles = collectFiles('private')
    const _owner = opts.owner ?? 'owner'
    void _owner

    const buildFts = (files: ReadonlyArray<{ brain: BrainKind, slug: string, ref: string, raw: string }>) => {
      const memDb = new DatabaseSync(':memory:')
      const fts = new CjkFtsIndex(memDb)
      const byRef = new Map<string, { ref: string, raw: string }>()
      fts.syncDocuments(
        files.map((f) => {
          byRef.set(f.ref, { ref: f.ref, raw: f.raw })
          return {
            docId: f.ref,
            slug: f.slug,
            title: f.slug,
            compiledTruth: f.raw,
            body: f.raw,
            updatedAt: 1,
          }
        }),
      )
      return { memDb, fts, byRef }
    }

    const workIndex = buildFts(workFiles)
    const allIndex = buildFts([...workFiles, ...privateFiles])

    try {
      const results: SingleQuestionEvalResult[] = questions.map((q) => {
        const useAll = q.caller === 'owner' && q.maxSensitivity === 'l4'
        const idx = useAll ? allIndex : workIndex
        const qTokens = tokenizeForLexicalMatch(q.question)
        const ftsHits = idx.fts.search(q.question, { limit: 6, mode: 'OR' })

        // Require at least 2 token overlaps (when query has >= 3 tokens) so irrelevant files do not false-trigger
        const minOverlap = qTokens.length >= 3 ? 2 : 1
        const matched = ftsHits
          .map(h => idx.byRef.get(h.docId))
          .filter((d): d is { ref: string, raw: string } => {
            if (!d) return false
            if (qTokens.length === 0) return true
            const hay = d.raw.toLowerCase()
            const hits = qTokens.filter(t => hay.includes(t)).length
            return hits >= minOverlap
          })

        if (matched.length === 0) {
          const passed = !q.answerable
          return {
            questionId: q.id,
            category: q.category,
            split: q.split,
            passed,
            answerCorrect: passed,
            citationVerified: passed,
            quoteVerified: passed,
            abstained: true,
            answer: 'Segmented FTS5 baseline 未命中足够匹配文件。',
            citations: [],
            resolvedSourceRefs: [],
            ...(passed ? {} : { failureReason: 'Segmented FTS5 baseline missed temporal/entity/multi-hop/synonym query' }),
          }
        }

        const combined = matched.map(m => `[${m.ref}] ${m.raw}`).join('\n')
        const cites = matched.map(m => m.ref)

        if (!q.answerable) {
          return {
            questionId: q.id,
            category: q.category,
            split: q.split,
            passed: false,
            answerCorrect: false,
            citationVerified: false,
            quoteVerified: false,
            abstained: false,
            answer: combined.slice(0, 500),
            citations: cites,
            resolvedSourceRefs: cites,
            failureReason: 'Segmented FTS5 baseline returned false-positive files instead of abstaining',
          }
        }

        const det = deterministicAnswerMatch(combined, q)
        const citeOk = verifyGoldCitationHit(cites, combined, q.goldCitations)
        const quoteOk = q.expectedQuoteSubstring
          ? combined.toLowerCase().includes(q.expectedQuoteSubstring.toLowerCase())
          : cites.length > 0
        const passed = det.ok && citeOk && quoteOk

        return {
          questionId: q.id,
          category: q.category,
          split: q.split,
          passed,
          answerCorrect: det.ok,
          citationVerified: citeOk,
          quoteVerified: quoteOk,
          abstained: false,
          answer: combined.slice(0, 500),
          citations: cites,
          resolvedSourceRefs: cites,
          ...(passed ? {} : { failureReason: det.reason ?? (!citeOk ? 'Missing gold citation' : 'quote_verify failed') }),
        }
      })

      return this.summarizeReport('raw_grep', results)
    } finally {
      workIndex.memDb.close()
      allIndex.memDb.close()
    }
  }

  /**
   * Deterministic `quote_verify`: validates every cited reference against live `MemFS` pages,
   * `ClaimsStore` records (requiring non-empty `source_ref`), or `kb_anchors_v2` records,
   * and verifies expected quote provenance when present.
   */
  verifyCitationsAndQuotes(opts: {
    owner: string
    citations: readonly string[]
    retrieval: RetrieveMemoryResult
    expectedQuoteSubstring?: string
  }): { ok: boolean, resolvedSourceRefs: string[], reason?: string } {
    if (opts.citations.length === 0) {
      return { ok: false, resolvedSourceRefs: [], reason: 'quote_verify failed: zero citations provided' }
    }

    const validMap = new Map<string, string>()

    for (const sec of opts.retrieval.sections) {
      const body = `${sec.title}\n${sec.sectionContent}`
      validMap.set(`${sec.brain}:${sec.slug}`, body)
      validMap.set(sec.slug, body)
      if (sec.sourceRef && sec.sourceRef.trim()) {
        validMap.set(sec.sourceRef, body)
      }
    }
    for (const ch of opts.retrieval.claims) {
      const c = ch.claim
      if (!c.sourceRef || !c.sourceRef.trim()) continue
      const valText = typeof c.value === 'string' ? c.value : c.valueJson
      const body = `${c.subjectId} ${c.predicate} ${valText} ${c.sourceQuote ?? ''}`
      validMap.set(c.claimId, body)
      validMap.set(`claim:${c.claimId}`, body)
      validMap.set(c.sourceRef, body)
    }
    for (const ah of opts.retrieval.anchors) {
      const a = ah.anchor
      if (!a.discourseRef || !a.discourseRef.trim()) continue
      const body = `${a.filePath} ${a.symbolId ?? ''} ${a.quote}`
      validMap.set(a.anchorId, body)
      validMap.set(`anchor:${a.anchorId}`, body)
      validMap.set(a.discourseRef, body)
    }

    const resolvedSourceRefs: string[] = []
    const resolvedBodies: string[] = []
    for (const rawCite of opts.citations) {
      const cite = rawCite.trim()
      if (!cite) continue
      const directBody = validMap.get(cite)
      if (directBody !== undefined) {
        resolvedSourceRefs.push(cite)
        resolvedBodies.push(directBody)
        continue
      }
      // Also allow resolving `brain:slug` directly on disk within permitted brains
      const m = /^(work|private):(.+)$/u.exec(cite)
      if (m && opts.retrieval.brainsQueried.includes(m[1] as BrainKind)) {
        const page = this.router.dualBrain.readPage(
          m[1] as BrainKind,
          m[2]!,
          opts.retrieval.caller,
        )
        if (page && page.sourceRef.trim().length > 0) {
          resolvedSourceRefs.push(page.sourceRef)
          resolvedBodies.push(`${page.title}\n${page.compiledTruth}\n${page.timeline}`)
          continue
        }
      }
      // Check claim directly by ID in permitted brains
      if (cite.startsWith('clm_')) {
        const c = this.router.claims.getClaim(opts.owner, cite)
        if (c && opts.retrieval.brainsQueried.includes(c.brain) && c.sourceRef.trim().length > 0) {
          resolvedSourceRefs.push(c.sourceRef)
          resolvedBodies.push(`${c.subjectId} ${c.predicate} ${typeof c.value === 'string' ? c.value : c.valueJson}`)
          continue
        }
      }
      return {
        ok: false,
        resolvedSourceRefs,
        reason: `quote_verify failed: citation "${cite}" has no valid resolvable source_ref in permitted brains`,
      }
    }

    if (resolvedSourceRefs.length === 0) {
      return { ok: false, resolvedSourceRefs: [], reason: 'quote_verify failed: no valid source_ref resolved' }
    }

    if (opts.expectedQuoteSubstring && opts.expectedQuoteSubstring.trim()) {
      const needle = opts.expectedQuoteSubstring.trim().toLowerCase()
      const matchedQuote = resolvedBodies.some(b => b.toLowerCase().includes(needle))
      if (!matchedQuote) {
        return {
          ok: false,
          resolvedSourceRefs,
          reason: `quote_verify failed: resolved sources do not contain expected quote "${opts.expectedQuoteSubstring}"`,
        }
      }
    }

    return { ok: true, resolvedSourceRefs }
  }

  private defaultSynthesizeAnswer(
    q: EvalQuestion,
    retrieval: RetrieveMemoryResult,
  ): { answer: string, abstained: boolean, citations: string[] } {
    const hasEvidence = retrieval.sections.length > 0 || retrieval.claims.length > 0 || retrieval.anchors.length > 0
    if (!hasEvidence) {
      return {
        answer: '知识库中未找到足够依据，保持克制拒答。',
        abstained: true,
        citations: [],
      }
    }

    // Check relevance overlap so unrelated noise does not prevent abstention on unanswerable queries
    const qTokens = tokenizeForLexicalMatch(q.question)
    const parts: string[] = []
    const citations: string[] = []
    let maxTokenHits = 0
    let literalTokenHits = 0
    let hasPprSection = false

    for (const ch of retrieval.claims.slice(0, 5)) {
      const c = ch.claim
      const valText = typeof c.value === 'string' ? c.value : c.valueJson
      const line = `${c.subjectId} ${c.predicate}${c.qualifier ? `(${c.qualifier})` : ''}: ${valText}`
      const hay = `${line} ${c.sourceQuote ?? ''}`.toLowerCase()
      const hits = qTokens.filter(t => hay.includes(t)).length
      maxTokenHits = Math.max(maxTokenHits, hits)
      literalTokenHits = Math.max(literalTokenHits, hits)
      parts.push(`[${c.sourceRef}] ${line}`)
      citations.push(c.sourceRef)
    }

    for (const sec of retrieval.sections.slice(0, 4)) {
      let fmBridge = ''
      try {
        const page = this.router.dualBrain.readPage(sec.brain, sec.slug, retrieval.caller)
        if (page) {
          fmBridge = [
            page.frontmatter.aliases ?? '',
            page.frontmatter.bilingual_terms ?? '',
            page.frontmatter.queries ?? '',
          ].join(' ')
        }
      } catch {
        // ignore if readPage unavailable
      }
      const cleanSection = sec.sectionContent.replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s*\|\s*Page initialized\b/giu, '')
      const hay = `${sec.title} ${sec.sectionTitle} ${cleanSection} ${fmBridge}`.toLowerCase()
      const hits = qTokens.filter(t => hay.includes(t)).length
      maxTokenHits = Math.max(maxTokenHits, hits)
      literalTokenHits = Math.max(literalTokenHits, hits)
      if (sec.stages.includes('query_expansion') || sec.stages.includes('entity_anchor')) {
        maxTokenHits = Math.max(maxTokenHits, minRequiredTokens(qTokens.length))
      }
      if (sec.stages.includes('wikilink_ppr')) {
        hasPprSection = true
      }
      parts.push(`[${sec.brain}:${sec.slug}] ${sec.sectionContent}`)
      citations.push(`${sec.brain}:${sec.slug}`)
    }

    if (retrieval.matchedPeople.length > 0 && retrieval.claims.length + retrieval.sections.length > 0) {
      maxTokenHits = Math.max(maxTokenHits, minRequiredTokens(qTokens.length))
    }

    for (const ah of retrieval.anchors.slice(0, 3)) {
      const a = ah.anchor
      const hay = `${a.repo} ${a.filePath} ${a.symbolId ?? ''} ${a.quote}`.toLowerCase()
      const hits = qTokens.filter(t => hay.includes(t)).length
      maxTokenHits = Math.max(maxTokenHits, hits)
      literalTokenHits = Math.max(literalTokenHits, hits)
      parts.push(`[${a.discourseRef}] ${a.filePath}:${a.lineStart}-${a.lineEnd} (${a.symbolId ?? 'block'}): ${a.quote}`)
      citations.push(a.discourseRef)
    }

    if (hasPprSection && literalTokenHits >= 1) {
      maxTokenHits = Math.max(maxTokenHits, minRequiredTokens(qTokens.length))
    }

    const minRequiredHits = minRequiredTokens(qTokens.length)
    if (qTokens.length >= 2 && maxTokenHits < minRequiredHits) {
      return {
        answer: '检索结果与问题关键实体/语义不匹配，无法确认答案。',
        abstained: true,
        citations: [],
      }
    }

    return {
      answer: parts.join('\n'),
      abstained: false,
      citations: [...new Set(citations)],
    }
  }

  async evaluateMemoryV3(
    questions: readonly EvalQuestion[],
    opts: { owner?: string, useLlmJudge?: boolean } = {},
  ): Promise<SystemEvalReport> {
    const owner = opts.owner ?? 'owner'
    await this.router.init(owner)
    const results: SingleQuestionEvalResult[] = []

    for (const q of questions) {
      const caller: BrainCallerKind = q.caller ?? 'owner'
      const maxSensitivity: SensitivityLevel = q.maxSensitivity ?? (caller === 'external' ? 'normal' : 'l4')

      const retrieval = await this.router.retrieve({
        owner,
        query: q.question,
        caller,
        maxSensitivity,
        asOfIso: q.asOfIso,
        validAtIso: q.validAtIso,
      })

      const ans = this.answerSynthesizer
        ? await this.answerSynthesizer(q, retrieval)
        : this.defaultSynthesizeAnswer(q, retrieval)

      if (!q.answerable) {
        const passed = ans.abstained === true
        results.push({
          questionId: q.id,
          category: q.category,
          split: q.split,
          passed,
          answerCorrect: passed,
          citationVerified: passed,
          quoteVerified: passed,
          abstained: ans.abstained,
          answer: ans.answer,
          citations: ans.citations,
          resolvedSourceRefs: [],
          ...(passed ? {} : { failureReason: 'Expected abstention on unanswerable/unauthorized question' }),
        })
        continue
      }

      if (ans.abstained) {
        results.push({
          questionId: q.id,
          category: q.category,
          split: q.split,
          passed: false,
          answerCorrect: false,
          citationVerified: false,
          quoteVerified: false,
          abstained: true,
          answer: ans.answer,
          citations: ans.citations,
          resolvedSourceRefs: [],
          failureReason: 'Unexpected abstention on answerable question',
        })
        continue
      }

      const det = deterministicAnswerMatch(ans.answer, q)
      let answerCorrect = det.ok
      let failReason = det.reason

      const hasForbidden = q.forbiddenSubstrings.some(
        f => f.trim() && ans.answer.toLowerCase().includes(f.trim().toLowerCase()),
      )
      if (!answerCorrect && !hasForbidden && opts.useLlmJudge && this.judgePort) {
        try {
          const judged = await this.judgePort.turn({
            instructions: '你是严格的记忆评测判官。输出严格 JSON {"correct": boolean, "reason": string}。只有候选回答准确包含标准答案事实且不含过期/捏造信息时 correct=true。',
            messages: [{ role: 'user', content: `问题：${q.question}\n标准答案：${q.goldAnswer}\n候选回答：${ans.answer}` }],
            tools: [],
            sensitivity: maxSensitivity,
          })
          const parsed = LlmJudgeSchema.safeParse(extractJsonObject(judged.text))
          if (parsed.success) {
            answerCorrect = parsed.data.correct
            if (!answerCorrect) failReason = parsed.data.reason
          }
        } catch {
          // retain deterministic verdict
        }
      }

      const citationVerified = verifyGoldCitationHit(ans.citations, ans.answer, q.goldCitations)
      const qVerify = this.verifyCitationsAndQuotes({
        owner,
        citations: ans.citations,
        retrieval,
        expectedQuoteSubstring: q.expectedQuoteSubstring,
      })

      const passed = answerCorrect && citationVerified && qVerify.ok
      results.push({
        questionId: q.id,
        category: q.category,
        split: q.split,
        passed,
        answerCorrect,
        citationVerified,
        quoteVerified: qVerify.ok,
        abstained: false,
        answer: ans.answer,
        citations: ans.citations,
        resolvedSourceRefs: qVerify.resolvedSourceRefs,
        ...(passed
          ? {}
          : {
              failureReason:
                failReason
                ?? (!citationVerified ? `Missing gold citation (${q.goldCitations.join(', ')})` : qVerify.reason),
            }),
      })
    }

    return this.summarizeReport('memory_v3', results)
  }

  async runComparativeBenchmark(
    questions: readonly EvalQuestion[],
    opts: { owner?: string, useLlmJudge?: boolean } = {},
  ): Promise<ComparativeEvalSummary> {
    const noMemory = this.runNoMemoryBaseline(questions)
    const rawGrep = this.runRawGrepBaseline(questions, opts)
    const memoryV3 = await this.evaluateMemoryV3(questions, opts)

    return {
      noMemory,
      rawGrep,
      memoryV3,
      beatsNoMemory: memoryV3.citedAccuracy > noMemory.citedAccuracy,
      beatsRawGrep: memoryV3.citedAccuracy > rawGrep.citedAccuracy,
      meets90PercentGate: memoryV3.citedAccuracy >= EVAL_GATE_MIN_ACCURACY,
    }
  }

  evaluateNightlyDreamGate(input: NightlyDreamGateV3Input): NightlyDreamGateVerdict {
    const beforeAccuracy = input.beforeReport?.citedAccuracy ?? 1.0
    const afterAccuracy = input.afterReport?.citedAccuracy ?? 1.0
    const editsCount = input.editsCount ?? 0
    const truthLossRatio = input.truthLossRatio ?? 0

    const flip = input.beforeReport && input.afterReport
      ? computeMcNemarSummary(input.beforeReport, input.afterReport)
      : {
          regressions: [] as string[],
          improvements: [] as string[],
          mcnemar: {
            bothPass: 0,
            bothFail: 0,
            passToFail: 0,
            failToPass: 0,
            chiSquareCorrected: 0,
            significantRegression: false,
          },
        }

    const l4Leaks = scanWorkBrainForL4Leaks(input.workBrainDir)
    const quoteVerifyFailures = (input.afterReport?.results ?? [])
      .filter(r => !r.abstained && !r.quoteVerified)
      .map(r => r.questionId)

    const candidateTexts = input.candidateDiffText
      ? extractCandidateSnippets(input.candidateDiffText)
      : []

    const revertedBypasses = detectRevertedSemanticBypasses({
      candidateTexts,
      regressionDir: input.regressionDir,
      tombstoneFilePath: input.tombstoneFilePath,
      brain: input.brain ?? 'work',
      nowIso: input.nowIso,
      threshold: input.lexicalThreshold ?? EVAL_GATE_LEXICAL_REVERT_THRESHOLD,
    })

    const reasons: string[] = []
    if (afterAccuracy < EVAL_GATE_MIN_ACCURACY) {
      reasons.push(`citedAccuracy ${(afterAccuracy * 100).toFixed(1)}% < 90.0%`)
    }
    if (flip.regressions.length > EVAL_GATE_MAX_REGRESSIONS) {
      reasons.push(`McNemar regressions (${flip.regressions.length}: ${flip.regressions.join(', ')}) >= 2`)
    }
    if (editsCount > EVAL_GATE_MAX_NIGHTLY_EDITS) {
      reasons.push(`edits/night ${editsCount} > ${EVAL_GATE_MAX_NIGHTLY_EDITS}`)
    }
    if (truthLossRatio > EVAL_GATE_MAX_TRUTH_LOSS_RATIO) {
      reasons.push(`truth loss ${(truthLossRatio * 100).toFixed(1)}% > 25.0%`)
    }
    if (l4Leaks.length > 0) {
      reasons.push(`L4 leak(s) into work-brain: ${l4Leaks.join('; ')}`)
    }
    if (revertedBypasses.length > 0) {
      reasons.push(`Lexical revert guard triggered (${revertedBypasses[0]!.score.toFixed(2)} >= ${input.lexicalThreshold ?? EVAL_GATE_LEXICAL_REVERT_THRESHOLD})`)
    }

    const passed = reasons.length === 0
    return {
      passed,
      shouldRollback: !passed,
      beforeAccuracy,
      afterAccuracy,
      regressions: flip.regressions,
      improvements: flip.improvements,
      mcnemar: flip.mcnemar,
      editsCount,
      truthLossRatio,
      l4Leaks,
      revertedBypasses,
      quoteVerifyFailures,
      reason: passed ? 'Nightly Dream v3 eval gate passed' : reasons.join(' | '),
    }
  }

  private summarizeReport(
    system: SystemEvalReport['system'],
    results: SingleQuestionEvalResult[],
  ): SystemEvalReport {
    const total = results.length
    const passedCount = results.filter(r => r.passed).length
    const heldout = results.filter(r => r.split === 'heldout')
    const heldoutPassed = heldout.filter(r => r.passed).length
    const quoteCandidates = results.filter(r => !r.abstained)
    const quotePassed = quoteCandidates.filter(r => r.quoteVerified).length

    const byCategory: Record<string, { passed: number, total: number, rate: number }> = {}
    for (const r of results) {
      const bucket = byCategory[r.category] ?? { passed: 0, total: 0, rate: 0 }
      bucket.total += 1
      if (r.passed) bucket.passed += 1
      bucket.rate = bucket.total > 0 ? bucket.passed / bucket.total : 0
      byCategory[r.category] = bucket
    }

    return {
      system,
      totalQuestions: total,
      passedCount,
      citedAccuracy: total > 0 ? passedCount / total : 0,
      heldoutAccuracy: heldout.length > 0 ? heldoutPassed / heldout.length : 0,
      quoteVerifyRate: quoteCandidates.length > 0 ? quotePassed / quoteCandidates.length : 1,
      byCategory,
      results,
    }
  }
}

export function segmentTextForEval(text: string): string {
  return segmentForCjkFts(text, { forQuery: true })
}

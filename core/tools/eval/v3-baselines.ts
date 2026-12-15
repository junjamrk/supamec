import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { tokenizeForLexicalMatch } from '../../knowledge/ace-curator.ts'
import { CjkFtsIndex } from '../../knowledge/cjk-fts.ts'
import type { DualBrainKB } from '../../knowledge/dual-brain.ts'
import type { BrainKind } from '../../knowledge/trust.ts'
import {
  deterministicAnswerMatch,
  isShardedTopicIndexRel,
  verifyGoldCitationHit,
} from './v3-guards.ts'
import type { EvalQuestion, SingleQuestionEvalResult } from './v3-types.ts'

export function runRawGrepBaselineResults(
  dualBrain: DualBrainKB,
  questions: readonly EvalQuestion[],
  opts: { owner?: string } = {},
): SingleQuestionEvalResult[] {
  const collectFiles = (brain: BrainKind): Array<{ brain: BrainKind, slug: string, ref: string, raw: string }> => {
    const repoDir = dualBrain.repoDirFor(brain)
    if (!existsSync(repoDir)) return []
    const out: Array<{ brain: BrainKind, slug: string, ref: string, raw: string }> = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.name === 'index') continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile() && entry.name.endsWith('.md')) {
          const rel = relative(repoDir, full).replace(/\\/g, '/')
          if (rel === 'MEMORY.md' || rel === 'SOUL.md' || rel === 'ARCHIVE.md' || isShardedTopicIndexRel(rel)) continue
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
    return questions.map((q) => {
      const useAll = q.caller === 'owner' && q.maxSensitivity === 'l4'
      const idx = useAll ? allIndex : workIndex
      const qTokens = tokenizeForLexicalMatch(q.question)
      const ftsHits = idx.fts.search(q.question, { limit: 6, mode: 'OR' })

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
  } finally {
    workIndex.memDb.close()
    allIndex.memDb.close()
  }
}

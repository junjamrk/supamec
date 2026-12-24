import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { DualBrainKB } from '../../knowledge/dual-brain.ts'
import { MemoryRouter } from '../../knowledge/memory/router.ts'
import { computeDocumentId, indexDocument, type DocumentPart } from '../../knowledge/scoped-documents.ts'
import { Store } from '../../storage/store.ts'

/**
 * Retrieval on LongMemEval and LoCoMo, from dataset files the owner already has. Nothing is downloaded and no
 * model is called: each past session is stored as a document, and a question counts as answered from memory
 * when a session holding its evidence is among the first k sessions retrieved.
 */

export type DatasetName = 'longmemeval' | 'locomo'

interface Session { id: string, date: string, turns: string[] }
export interface BenchmarkCase {
  id: string
  category: string
  question: string
  /** Sessions that hold the answer. */
  evidence: string[]
}
/** Questions that share one history. */
export interface BenchmarkHistory { sessions: Session[], cases: BenchmarkCase[] }

const longMemEvalSchema = z.array(z.object({
  question_id: z.string(), question_type: z.string(), question: z.string(),
  haystack_session_ids: z.array(z.string()), haystack_dates: z.array(z.string()),
  haystack_sessions: z.array(z.array(z.object({ role: z.string(), content: z.string() }))),
  answer_session_ids: z.array(z.string()),
}))

/** `longmemeval_s.json` and its siblings. Questions whose id ends in `_abs` have no answer in the history. */
export function readLongMemEval(raw: unknown): BenchmarkHistory[] {
  return longMemEvalSchema.parse(raw).map(item => {
    if (item.haystack_sessions.length !== item.haystack_session_ids.length) throw new Error(`Sessions and ids differ in ${item.question_id}`)
    return {
      sessions: item.haystack_sessions.map((turns, i) => ({
        id: item.haystack_session_ids[i]!, date: item.haystack_dates[i] ?? '', turns: turns.map(turn => `${turn.role}: ${turn.content}`),
      })),
      cases: [{
        id: item.question_id, category: item.question_type, question: item.question,
        evidence: item.question_id.endsWith('_abs') ? [] : item.answer_session_ids,
      }],
    }
  })
}

const locomoTurn = z.object({ speaker: z.string(), dia_id: z.string(), text: z.string(), blip_caption: z.string().optional() })
const locomoSchema = z.array(z.object({
  sample_id: z.union([z.string(), z.number()]).transform(String),
  conversation: z.record(z.unknown()),
  qa: z.array(z.object({ question: z.string(), evidence: z.array(z.string()).default([]), category: z.number() })),
}))
const LOCOMO_CATEGORIES: Readonly<Record<number, string>> = Object.freeze({
  1: 'multi-hop', 2: 'temporal', 3: 'open-domain', 4: 'single-hop', 5: 'adversarial',
})

/** `locomo10.json`. Evidence names a turn such as `D3:12`, which is turn 12 of session 3. */
export function readLoCoMo(raw: unknown): BenchmarkHistory[] {
  return locomoSchema.parse(raw).map(sample => {
    const sessions = Object.entries(sample.conversation).flatMap(([key, value]) => {
      const number = /^session_(\d+)$/u.exec(key)?.[1]
      if (!number || !Array.isArray(value)) return []
      return [{
        id: `D${number}`, date: String(sample.conversation[`${key}_date_time`] ?? ''),
        turns: z.array(locomoTurn).parse(value).map(turn =>
          `${turn.speaker}: ${turn.text}${turn.blip_caption ? ` [photo: ${turn.blip_caption}]` : ''}`),
      }]
    })
    const known = new Set(sessions.map(session => session.id))
    return {
      sessions,
      cases: sample.qa.map((qa, i) => ({
        id: `${sample.sample_id}:${i}`, category: LOCOMO_CATEGORIES[qa.category] ?? `category-${qa.category}`, question: qa.question,
        // An adversarial question asks for something that was never said, so its listed turns are not an answer.
        evidence: qa.category === 5 ? [] : [...new Set(qa.evidence.flatMap(ref => ref.match(/D\d+/gu) ?? []))].filter(id => known.has(id)),
      })),
    }
  })
}

const CHUNK_CHARS = 1_600
const CUTOFFS = [1, 5, 10] as const

function chunks(session: Session): DocumentPart[] {
  const parts: DocumentPart[] = []
  let text = `Conversation on ${session.date}`
  let startLine = 1
  session.turns.forEach((turn, i) => {
    if (text.length + turn.length > CHUNK_CHARS && text) {
      parts.push({ text, startLine, endLine: Math.max(startLine, i) })
      text = ''
      startLine = i + 1
    }
    text += `${text ? '\n' : ''}${turn}`
  })
  parts.push({ text, startLine, endLine: Math.max(startLine, session.turns.length) })
  return parts
}

export interface CaseResult { id: string, category: string, firstHit: number | null, found: Record<`at${(typeof CUTOFFS)[number]}`, number>, ms: number }

/** Runs each question against its own history, through the retrieval the product uses. */
export async function runHistory(history: BenchmarkHistory): Promise<CaseResult[]> {
  const root = mkdtempSync(join(tmpdir(), 'supamec-memory-benchmark-'))
  const store = new Store(':memory:')
  const dualBrain = new DualBrainKB({ baseDir: join(root, 'brains'), store })
  try {
    const router = new MemoryRouter({ store, dualBrain })
    const owner = 'owner'
    await router.init(owner)
    const sessionOf = new Map<string, string>()
    for (const session of history.sessions) {
      const path = `sessions/${session.id}.md`
      sessionOf.set(computeDocumentId(path), session.id)
      indexDocument(dualBrain.workAdapter, owner, { kind: 'brain' }, { path, title: `Conversation on ${session.date}`, chunks: chunks(session) })
    }
    const results: CaseResult[] = []
    for (const item of history.cases) {
      if (!item.evidence.length) continue
      const started = performance.now()
      const { sections } = await router.retrieve({ owner, query: item.question, caller: 'owner', brains: ['work'], limit: 40 })
      const ms = performance.now() - started
      const ranked = [...new Set(sections.flatMap(section => {
        const id = /-b-([a-f0-9]{32})\//u.exec(section.slug)?.[1]
        return id && sessionOf.has(id) ? [sessionOf.get(id)!] : []
      }))]
      const first = ranked.findIndex(id => item.evidence.includes(id))
      const share = (k: number) => item.evidence.filter(id => ranked.slice(0, k).includes(id)).length / item.evidence.length
      results.push({
        id: item.id, category: item.category, firstHit: first < 0 ? null : first + 1,
        found: { at1: share(1), at5: share(5), at10: share(10) }, ms,
      })
    }
    return results
  } finally {
    dualBrain.close()
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
}

const mean = (values: readonly number[]) => values.length ? Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(4)) : null

export function summarize(results: readonly CaseResult[]) {
  const score = (rows: readonly CaseResult[]) => ({
    questions: rows.length,
    ...Object.fromEntries(CUTOFFS.flatMap(k => [
      [`anyEvidenceAt${k}`, mean(rows.map(row => Number(row.firstHit !== null && row.firstHit <= k)))],
      [`allEvidenceAt${k}`, mean(rows.map(row => Number(row.found[`at${k}`] === 1)))],
    ])),
    meanReciprocalRank: mean(rows.map(row => row.firstHit ? 1 / row.firstHit : 0)),
  })
  const times = results.map(row => row.ms).sort((a, b) => a - b)
  return {
    overall: score(results),
    byCategory: Object.fromEntries([...Map.groupBy(results, row => row.category)].map(([category, rows]) => [category, score(rows)])),
    medianQueryMs: times.length ? Number(times[Math.floor(times.length / 2)]!.toFixed(1)) : null,
  }
}

const readers: Record<DatasetName, (raw: unknown) => BenchmarkHistory[]> = { longmemeval: readLongMemEval, locomo: readLoCoMo }

export async function runDataset(name: DatasetName, file: string, opts: { limit?: number, onProgress?: (done: number, total: number) => void } = {}) {
  const bytes = readFileSync(file)
  const all = readers[name](JSON.parse(bytes.toString('utf8')))
  const histories = opts.limit ? all.slice(0, opts.limit) : all
  const results: CaseResult[] = []
  for (const [i, history] of histories.entries()) {
    results.push(...await runHistory(history))
    opts.onProgress?.(i + 1, histories.length)
  }
  const cases = histories.flatMap(history => history.cases)
  return {
    dataset: name, file: basename(file), sha256: createHash('sha256').update(bytes).digest('hex'),
    histories: histories.length, historiesInFile: all.length, complete: histories.length === all.length,
    /** Questions with no answer in the history. Retrieval alone cannot be right or wrong about them. */
    questionsWithoutAnswer: cases.filter(item => !item.evidence.length).length,
    metric: 'Share of questions whose evidence sessions are among the first k sessions retrieved. No model and no embeddings.',
    ...summarize(results),
    results,
  }
}

async function main() {
  const { values } = parseArgs({
    options: { longmemeval: { type: 'string' }, locomo: { type: 'string' }, limit: { type: 'string' }, out: { type: 'string', default: 'docs/evidence' } },
  })
  const files = (['longmemeval', 'locomo'] as const).flatMap(name => values[name] ? [[name, resolve(values[name])] as const] : [])
  const limit = values.limit === undefined ? undefined : z.coerce.number().int().positive().parse(values.limit)
  if (!files.length) {
    console.error('Give the path of a dataset file you already have:\n  npm run memory:benchmark -- --longmemeval <longmemeval_s.json> --locomo <locomo10.json> [--limit <histories>]')
    process.exitCode = 2
    return
  }
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const changed = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim().length > 0
  mkdirSync(values.out, { recursive: true })
  for (const [name, file] of files) {
    const report = await runDataset(name, file, {
      limit, onProgress: (done, total) => { if (done % 10 === 0 || done === total) console.error(`${name}: ${done}/${total}`) },
    })
    const date = new Date().toISOString().slice(0, 10)
    const path = join(values.out, `memory-benchmark-${name}${report.complete ? '' : '-partial'}-${date}.json`)
    writeFileSync(path, `${JSON.stringify({ ranAt: new Date().toISOString(), commit, uncommittedChanges: changed, ...report }, null, 2)}\n`)
    console.log(JSON.stringify({ report: path, complete: report.complete, ...report.overall }))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main()

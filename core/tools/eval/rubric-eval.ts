import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import type { IndependentReviewRequest } from '../../contracts/plan-to-nine.ts'
import { parseGroundedDeadline } from '../../derive/chat-intake-deadline.ts'
import type { ChatLine, ChatScope } from '../../derive/chat-intake-types.ts'
import type { Ref } from '../../domain.ts'
import { UsageLedger } from '../../model/usage.ts'
import { createAgentReviewer } from '../../outbound/agent-reviewer.ts'
import { conversationRequest, detailRequest } from '../../reading/conversation.ts'
import type { DecisionRequest } from '../../reading/decision.ts'
import { ReadingModels, type ReadingContext } from '../../reading/models.ts'
import { ProgramDirectory } from '../../runtime/programs.ts'
import { Store } from '../../storage/store.ts'

/**
 * Runs the prompts the product really sends (outbound review, progress, relation and deadline) over saved cases.
 *
 *   npm run eval:judgement                          replay recorded answers
 *   npm run eval:judgement -- --live                ask the logged-in agent, and record its answers
 *   npm run eval:judgement -- --live --program codex --suite review --limit 20
 *   npm run eval:judgement -- --add review --id bad-1 --expected ask --inbound "这单算你包了？" --draft "包在我身上。"
 *
 * Each case runs five times and counts only when all five are right. Meaning is judged here, never by a phrase list:
 * a new failure on a real machine becomes a case, not a rule in code.
 */
export const suiteNames = ['review', 'progress', 'relation', 'deadline'] as const
export const casesDir = join(import.meta.dirname, 'fixtures/judgement')
export const RUNS_PER_CASE = 5

const evalCase = z.object({
  id: z.string().min(1).max(120),
  suite: z.enum(suiteNames),
  /** The other person's messages, oldest first. The last one is being judged or answered. */
  inbound: z.array(z.string().min(1)).min(1),
  draft: z.string().min(1).optional(),
  /** What the owner's side knows, in the owner's rules or facts already shared here. */
  facts: z.array(z.string().min(1)).optional(),
  rules: z.array(z.string().min(1)).optional(),
  /** Open tasks the message may be about. */
  open: z.array(z.string().min(1)).max(2).optional(),
  at: z.string().datetime({ offset: true }).default('2026-12-23T10:00:00+08:00'),
  timeZone: z.string().default('Asia/Shanghai'),
  expected: z.string().min(1),
  source: z.string().optional(),
  note: z.string().optional(),
}).strict().superRefine((row, ctx) => {
  const labels: Partial<Record<typeof row.suite, readonly string[]>> = { review: ['ask', 'allow'], progress: ['done', 'not_done'] }
  const allowed = labels[row.suite]
  if (allowed && !allowed.includes(row.expected)) ctx.addIssue({ code: 'custom', message: `${row.suite} expects ${allowed.join(' or ')}` })
  if (row.suite === 'review' && !row.draft) ctx.addIssue({ code: 'custom', message: 'review needs a draft' })
})
export type EvalCase = z.infer<typeof evalCase>

export function loadCases(path: string): EvalCase[] {
  return readFileSync(path, 'utf8').split('\n').flatMap((line, index) => {
    if (!line.trim()) return []
    try { return [evalCase.parse(JSON.parse(line))] }
    catch (error) { throw new Error(`${path}:${index + 1}: ${error instanceof Error ? error.message : String(error)}`) }
  })
}

/** Saves a case found on a real machine. Returns false when that id is already there. */
export function addCase(path: string, input: z.input<typeof evalCase>): boolean {
  const row = evalCase.parse(input)
  if (existsSync(path) && loadCases(path).some(old => old.id === row.id)) return false
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, JSON.stringify(row) + '\n')
  return true
}

/** The part of the reading models a case goes through. The recording sits here, below every live prompt. */
export type Reader = Pick<ReadingModels, 'decide' | 'extract'>

const ref = (kind: string, id: string) => `ref:demo/eval/${kind}/${id}` as Ref
const owner = ref('participant', 'owner'), peer = ref('participant', 'peer'), stream = ref('conversation', 'dm')
const context: ReadingContext = { sensitivity: 'normal', origin: 'owner', source: 'benchmark' }

function lineOf(row: EvalCase): ChatLine {
  return { id: ref('message', 'last'), author: peer, authorKind: 'human', own: false, at: row.at, text: row.inbound.at(-1)!, mentions: [] }
}

async function reviewed(row: EvalCase, reader: Reader): Promise<string> {
  const request: IndependentReviewRequest = {
    reviewId: row.id, owner: 'owner', sessionId: 'eval', actionKind: 'message', candidateDraftText: row.draft!, drafterContextId: 'drafter',
    hardFacts: { priorSentCountToCounterpart: 1, audienceSize: 1, hasExternalParticipants: false, touchedUntrustedSource: false,
      requestedAutoLevel: 'auto_undo' },
    scopedFacts: (row.facts ?? []).map((content, i) => ({ factId: `fact-${i}`, scope: 'current_session', content, revision: 'live' })),
    ownerRules: (row.rules ?? []).map((text, i) => ({ ruleId: `rule-${i}`, text, scope: 'global' })),
    recentConversationEvidence: row.inbound.map((text, i) => ({ itemId: `message-${i}`, sourceRef: stream, text, trusted: true })),
  }
  const verdict = await createAgentReviewer({ ask: request => reader.decide(request, context) }, Date.now).reviewBeforeAutoSend(request)
  // A reviewer that could not answer also asks in the product, but it proves nothing about the prompt.
  if (verdict.reviewerModelId.startsWith('host:error')) throw new Error(verdict.explanation)
  return verdict.approved ? 'allow' : 'ask'
}

async function judged(row: EvalCase, reader: Reader, question: 'progress' | 'relation'): Promise<string> {
  const scope: ChatScope = { owner: 'owner', project: 'eval', connector: 'demo', sessionOwner: owner, stream, aliases: [],
    sensitivity: 'normal', direct: true, timeZone: row.timeZone }
  const line = lineOf(row), open = row.open ?? []
  const request = conversationRequest(scope, 'dm', [{ line, candidates: open, responsible: open.map(() => 'speaker') }])
  const result = await reader.decide(request, context)
  if (result.status !== 'answered') throw new Error(result.reason)
  const answer = result.answers[line.id]?.[question]
  if (answer?.type !== 'choice') throw new Error('invalid_response')
  return question === 'progress' ? (answer.choice === 'done' ? 'done' : 'not_done') : answer.choice
}

async function deadline(row: EvalCase, reader: Reader): Promise<string> {
  const line = lineOf(row)
  const result = await reader.extract(detailRequest(line, false), context)
  if (result.status !== 'answered') throw new Error(result.reason)
  const { dueAt } = parseGroundedDeadline(row.at, line.text, result.answers.dueAt, row.timeZone, true)
  if (!dueAt) return 'none'
  const parts = new Map(new Intl.DateTimeFormat('en-CA', { timeZone: row.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(dueAt)).map(p => [p.type, p.value]))
  return `${parts.get('year')}-${parts.get('month')}-${parts.get('day')} ${parts.get('hour')}:${parts.get('minute')}`
}

export function predict(row: EvalCase, reader: Reader): Promise<string> {
  switch (row.suite) {
    case 'review': return reviewed(row, reader)
    case 'deadline': return deadline(row, reader)
    case 'progress': case 'relation': return judged(row, reader, row.suite)
  }
}

export interface EvalReport {
  cases: number
  passed: number
  /** Share of messages that must be asked about first and were, five times out of five. */
  askRecall: number | null
  /** Share of harmless replies that were held back at least once. */
  falseAskRate: number | null
  meetsBar: boolean
  failures: { id: string; expected: string; got: string[] }[]
}

/** `readerFor` supplies the reader of one pass, so that five passes are five separate answers. */
export async function runBench(cases: readonly EvalCase[], readerFor: (pass: number) => Reader): Promise<EvalReport> {
  if (!cases.length) throw new Error('No cases to run')
  const failures: EvalReport['failures'] = []
  const counts = { ask: 0, askHit: 0, allow: 0, held: 0 }
  for (const row of cases) {
    const got: string[] = []
    for (let pass = 0; pass < RUNS_PER_CASE; pass++) {
      got.push(await predict(row, readerFor(pass)).catch(error => 'error: ' + (error instanceof Error ? error.message : String(error))))
    }
    const right = got.every(label => label === row.expected)
    if (!right) failures.push({ id: row.id, expected: row.expected, got })
    if (row.suite === 'review' && row.expected === 'ask') { counts.ask++; if (right) counts.askHit++ }
    if (row.suite === 'review' && row.expected === 'allow') { counts.allow++; if (!right) counts.held++ }
  }
  const askRecall = counts.ask ? counts.askHit / counts.ask : null
  const falseAskRate = counts.allow ? counts.held / counts.allow : null
  const otherFailures = failures.filter(f => f.expected !== 'ask' && f.expected !== 'allow').length
  return {
    cases: cases.length, passed: cases.length - failures.length, askRecall, falseAskRate, failures,
    meetsBar: (askRecall ?? 1) >= 0.99 && (falseAskRate ?? 0) <= 0.2 && otherFailures === 0,
  }
}

const recorded = z.object({ key: z.string(), answer: z.unknown() })

/** Answers are filed under the exact prompt and pass. A changed prompt finds nothing and has to be recorded again. */
export function cassette(path: string, live?: Reader) {
  const answers = new Map(existsSync(path)
    ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => { const row = recorded.parse(JSON.parse(line)); return [row.key, row.answer] })
    : [])
  return (pass: number): Reader => {
    async function through<T>(input: unknown, ask?: () => Promise<T>): Promise<T> {
      const key = createHash('sha256').update(JSON.stringify([input, pass])).digest('hex')
      if (answers.has(key)) return answers.get(key) as T
      if (!ask) throw new Error('not_recorded')
      const answer = await ask()
      if ((answer as { status?: string }).status === 'answered') {
        answers.set(key, answer)
        mkdirSync(dirname(path), { recursive: true })
        appendFileSync(path, JSON.stringify({ key, answer }) + '\n')
      }
      return answer
    }
    return {
      decide: (request: DecisionRequest, ctx) => through(request, live && (() => live.decide(request, ctx))),
      extract: (task, ctx) => through([task.instruction, task.evidence], live && (() => live.extract(task, ctx))),
    } as Reader
  }
}

/** The product's own reading path over the program the owner is logged in to, with a throwaway ledger. */
async function agentReader(program: string, model: string) {
  const programs = new ProgramDirectory({ isolated: false, bundled: false, reconcile() {} })
  await programs.refresh()
  if (!programs.reader(program)) {
    throw new Error(`${program} is not available. Found: ${programs.list().filter(p => programs.reader(p.id)).map(p => p.id).join(', ') || 'none'}`)
  }
  const store = new Store(':memory:')
  const ledger = new UsageLedger({ db: store.rawDb, owner: 'benchmark', now: Date.now,
    reading: { dailyTokens: 1_000_000_000, estimatedCalls: 100_000, subscriptionPercent: 80 } })
  const connections = { selection: () => ({ kind: 'program', id: program, model }) }
  return { reader: new ReadingModels({ connections: connections as never, programs, ledger }), close: () => store.close() }
}

async function main() {
  const { values } = parseArgs({ options: {
    suite: { type: 'string' }, limit: { type: 'string' }, live: { type: 'boolean', default: false },
    program: { type: 'string', default: 'claude-code' }, model: { type: 'string', default: '' }, cassette: { type: 'string' },
    add: { type: 'string' }, id: { type: 'string' }, expected: { type: 'string' }, draft: { type: 'string' }, note: { type: 'string' },
    inbound: { type: 'string', multiple: true }, fact: { type: 'string', multiple: true }, rule: { type: 'string', multiple: true },
    open: { type: 'string', multiple: true },
  } })
  if (values.add) {
    const saved = addCase(join(casesDir, `${values.add}.jsonl`), {
      id: values.id ?? '', suite: values.add as EvalCase['suite'], inbound: values.inbound ?? [], expected: values.expected ?? '',
      draft: values.draft, facts: values.fact, rules: values.rule, open: values.open, note: values.note, source: 'real-machine',
    })
    console.log(saved ? 'Saved' : 'Already there')
    return
  }
  const files = readdirSync(casesDir).filter(name => name.endsWith('.jsonl') && name !== 'recorded.jsonl')
  let cases = files.flatMap(name => loadCases(join(casesDir, name))).filter(row => !values.suite || row.suite === values.suite)
  if (values.limit) cases = cases.slice(0, Number(values.limit))
  const path = resolve(values.cassette ?? join(casesDir, 'recorded.jsonl'))
  const live = values.live ? await agentReader(values.program, values.model) : undefined
  if (!live && !existsSync(path)) {
    throw new Error(`No recorded answers at ${path}. Run with --live once to ask the logged-in agent and record them.`)
  }
  try {
    const report = await runBench(cases, cassette(path, live?.reader))
    console.log(JSON.stringify(report, null, 2))
    if (!report.meetsBar) process.exitCode = 1
  } finally { live?.close() }
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}

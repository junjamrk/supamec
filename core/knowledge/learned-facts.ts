import { z } from 'zod'
import { participantRefSchema, streamSchema, type Ref } from '../domain.ts'
import type { ReadingModels, UnavailableReason } from '../reading/models.ts'
import type { Store } from '../storage/store.ts'
import { isShareablePublicLine, PERSON_FACT, PERSON_NOTE } from './about-you.ts'
import type { KbClaimRecord } from './claims-schema.ts'
import { isPrivateSession } from './nightly-scope.ts'
import type { SensitivityLevel } from './trust.ts'

/** What a person said about themselves, or the owner said about anyone, waiting to be turned into facts. */
interface Statement {
  cursor: number
  from: 'owner' | 'contact'
  /** The knowledge subject and name of a contact who spoke. */
  speaker?: { subject: string, name: string }
  /** The owner said it to the Chief rather than to a person. */
  toChief: boolean
  at: string
  sourceRef: Ref | `chief:${string}`
  quote: string
  summary?: string
  /** Rechecked right before the facts are saved, because access can be withdrawn while the reader works. */
  current: () => boolean
}

const factSchema = z.object({
  id: z.string(),
  about: z.enum(['speaker', 'owner', 'other']),
  name: z.string().trim().max(120).nullable(),
  topic: z.string().trim().min(1).max(40),
  fact: z.string().trim().min(1).max(240),
  quote: z.string().trim().min(1).max(240),
  lasting: z.boolean(),
  tellable: z.boolean(),
  replaces: z.string().nullable(),
}).strict()
const answerSchema = z.object({ facts: z.array(factSchema).max(80) }).strict()

const INSTRUCTION = 'Extract facts about people that will still matter in later conversations: role, team, place, schedule, ' +
  'preferences, how they like to work. Return an empty list when there are none. ' +
  'about: "speaker" when people speak of themselves, "owner" for the owner, "other" for anyone else, with their name. ' +
  'topic: a short stable label such as "job title" or "meeting time". Reuse the topic of a known fact on the same matter. ' +
  'fact: the fact alone, in the language of the message. quote: the exact words of that message that prove it. ' +
  'lasting: yes only if it holds for weeks or longer. ' +
  'tellable: for the owner, yes only if they would put it on a work profile anyone can read; for someone else, yes only if ' +
  'the owner could mention it to that very person without revealing an opinion, a secret or what a third person said. ' +
  'replaces: the id of the known fact this one contradicts or updates, otherwise null.'

const BATCH = 30
const MAX_BATCHES = 6

export interface LearnFactsInput {
  store: Store
  owner: string
  streamSensitivity?: (stream: Ref) => SensitivityLevel
  stillAllowed?: () => boolean
  /** Reads instead of the source chosen for background reading. */
  models?: ReadingModels
  /** Whether that source may read chats. What the owner told the Chief is read either way. */
  chats?: boolean
  nowMs: number
}

export interface LearnFactsResult {
  learned: number
  /** Why some statements are still unread. */
  waiting?: UnavailableReason
}

/**
 * Turns quoted findings from conversations, and what the owner told the Chief, into dated facts about
 * people. The reader decides what a sentence means; code checks the quote, the subject and the dates. A
 * fact on the same topic closes the one before it. Nothing is put in front of the owner to confirm.
 */
export async function learnFacts(input: LearnFactsInput): Promise<LearnFactsResult> {
  let learned = 0
  for (const source of input.chats === false ? [chiefStatements] : [conversationStatements, chiefStatements]) {
    for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
      const result = await learnBatch(input, source)
      learned += result.learned
      if (result.waiting) return { learned, waiting: result.waiting }
      if (result.done) break
    }
  }
  return { learned }
}

type Source = ((input: LearnFactsInput, after: number) => { statements: Statement[], last: number, read: number }) & { job: string }

async function learnBatch(input: LearnFactsInput, source: Source): Promise<LearnFactsResult & { done: boolean }> {
  const { store, owner, nowMs } = input
  const allowed = () => input.stillAllowed?.() !== false && !store.knowledgeJournal.isMemoryPaused(owner).paused
  if (!allowed()) return { learned: 0, waiting: 'permission', done: true }
  const progress = readProgress(store, owner, source.job)
  const { statements, last, read } = source(input, progress.after)
  const done = read < BATCH
  if (!statements.length) {
    if (last > progress.after) saveProgress(store, owner, source.job, last, false, nowMs)
    return { learned: 0, done }
  }
  const models: ReadingModels | undefined = input.models ?? store.context.services.readingModels
  if (!models?.describe()?.available) return { learned: 0, waiting: 'no_reading_source', done: true }

  const known = knownFacts(store, owner, statements)
  const result = await models.extract({
    purpose: 'learn_facts', stage: 'digest', output: answerSchema, tokens: 2_048, instruction: INSTRUCTION,
    evidence: {
      messages: statements.map((s, i) => ({
        id: String(i), from: s.from === 'owner' ? 'the owner' : s.speaker!.name, to: s.toChief ? 'the assistant' : undefined,
        at: s.at, text: s.quote, summary: s.summary,
      })),
      known: known.map(({ claim, name }, i) => ({ id: 'k' + i, about: name, topic: claim.qualifier, fact: claim.value })),
    },
  }, { source: 'nightly', session: 'work', lane: 'live', sensitivity: 'unknown', stillAllowed: allowed })
  if (result.status === 'unavailable') {
    // An unreadable answer is retried once, then left behind so one odd message cannot hold back the rest.
    const skip = result.reason === 'invalid_response' && progress.failed
    saveProgress(store, owner, source.job, skip ? last : progress.after, result.reason === 'invalid_response' && !skip, nowMs)
    return skip ? { learned: 0, done } : { learned: 0, waiting: result.reason, done: true }
  }
  if (!allowed()) return { learned: 0, waiting: 'permission', done: true }

  let learned = 0
  store.transaction(() => {
    for (const answer of result.answers.facts) {
      const statement = statements[Number(answer.id)]
      if (!statement?.current() || !answer.lasting || !statement.quote.includes(answer.quote)) continue
      const target = subjectOf(store, owner, statement, answer)
      if (!target || !isShareablePublicLine(`${answer.topic}: ${answer.fact}`)) continue
      const replaced = known[Number(answer.replaces?.slice(1))]?.claim
      const sameSubject = replaced?.subjectId === target.subject && replaced.predicate === target.predicate
      const saved = store.claims.reconcileClaim({
        owner, brain: 'work', subjectId: target.subject, predicate: target.predicate,
        qualifier: sameSubject ? replaced.qualifier : answer.topic.toLowerCase(), value: answer.fact, cardinality: 'single',
        trustTag: 'agent_consolidated', consolidationScope: 'agent_consolidated', ambientInference: true,
        sensitivity: 'normal', occurredAt: statement.at, sourceRef: statement.sourceRef, sourceQuote: answer.quote,
      })
      if (saved.action !== 'NOOP') learned += 1
    }
    saveProgress(store, owner, source.job, last, false, nowMs)
  })
  return { learned, done }
}

/** Who a fact belongs to, or nothing when it is hearsay, private or about someone the directory cannot name. */
function subjectOf(store: Store, owner: string, statement: Statement, answer: z.infer<typeof factSchema>) {
  if (answer.about === 'speaker' && statement.speaker) return { subject: statement.speaker.subject, predicate: PERSON_FACT }
  if (statement.from !== 'owner') return
  if (answer.about === 'other') {
    const people = answer.name ? store.context.services.twinDirectory?.findByName(owner, answer.name) ?? [] : []
    if (people.length === 1) return { subject: people[0]!, predicate: answer.tellable ? PERSON_FACT : PERSON_NOTE }
    return
  }
  return answer.tellable ? { subject: owner, predicate: PERSON_FACT } : undefined
}

function knownFacts(store: Store, owner: string, statements: readonly Statement[]): Array<{ claim: KbClaimRecord, name: string }> {
  const names = new Map([[owner, 'the owner']])
  for (const { speaker } of statements) if (speaker) names.set(speaker.subject, speaker.name)
  // The chief may have filed part of what it was told while it was told.
  for (const id of store.claims.subjectsFrom(owner, statements.map(statement => statement.sourceRef))) {
    if (!names.has(id)) names.set(id, id.replace(/^people\//u, ''))
  }
  return store.claims.queryClaims({ owner, brain: 'work', subjectIds: [...names.keys()], status: 'active', maxSensitivity: 'normal', limit: 200 })
    .filter(claim => claim.predicate === PERSON_FACT || claim.predicate === PERSON_NOTE)
    .map(claim => ({ claim, name: names.get(claim.subjectId)! }))
}

/** Knowledge findings the reading pipeline saved with a verified quote. */
const conversationStatements: Source = Object.assign((input: LearnFactsInput, after: number) => {
  const { store, owner } = input
  const rows = store.rawDb.prepare(`SELECT f.rowid AS cursor, f.event, f.quote, f.summary, i.source, i.member, i.stream, i.occurred,
      json_extract(e.data,'$.author') AS author
    FROM reading_findings f JOIN reading_items i USING(scope,version,event) JOIN events e ON e.id=f.event
    WHERE f.owner=? AND f.kind='knowledge' AND f.rowid>? AND i.rules IS NULL ORDER BY f.rowid LIMIT ?`).all(owner, after, BATCH)
  const statements = rows.flatMap((row): Statement[] => {
    const author = participantRefSchema.safeParse(row.author).data
    const stream = String(row.stream)
    const ref = streamSchema.safeParse(stream).data
    if (!author || (ref && input.streamSensitivity?.(ref) === 'l4')) return []
    const current = () => !store.funnel.isMuted(owner, { stream: stream as Ref, sender: author }) && Boolean(store.rawDb.prepare(
      'SELECT 1 FROM reading_items WHERE owner=? AND event=? AND stream=? AND rules IS NULL').get(owner, String(row.event), stream))
    if (!current()) return []
    const own = author === row.member
    const directory = store.context.services.twinDirectory
    const handle = { accountId: String(row.member), participantRef: author }
    return [{
      cursor: Number(row.cursor), from: own ? 'owner' : 'contact', toChief: false,
      at: String(row.occurred), sourceRef: String(row.event) as Ref, quote: String(row.quote), summary: String(row.summary), current,
      ...(own ? {} : { speaker: {
        subject: directory?.pageSlug(owner, handle) ?? author,
        name: store.archive.accountName({ connector: String(row.source), sessionOwner: String(row.member) as Ref }, author),
      } }),
    }]
  })
  return { statements, last: Number(rows.at(-1)?.cursor ?? after), read: rows.length }
}, { job: 'facts:conversations' })

/** Questions and remarks the owner typed to the Chief. Automations and wake-ups have no visible question. */
const chiefStatements: Source = Object.assign((input: LearnFactsInput, after: number) => {
  const { store, owner } = input
  const rows = store.rawDb.prepare(`SELECT rowid AS cursor, request_id, session_id, main_question, created_at FROM durable_requests
    WHERE owner=? AND scope='chief_ask' AND main_question<>'' AND status='completed' AND rowid>? ORDER BY rowid LIMIT ?`)
    .all(owner, after, BATCH)
  const statements = rows.filter(row => !isPrivateSession(store, String(row.session_id))).map((row): Statement => ({
    cursor: Number(row.cursor), from: 'owner', toChief: true, at: new Date(Number(row.created_at)).toISOString(),
    sourceRef: `chief:${String(row.request_id)}`, quote: String(row.main_question).slice(0, 1_200), current: () => true,
  }))
  return { statements, last: Number(rows.at(-1)?.cursor ?? after), read: rows.length }
}, { job: 'facts:chief' })

const progressSchema = z.object({ after: z.number().int(), failed: z.boolean() })

function readProgress(store: Store, owner: string, job: string): z.infer<typeof progressSchema> {
  const row = store.rawDb.prepare('SELECT fingerprint FROM reading_maintenance WHERE owner=? AND job=?').get(owner, job)
  try { return progressSchema.parse(JSON.parse(String(row?.fingerprint))) } catch { return { after: 0, failed: false } }
}

function saveProgress(store: Store, owner: string, job: string, after: number, failed: boolean, nowMs: number): void {
  store.rawDb.prepare(`INSERT INTO reading_maintenance(owner,job,fingerprint,reason,updated_at) VALUES(?,?,?,NULL,?)
    ON CONFLICT(owner,job) DO UPDATE SET fingerprint=excluded.fingerprint, updated_at=excluded.updated_at`)
    .run(owner, job, JSON.stringify({ after, failed }), nowMs)
}

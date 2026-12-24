import type { Store } from '../storage/store.ts'
import { isShareablePublicLine, namedPersonSlug, PERSON_FACT, PERSON_NOTE } from './about-you.ts'

export interface ToldFact {
  owner: string
  /** The chief's session, whose running request holds the owner's own words. */
  sessionId?: string
  /** "owner", or the person's name as the owner says it. */
  about: string
  topic: string
  fact: string
  quote: string
  tellable: boolean
  /** The last day the fact holds, as YYYY-MM-DD. */
  until?: string
  at: number
}

export type ToldResult =
  | { ok: true, about: string, page: string, note: string }
  | { ok: false, reason: 'not_said_now' | 'several_people' | 'private' | 'bad_date', note: string }

const refuse = (reason: Extract<ToldResult, { ok: false }>['reason'], note: string): ToldResult => ({ ok: false, reason, note })

/** What the owner typed for the turn that is running, or nothing in an automation, a wake-up or another assistant. */
function ownerWords(store: Store, owner: string, sessionId?: string) {
  if (!sessionId) return
  const row = store.rawDb.prepare(`SELECT request_id, main_question FROM durable_requests
    WHERE owner=? AND scope='chief_ask' AND session_id=? AND status='in_flight' AND main_question<>'' ORDER BY rowid DESC LIMIT 1`).get(owner, sessionId)
  return row && { ref: `chief:${String(row.request_id)}`, text: String(row.main_question) }
}

/**
 * Files what the owner just told the chief as a fact about a person, where the upkeep files what it learns. The
 * chief decides what the sentence means. Code checks that the owner typed the quoted words in this very turn, whom
 * the name can mean, and the date.
 */
export function rememberTold(store: Store, input: ToldFact): ToldResult {
  const { owner, about, topic, fact, quote, until, at } = input
  const said = ownerWords(store, owner, input.sessionId)
  if (!said || !quote.trim() || !said.text.includes(quote.trim())) {
    return refuse('not_said_now', 'The quote must be the exact words of the owner\'s message in this turn.')
  }
  if (!isShareablePublicLine(`${topic}: ${fact}`)) return refuse('private', 'Private or secret content is not kept on a page.')
  let end: Date | undefined
  if (until) {
    const [year, month, day] = until.split('-').map(Number)
    end = new Date(year!, month! - 1, day! + 1)
    if (new Date(year!, month! - 1, day!).getMonth() !== month! - 1 || end.getTime() <= at) return refuse('bad_date', 'The end date does not exist or has passed.')
  }
  const people = about === 'owner' ? [] : store.context.services.twinDirectory?.findByName(owner, about) ?? []
  if (people.length > 1) return refuse('several_people', `More than one person is called ${about}. Ask the owner which one.`)
  const subject = about === 'owner' ? owner : people[0] ?? namedPersonSlug(about)
  store.claims.reconcileClaim({
    owner, brain: 'work', subjectId: subject, predicate: input.tellable ? PERSON_FACT : PERSON_NOTE,
    qualifier: topic.toLowerCase(), value: fact, cardinality: 'single',
    trustTag: 'agent_consolidated', consolidationScope: 'agent_consolidated', ambientInference: true, sensitivity: 'normal',
    occurredAt: new Date(at).toISOString(), tValidTo: end?.toISOString(), sourceRef: said.ref, sourceQuote: quote.trim(),
  })
  const page = about === 'owner' ? '大脑 › 关于你' : `大脑 › 知识 › 人 › ${about}`
  return { ok: true, about, page, note: 'Tell the owner in a few plain words where it is kept. Do not mention ids or file paths.' }
}

/**
 * Someone the owner spoke of before the directory met them has a page under their name. Once the directory knows
 * exactly one person of that name, what was said moves to that person's page.
 */
export function adoptNamedPeople(store: Store, owner: string): string[] {
  const directory = store.context.services.twinDirectory
  const adopted: string[] = []
  if (!directory) return adopted
  for (const subject of store.claims.personSubjects(owner)) {
    if (!subject.startsWith('people/')) continue
    const known = directory.findByName(owner, subject.slice('people/'.length).replaceAll('-', ' '))
    if (known.length !== 1 || known[0] === subject) continue
    store.claims.moveSubject(owner, subject, known[0]!)
    adopted.push(subject)
  }
  return adopted
}

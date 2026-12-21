import { createHash } from 'node:crypto'
import {
  detectL4OrSecretLeak, parseRef, type IndexedPersonEntry, type PeopleDirectory, type PeopleHost, type PeopleSession,
  type PeopleStorage, type PersonCard, type PersonEvidence, type PersonHandle,
} from '../../core/sdk/index.ts'
import { canonicalParticipant } from './person-identity.ts'

// Session hashes use hex in Markdown because the work-brain secret detector rejects high-entropy Base64.
export function pageScope(sessionId: string): string {
  const digest = /^work:person:([A-Za-z0-9_-]{43})$/u.exec(sessionId)?.[1]
  if (!digest) return ''
  const bytes = Buffer.from(digest, 'base64url')
  return bytes.toString('base64url') === digest ? 'work:person:' + bytes.toString('hex') : ''
}

export function sessionHandle(owner: string, seed: Parameters<PeopleDirectory['forSession']>[1]): PersonHandle | null {
  if (seed.scenario !== 'work' || seed.kind !== 'person' || seed.key[0] !== owner || seed.key.length !== 4 ||
      seed.authors.length !== 1 || !seed.key[2] || !seed.key[3] || seed.key[3] !== seed.authors[0]) return null
  try {
    const accountId = canonicalParticipant(seed.key[2])
    const participantRef = canonicalParticipant(seed.key[3])
    const account = parseRef(accountId)
    const peer = parseRef(participantRef)
    if (account.platform !== peer.platform || account.tenant !== peer.tenant || accountId === participantRef ||
        peer.nativeId === owner || participantRef === owner) return null
    return { accountId, participantRef }
  } catch { return null }
}

export function safeLabel(value: string, ref?: string): string {
  const label = value.trim().replace(/[\p{Cc}\p{Cf}\[\]<>`]/gu, ' ').replace(/\s+/gu, ' ').trim()
  if (detectL4OrSecretLeak(label).leaked || /ref:|\/participant\//iu.test(label)) return ''
  if (ref) {
    const raw = parseRef(ref).nativeId
    if (label === raw || (raw.length >= 5 && label.includes(raw))) return ''
  }
  return label.slice(0, 120)
}

export function appendInteractions(db: PeopleStorage, owner: string, personId: string, session: PeopleSession) {
  const append = db.prepare(`
    INSERT INTO work_person_evidence(owner, person_id, event_key, at, direction)
    VALUES (?, ?, ?, ?, ?)`)
  for (const event of session.interactions()) {
    if (!event.isSelf && event.author !== session.seed.key[3]) continue
    const key = createHash('sha256').update(JSON.stringify([owner, personId, event.id])).digest('hex').slice(0, 24)
    append.run(owner, personId, key, event.at, event.isSelf ? 'outbound' : 'inbound')
  }
}

export function evidenceLog(db: PeopleStorage, owner: string, personId: string): PersonEvidence[] {
  return db.prepare(`SELECT event_key, at, direction FROM work_person_evidence
    WHERE owner=? AND person_id=? ORDER BY seq`).all(owner, personId).map(row => ({
    id: String(row.event_key), at: Number(row.at), direction: row.direction === 'inbound' ? 'inbound' : 'outbound',
  }))
}

export function openWith(db: PeopleStorage, owner: string, handle: PersonHandle) {
  const row = db.prepare(`
    SELECT sum(state='pending_me') AS mine, sum(state='waiting_other') AS theirs
    FROM open_loops WHERE owner=? AND counterparty=? AND json_extract(metadata_json,'$.accountId')=?
      AND state IN ('pending_me','waiting_other') AND coalesce(unified_state,state)=state AND superseded_by_id IS NULL
  `).get(owner, handle.participantRef, handle.accountId)
  return { waitingOnMe: Number(row?.mine ?? 0), waitingOnThem: Number(row?.theirs ?? 0) }
}

export function interactionSummary(evidence: readonly PersonEvidence[]): string {
  const received = evidence.filter(event => event.direction === 'inbound').length
  const last = evidence.reduce((max, event) => Math.max(max, event.at), 0)
  return evidence.length
    ? `${received} received, ${evidence.length - received} sent. Last interaction on ${new Date(last).toISOString().slice(0, 10)}.`
    : 'No recorded interactions.'
}

export async function publishPerson(host: PeopleHost, person: IndexedPersonEntry, card: PersonCard, sessionId?: string,
  wikilinks?: readonly string[]) {
  const { dualBrain, owner } = host
  const summary = [card.displayName, card.title, card.organization, card.summary].filter(Boolean).join('\n\n')
  // Each continuation stays below the work brain's Markdown size limit. SQL preserves insertion order on retries.
  const block = 128
  for (let offset = 0; offset === 0 || offset < card.evidence.length; offset += block) {
    const slug = offset ? `${person.pageSlug}-evidence-${offset / block + 1}` : person.pageSlug
    const page = dualBrain.readPage('work', slug, 'owner')
    const recorded = new Set(page?.timeline.match(/[0-9a-f]{24}/gu))
    const missing = card.evidence.slice(offset, offset + block).filter(entry => !recorded.has(entry.id))
    const compiledTruth = offset ? 'Interaction history' : summary
    if (page && !missing.length && page.title === card.displayName &&
        page.compiledTruth === compiledTruth && page.frontmatter.session_id === sessionId) continue
    const timelineEntry = missing.map((entry, i) =>
      `${i ? '- ' + new Date(entry.at).toISOString() + ' | ' : ''}${entry.direction} [${entry.id}]`).join('\n')
    await dualBrain.writePage({
      owner, brain: 'work', slug, title: card.displayName, compiledTruth,
      timelineEntry, appendTimeline: true, nowMs: missing[0]?.at ?? host.nowMs(),
      sourceRef: 'work:' + slug, trustTag: 'third_party_untrusted', sensitivity: 'normal', syncClaims: false,
      wikilinks, extraFrontmatter: {
        subject_id: sessionId ?? person.openId,
        ...(sessionId && { session_id: sessionId, project: sessionId, applies_to: sessionId }),
      },
    })
  }
}

import {
  parseRef, truncateToTokenBudget, type IdentityAddress, type IndexedPersonEntry, type Participant, type PeopleDirectory,
  type PeopleHost, type PeopleSession, type PeopleStorage, type PersonCard, type PersonHandle, type PersonObservation,
} from '../../core/sdk/index.ts'
import { IdentityMatcher } from './identity-matcher.ts'
import { bindIdentity, canonicalParticipant, identityKey, participantKey, readKnownPerson, readParticipant } from './person-identity.ts'
import { addAliases, aliasesFor, inPeopleTransaction, peopleStamp, writePerson } from './people-view.ts'
import { appendInteractions, evidenceLog, interactionSummary, openWith, pageScope, publishPerson, safeLabel, sessionHandle } from './people-projection.ts'

function addressOf(input: PersonObservation): IdentityAddress {
  if (input.participantRef) return { participantRef: input.participantRef, accountId: input.accountId }
  const openId = input.openId?.trim()
  if (input.sourceRef.startsWith('ref:') && parseRef(input.sourceRef).kind === 'participant') {
    const parts = parseRef(input.sourceRef)
    if (openId !== parts.nativeId || (input.network && input.network !== parts.platform)) throw new Error('Conflicting participant reference')
    return { participantRef: canonicalParticipant(input.sourceRef), accountId: input.accountId }
  }
  if (!openId || !/^ou_[a-zA-Z0-9_-]{2,}$/u.test(openId)) throw new Error('Invalid open_id')
  return { network: input.network || input.sourceRef.split(':')[0] || 'im', externalId: openId, accountId: input.accountId }
}

type Options = Pick<PeopleHost, 'store' | 'dualBrain'> & Partial<PeopleHost>

export class PeopleIndex implements PeopleDirectory {
  private readonly host: PeopleHost
  private readonly db: PeopleStorage
  private readonly owner: string
  readonly identity: IdentityMatcher
  private timer?: ReturnType<typeof setInterval>
  private projecting?: Promise<void>
  private stopped = false

  constructor(options: Options) {
    this.host = { owner: 'owner', sessions: () => [], nowMs: Date.now, ...options }
    this.db = options.store.peopleStorage
    this.owner = this.host.owner
    if (!this.owner.trim()) throw new Error('Owner is required')
    this.identity = new IdentityMatcher(this.db, this.owner)
  }

  readonly pageScope = pageScope

  version() { return this.stopped ? '' : peopleStamp(this.db, this.owner) }

  private entry(row: Record<string, unknown>): IndexedPersonEntry {
    const pageSlug = String(row.page_slug)
    const openId = pageSlug.slice('people/'.length)
    const canonicalName = safeLabel(String(row.display_name))
    return {
      identities: [], records: [], page: null,
      openId, personId: String(row.person_id), canonicalName, pageSlug, vipWeight: Number(row.vip_weight),
      aliases: aliasesFor(this.db, this.owner, openId).map(a => safeLabel(a)).filter(a => a && a !== canonicalName),
    }
  }

  private record(input: PersonObservation) {
    const owner = this.owner
    if (this.stopped || input.owner !== owner) throw new Error('Unavailable directory owner')
    const address = addressOf(input)
    const key = identityKey(address)
    const ref = key.externalId.startsWith('ref:') ? key.externalId : undefined
    const linked = readParticipant(this.db, owner, address)
    const name = safeLabel(input.canonicalName, ref) || safeLabel(String(linked?.display_name ?? ''), ref) || 'Contact'
    const openId = participantKey(owner, ref ? key.accountId : key.network, key.externalId)
    const personId = linked ? String(linked.person_id) : 'person:' + openId
    const pageSlug = 'people/' + openId
    if (linked && linked.page_slug !== pageSlug) {
      this.db.prepare('UPDATE kb_people_v2 SET page_slug=? WHERE owner=? AND person_id=?').run(pageSlug, owner, personId)
    }
    const at = input.at ?? this.host.nowMs()
    const prev = linked && String(linked.display_name)
    if (!linked || prev !== name || input.vipWeight !== undefined || input.team || input.role || input.pinyin) {
      if (!writePerson(this.db, {
        personId, owner, displayName: name, pageSlug, updatedAtIso: new Date(at).toISOString(),
        vipWeight: input.vipWeight, team: input.team, roleSummary: input.role, pinyin: input.pinyin,
      })) throw new Error('Person owner mismatch')
    }
    if (!linked) bindIdentity(this.db, { ...address, owner, personId, verifiedSource: 'api_exact' })
    const prior = linked && linked.page_slug !== pageSlug
      ? aliasesFor(this.db, owner, String(linked.page_slug).slice('people/'.length)) : []
    const aliases = [...prior, ...(input.aliases ?? []), ...(prev && prev !== name && prev !== 'Contact' ? [prev] : [])]
    addAliases(this.db, owner, openId, name,
      aliases.map(a => safeLabel(a, ref)).filter(a => a && a !== name), 'work:directory', at)
    return personId
  }

  observe(accountId: string, participant: Participant): void {
    if (participant.kind !== 'human' || participant.ref === accountId || participant.ref === this.owner ||
      parseRef(participant.ref).nativeId === this.owner || this.stopped) return
    inPeopleTransaction(this.db, () => this.record({
      owner: this.owner, accountId, participantRef: participant.ref, canonicalName: participant.displayName,
      sourceRef: 'work:directory',
    }))
  }

  private async projectSession(session: PeopleSession) {
    const handle = sessionHandle(this.owner, session.seed)
    if (!handle) return
    const { accountId, participantRef } = handle
    const current = this.db.prepare(`SELECT revoked_at FROM kb_person_identities
      WHERE owner=? AND account_id=? AND network=? AND external_id=?`)
      .get(this.owner, accountId, parseRef(participantRef).platform, participantRef)
    if (current?.revoked_at != null) return
    const personId = inPeopleTransaction(this.db, () => {
      const id = this.record({ owner: this.owner, accountId, participantRef,
        canonicalName: session.seed.title, sourceRef: 'work:directory' })
      appendInteractions(this.db, this.owner, id, session)
      const count = Number(this.db.prepare('SELECT count(*) AS n FROM work_person_evidence WHERE owner=? AND person_id=?')
        .get(this.owner, id)?.n)
      const weight = 1 + Math.min(1.5, Math.log2(count + 1) / 4)
      this.db.prepare('UPDATE kb_people_v2 SET vip_weight=? WHERE owner=? AND person_id=? AND vip_weight<>?')
        .run(weight, this.owner, id, weight)
      return id
    })
    const row = this.getPersonV2(this.owner, personId)
    if (row) await publishPerson(this.host, row, this.card(row, handle), pageScope(session.id))
  }

  private async refresh() {
    const failures: unknown[] = []
    for (const session of this.host.sessions()) {
      if (this.stopped) return
      try { await this.projectSession(session) } catch (error) { failures.push(error) }
    }
    if (!failures.length) this.host.settled?.()
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, 'People projection failed')
  }

  project(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    this.projecting ??= this.refresh().finally(() => { this.projecting = undefined })
    return this.projecting
  }

  start() {
    if (this.timer || this.stopped) return
    let lastVersion: string | undefined
    const tick = () => {
      if (this.projecting || this.stopped) return
      const version = this.host.archiveVersion?.()
      if (version && version === lastVersion) return
      this.project().then(() => { lastVersion = version }).catch(error => this.host.onError?.(error))
    }
    this.timer = setInterval(tick, 15_000)
    this.timer.unref()
    tick()
  }

  async stop() {
    this.stopped = true
    clearInterval(this.timer)
    this.identity.retire()
    await this.projecting
  }

  openWith(handle: PersonHandle) {
    if (this.stopped || !readParticipant(this.db, this.owner, handle)) return { waitingOnMe: 0, waitingOnThem: 0 }
    return openWith(this.db, this.owner, handle)
  }

  private card(person: IndexedPersonEntry & { title?: string; organization?: string }, handle?: PersonHandle): PersonCard {
    const evidence = evidenceLog(this.db, this.owner, person.personId)
    const displayName = safeLabel(person.canonicalName, handle?.participantRef) || 'Contact'
    return {
      displayName, aliases: person.aliases.map(alias => safeLabel(alias, handle?.participantRef)).filter(Boolean),
      ...(person.title && { title: person.title }), ...(person.organization && { organization: person.organization }),
      summary: interactionSummary(evidence), evidence,
      ...(handle ? this.openWith(handle) : { waitingOnMe: 0, waitingOnThem: 0 }),
    }
  }

  resolve(handle: PersonHandle) {
    if (this.stopped) return null
    const row = readParticipant(this.db, this.owner, handle)
    if (!row) return null
    const person = this.getPersonV2(this.owner, String(row.person_id))
    return person && this.card(person, handle)
  }

  summaryForSession(owner: string, seed: Parameters<PeopleDirectory['forSession']>[1]) {
    if (owner !== this.owner || this.stopped) return null
    const handle = sessionHandle(owner, seed)
    const row = handle && readParticipant(this.db, owner, handle)
    if (!row || typeof row.person_id !== 'string') return null
    const counts = this.db.prepare(`SELECT count(*) AS total, sum(direction='inbound') AS received, max(at) AS last_at
      FROM work_person_evidence WHERE owner=? AND person_id=?`).get(owner, row.person_id)
    if (!counts?.total) return null
    return {
      received: Number(counts.received), sent: Number(counts.total) - Number(counts.received), lastAt: Number(counts.last_at),
    }
  }

  forSession(owner: string, seed: Parameters<PeopleDirectory['forSession']>[1]): PersonCard | null {
    if (owner !== this.owner || this.stopped) return null
    const handle = sessionHandle(owner, seed)
    if (!handle) return null
    const card = this.resolve(handle)
    if (!card) return null
    return { ...card, evidence: card.evidence.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id)) }
  }

  rank(handles: readonly PersonHandle[]): PersonHandle[] {
    return handles.map(handle => ({ handle, weight: this.getVipWeight(this.owner, handle.participantRef, handle.accountId) }))
      .sort((a, b) => b.weight - a.weight).map(row => row.handle)
  }

  context(handle: PersonHandle, tokenBudget: number): string {
    const card = this.resolve(handle)
    if (!card || tokenBudget <= 0) return ''
    return truncateToTokenBudget(
      `${card.displayName}: ${card.summary} Waiting on me: ${card.waitingOnMe}. Waiting on them: ${card.waitingOnThem}.`, tokenBudget)
  }

  getVipWeight(owner: string, raw: string, accountId?: string) {
    if (this.owner !== owner || this.stopped) return 1
    return Number(readKnownPerson(this.db, owner, raw, accountId)?.vip_weight ?? 1)
  }

  ownsPage(slug: string, owner = this.owner) {
    if (owner !== this.owner || this.stopped || !/^people\/pid_[a-f0-9]{32}(?:-evidence-\d+)?$/u.test(slug)) return false
    return !!this.db.prepare(`SELECT 1 FROM kb_people_v2 p
      JOIN kb_person_identities i ON i.owner=p.owner AND i.origin_person_id=p.person_id
      WHERE p.owner=? AND p.page_slug=? AND i.revoked_at IS NULL`)
      .get(owner, slug.replace(/-evidence-\d+$/u, ''))
  }

  pageLinks(owner: string) {
    if (this.owner !== owner || this.stopped) return []
    return this.db.prepare(`SELECT DISTINCT p.person_id, p.page_slug FROM kb_people_v2 p
      JOIN kb_person_identities i ON i.owner=p.owner AND i.origin_person_id=p.person_id
      WHERE p.owner=? AND i.revoked_at IS NULL`).all(owner)
      .map(row => ({ personId: String(row.person_id), pageSlug: String(row.page_slug) }))
  }

  scanQuery(owner: string, query: string, accountId?: string, scopes?: readonly string[]): IndexedPersonEntry[] {
    if (owner !== this.owner || this.stopped) return []
    const ids = new Set<string>()
    const text = query.replace(/ref:[^\s/?#]+\/[^\s/?#]+\/participant\/[\w.!~*'()%-]+/gu, raw => {
      const id = this.identity.resolveHandleOrId(raw, accountId, owner)
      if (id && id !== raw) ids.add(id)
      return ' '
    })
    if (text.trim()) {
      for (const hit of this.identity.scanText(text, { owner, accountId })) ids.add(hit.personId)
      if (!accountId) for (const m of text.matchAll(/\bou_[a-zA-Z0-9_-]{2,}\b/gu)) {
        const person = readKnownPerson(this.db, owner, m[0])
        if (person) ids.add(String(person.person_id))
      }
    }
    const matches: IndexedPersonEntry[] = []
    for (const id of ids) {
      const person = this.getPersonV2(owner, id)
      if (!person || !this.ownsPage(person.pageSlug, owner)) continue
      if (scopes !== undefined) {
        const session = this.host.dualBrain.readPage('work', person.pageSlug, 'owner')?.frontmatter.session_id
        if (!session || !scopes.some(scope => pageScope(scope) === session)) continue
      }
      const { openId, canonicalName, aliases, vipWeight, pageSlug } = person
      matches.push({ openId, personId: 'person:' + openId, canonicalName, aliases, vipWeight, pageSlug,
        identities: [], records: [], page: null })
    }
    return matches.sort((a, b) => b.vipWeight - a.vipWeight)
  }

  getPersonV2(owner: string, id: string) {
    if (owner !== this.owner || this.stopped) return null
    const row = this.db.prepare('SELECT * FROM kb_people_v2 WHERE owner=? AND person_id=?').get(owner, id)
    if (!row) return null
    const person = this.entry(row)
    return {
      ...person, displayName: person.canonicalName,
      ...(row.role_summary ? { title: safeLabel(String(row.role_summary)) } : {}),
      ...(row.team ? { organization: safeLabel(String(row.team)) } : {}),
    }
  }

  async upsertPerson(input: PersonObservation) {
    const id = inPeopleTransaction(this.db, () => this.record(input))
    const person = this.getPersonV2(input.owner, id)
    if (!person) throw new Error('Missing person')
    await publishPerson(this.host, person, this.card(person), undefined, input.wikilinks)
    return person
  }

  findByNameOrAlias(owner: string, query: string, accountId?: string) {
    return this.scanQuery(owner, query, accountId)
  }

  resolveByOpenId(owner: string, id: string) {
    if (owner !== this.owner || this.stopped || !/^ou_[\w-]+$/u.test(id)) return null
    const row = readKnownPerson(this.db, owner, id)
    if (!row) return null
    const person = this.entry(row)
    if (!this.ownsPage(person.pageSlug, owner)) return null
    return { ...person, page: this.host.dualBrain.readPage('work', person.pageSlug, 'owner') }
  }

  resolveByIdentity(owner: string, network: string, externalId: string, accountId?: string) {
    if (owner !== this.owner || this.stopped) return null
    const row = readParticipant(this.db, owner, { network, externalId, accountId })
    return row ? this.entry(row) : null
  }

  setVipWeight(owner: string, raw: string, weight: number) {
    if (owner !== this.owner || this.stopped || !Number.isFinite(weight) || weight <= 0) return null
    const row = readKnownPerson(this.db, owner, raw)
    if (!row) return null
    const id = String(row.person_id)
    this.db.prepare('UPDATE kb_people_v2 SET vip_weight=? WHERE owner=? AND person_id=?').run(weight, owner, id)
    return this.getPersonV2(owner, id)
  }

  linkIdentity(input: Parameters<PeopleDirectory['linkIdentity']>[0]) {
    if (input.owner !== this.owner || this.stopped) throw new Error('Identity owner mismatch')
    bindIdentity(this.db, input)
  }

  revokeIdentity(input: IdentityAddress & { owner: string; personId: string }) {
    if (input.owner !== this.owner || this.stopped) return false
    const key = identityKey(input)
    return this.db.prepare(`UPDATE kb_person_identities SET revoked_at=? WHERE owner=? AND account_id=?
      AND network=? AND external_id=? AND origin_person_id=? AND revoked_at IS NULL`)
      .run(this.host.nowMs(), this.owner, key.accountId, key.network, key.externalId, input.personId).changes === 1
  }

  listIdentitiesForPerson(id: string) {
    if (this.stopped) return []
    return this.db.prepare(`SELECT account_id, network, external_id, verified_source FROM kb_person_identities
      WHERE owner=? AND origin_person_id=? AND revoked_at IS NULL`).all(this.owner, id)
      .map(row => ({
        network: String(row.network), verifiedSource: String(row.verified_source),
        externalId: participantKey(this.owner, String(row.account_id), String(row.external_id)),
      }))
  }
}

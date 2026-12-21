import type { PeopleStorage, PeopleIdentity, PersonHandle, RegisteredActor, ResolvedActorMention, StreamRoster } from '../../core/sdk/pack.ts'
import { canonicalParticipant, lookupIdentityKey, readParticipant } from './person-identity.ts'
import {
  inPeopleTransaction, listPeopleRows, ownerPersonIds, peopleStamp, replaceAliases, writePerson, type PersonRow,
} from './people-view.ts'

interface TrieNode {
  children: Map<string, TrieNode>
  fail: TrieNode | null
  outputs: Set<string>
}

const SURNAME_HONORIFIC_PATTERNS: readonly RegExp[] = [
  /(?:老|小)([\u4e00-\u9fa5])/gu,
  /([\u4e00-\u9fa5])(?:哥|姐|总|工|老师|老板|同学|神)/gu,
]

function inferChineseSurname(name: string): string | null {
  const trimmed = name.trim()
  if (/^[\u4e00-\u9fa5]{2,4}$/u.test(trimmed)) {
    const compound = ['欧阳', '司马', '上官', '诸葛', '皇甫', '东方', '独孤']
    for (const c of compound) {
      if (trimmed.startsWith(c)) return c
    }
    return [...trimmed][0] ?? null
  }
  return null
}

const ACTOR_SOURCE = 'perception:actor'

function toActor(person: PersonRow): RegisteredActor {
  const surname = person.surname ?? inferChineseSurname(person.displayName) ?? undefined
  return {
    personId: person.personId,
    canonicalName: person.displayName,
    aliases: person.aliases,
    ...(person.email ? { email: person.email } : {}),
    ...(person.pinyin ? { pinyin: person.pinyin } : {}),
    ...(surname ? { surname } : {}),
    ...(person.team ? { team: person.team } : {}),
    vipWeight: person.vipWeight,
    isOwner: person.isOwner,
  }
}

export class IdentityMatcher implements PeopleIdentity {
  private readonly db: PeopleStorage
  private root: TrieNode = { children: new Map(), fail: null, outputs: new Set() }
  private built = false
  private readonly actorsById = new Map<string, RegisteredActor>()
  private readonly rostersByStream = new Map<string, StreamRoster>()

  private retired = false
  private owner?: string
  private seenPeople = ''

  constructor(db: PeopleStorage, owner?: string) {
    this.db = db
    this.owner = owner
    if (owner) this.hydrateFromDb()
  }

  retire(): void {
    this.retired = true
    this.actorsById.clear()
    this.rostersByStream.clear()
    this.root = { children: new Map(), fail: null, outputs: new Set() }
  }

  private bindOwner(owner: string): void {
    if (!owner.trim() || (this.owner && this.owner !== owner)) throw new Error('Actor owner mismatch')
    if (!this.owner) {
      this.owner = owner
      this.hydrateFromDb()
    }
  }

  private hydrateFromDb(): void {
    if (!this.owner) return
    const rosterRows = this.db.prepare('SELECT * FROM stream_rosters WHERE owner=?').all(this.owner)
    for (const r of rosterRows) {
      const roster: StreamRoster = {
        streamId: String(r.stream_id),
        audienceScope: String(r.audience_scope) as StreamRoster['audienceScope'],
        memberPersonIds: JSON.parse(String(r.members_json ?? '[]')) as string[],
        externalMemberIds: JSON.parse(String(r.external_members_json ?? '[]')) as string[],
        sensitivity: String(r.sensitivity ?? 'normal') as StreamRoster['sensitivity'],
        isPlayfulOrNoiseGroup: Number(r.is_playful_group ?? 0) === 1,
      }
      this.rostersByStream.set(roster.streamId, roster)
    }
  }

  registerActor(owner: string, actor: RegisteredActor, nowMs = Date.now()): void {
    if (this.retired) return
    this.bindOwner(owner)
    const surname = actor.surname ?? inferChineseSurname(actor.canonicalName) ?? undefined
    inPeopleTransaction(this.db, () => {
      const written = writePerson(this.db, {
        personId: actor.personId, owner, displayName: actor.canonicalName, pageSlug: `people/${actor.personId}`,
        updatedAtIso: new Date(nowMs).toISOString(), vipWeight: actor.vipWeight, team: actor.team ?? null,
        pinyin: actor.pinyin ?? null, surname: surname ?? null, isOwner: actor.isOwner ?? false,
      })
      if (!written) throw new Error('Actor owner mismatch')
      replaceAliases(this.db, owner, actor.personId, [...(actor.aliases ?? []), ...(actor.handles ?? []), ...(actor.email ? [actor.email] : [])], ACTOR_SOURCE, nowMs)
    })
    this.refreshPeople(true)
  }

  ownerPersonIds(owner: string): string[] {
    return !this.retired && this.owner === owner ? ownerPersonIds(this.db, owner) : []
  }

  sharedIdentity(owner: string, handle: PersonHandle, stream: string, audience: string) {
    if (this.retired || owner !== this.owner) return null
    const key = lookupIdentityKey(handle)
    if (!key) return null
    const { accountId, network, externalId } = key
    const row = this.db.prepare(`
      SELECT i.person_id, i.verified_source
      FROM kb_person_identities i JOIN stream_rosters r ON r.owner=i.owner
      WHERE i.owner=? AND i.account_id=? AND i.network=? AND i.external_id=?
        AND i.revoked_at IS NULL AND i.verified_source IN ('api_exact','owner_confirmed') AND i.person_id<>i.owner
        AND r.stream_id=? AND r.audience_scope=? AND r.sensitivity='normal'
        AND json_array_length(r.external_members_json)=0 AND json_array_length(r.members_json)=2
        AND i.person_id IN (json_extract(r.members_json, '$[0]'), json_extract(r.members_json, '$[1]'))
        AND i.owner IN (json_extract(r.members_json, '$[0]'), json_extract(r.members_json, '$[1]'))
    `).get(owner, accountId, network, externalId, stream, audience)
    return row ? { personId: String(row.person_id), confirmed: row.verified_source === 'owner_confirmed' } : null
  }

  private refreshPeople(force = false, accountId?: string): void {
    if (this.retired || !this.owner) return
    const stamp = JSON.stringify([peopleStamp(this.db, this.owner), accountId])
    if (!force && stamp === this.seenPeople) return
    this.seenPeople = stamp
    this.actorsById.clear()
    this.root = { children: new Map(), fail: null, outputs: new Set() }
    this.built = false
    for (const person of listPeopleRows(this.db, this.owner, accountId)) this.indexActorInMemory(toActor(person))
  }

  registerStreamRoster(owner: string, roster: StreamRoster, nowMs = Date.now()): void {
    if (this.retired) return
    this.bindOwner(owner)
    this.db
      .prepare(
        `INSERT INTO stream_rosters(
          owner, stream_id, audience_scope, members_json, external_members_json,
          sensitivity, is_playful_group, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner, stream_id) DO UPDATE SET
          audience_scope = excluded.audience_scope,
          members_json = excluded.members_json,
          external_members_json = excluded.external_members_json,
          sensitivity = excluded.sensitivity,
          is_playful_group = excluded.is_playful_group,
          updated_at = excluded.updated_at`,
      )
      .run(
        owner,
        roster.streamId,
        roster.audienceScope,
        JSON.stringify(roster.memberPersonIds),
        JSON.stringify(roster.externalMemberIds ?? []),
        roster.sensitivity ?? 'normal',
        roster.isPlayfulOrNoiseGroup ? 1 : 0,
        nowMs,
      )
    this.rostersByStream.set(roster.streamId, roster)
  }

  getActor(personId: string, owner = this.owner, accountId?: string): RegisteredActor | undefined {
    if (owner !== this.owner) return
    this.refreshPeople(false, accountId)
    return this.actorsById.get(personId)
  }

  audience(owner: string, scope: StreamRoster['audienceScope']) {
    if (this.retired || owner !== this.owner) return
    const rows = this.db.prepare(`SELECT members_json, external_members_json, sensitivity
      FROM stream_rosters WHERE owner=? AND audience_scope=? LIMIT 2`).all(owner, scope)
    const row = rows[0]
    if (!row) return
    return {
      members: new Set(JSON.parse(String(row.members_json)) as string[]),
      blocked: rows.length !== 1 || row.sensitivity !== 'normal' || JSON.parse(String(row.external_members_json)).length !== 0,
    }
  }

  getRoster(streamId: string, owner = this.owner): StreamRoster | undefined {
    return owner === this.owner ? this.rostersByStream.get(streamId) : undefined
  }

  resolveHandleOrId(rawIdOrHandle: string | null | undefined, accountId?: string, owner = this.owner): string | null {
    const clean = rawIdOrHandle?.trim()
    if (!clean || owner !== this.owner) return null
    if (this.retired) return clean
    if (clean.startsWith('ref:')) {
      if (!owner) return clean
      let participantRef
      try { participantRef = canonicalParticipant(clean) } catch { return null }
      const row = readParticipant(this.db, owner, { participantRef, accountId })
      return row ? String(row.person_id) : clean
    }
    this.refreshPeople(false, accountId)
    if (this.actorsById.has(clean)) return clean
    const lower = clean.toLowerCase()
    let match: string | undefined
    for (const actor of this.actorsById.values()) {
      if (actor.canonicalName.toLowerCase() === lower || actor.email?.toLowerCase() === lower
        || actor.email?.split('@')[0]?.toLowerCase() === lower || actor.pinyin?.toLowerCase() === lower
        || actor.handles?.some(h => h.toLowerCase() === lower) || actor.aliases?.some(a => a.toLowerCase() === lower)) {
        if (match) return null
        match = actor.personId
      }
    }
    return match ?? clean
  }

  private indexActorInMemory(actor: RegisteredActor): void {
    this.actorsById.set(actor.personId, actor)
    const patterns = new Set<string>([
      actor.personId,
      actor.canonicalName,
      ...(actor.aliases ?? []),
      ...(actor.handles ?? []),
    ])
    if (actor.email) {
      patterns.add(actor.email)
      const localPart = actor.email.split('@')[0]?.trim()
      if (localPart && localPart.length >= 3) patterns.add(localPart)
    }
    if (actor.pinyin && actor.pinyin.length >= 4) patterns.add(actor.pinyin)

    for (const pat of patterns) {
      const clean = pat.trim().toLowerCase()
      if (clean.length < 2) continue
      let node = this.root
      for (const ch of clean) {
        let next = node.children.get(ch)
        if (!next) {
          next = { children: new Map(), fail: null, outputs: new Set() }
          node.children.set(ch, next)
        }
        node = next
      }
      node.outputs.add(actor.personId)
    }
    this.built = false
  }

  private ensureBuilt(): void {
    if (this.built) return
    const queue: TrieNode[] = []
    this.root.fail = this.root
    for (const child of this.root.children.values()) {
      child.fail = this.root
      queue.push(child)
    }
    while (queue.length > 0) {
      const curr = queue.shift()!
      for (const [ch, child] of curr.children.entries()) {
        let f = curr.fail
        while (f && f !== this.root && !f.children.has(ch)) {
          f = f.fail
        }
        child.fail = f?.children.get(ch) ?? this.root
        if (child.fail === child) child.fail = this.root
        for (const outId of child.fail.outputs) {
          child.outputs.add(outId)
        }
        queue.push(child)
      }
    }
    this.built = true
  }

  scanText(text: string, opts: { streamId?: string; speakerId?: string; accountId?: string; owner?: string } = {}): ResolvedActorMention[] {
    if (this.retired || (opts.owner !== undefined && opts.owner !== this.owner)) return []
    this.refreshPeople(false, opts.accountId)
    this.ensureBuilt()
    const results = new Map<string, ResolvedActorMention>()
    const lower = text.toLowerCase()

    // 1. O(n) Aho-Corasick exact name/handle/alias scan
    let node = this.root
    for (const ch of lower) {
      while (node !== this.root && !node.children.has(ch)) {
        node = node.fail ?? this.root
      }
      node = node.children.get(ch) ?? this.root
      for (const pid of node.outputs) {
        if (!results.has(pid)) {
          const actor = this.actorsById.get(pid)
          results.set(pid, {
            personId: pid,
            matchedToken: actor?.canonicalName ?? pid,
            confidence: 1 / node.outputs.size,
            ambiguous: node.outputs.size > 1,
            resolutionKind: 'exact_pattern',
          })
        }
      }
    }

    // 2. First-person deictic pronoun ("我刚提的 PR", "我来改")
    if (opts.speakerId && /(?:我刚|我提|我发|我写|我这边|我的\s*(?:pr|mr|分支))/iu.test(text)) {
      const resolvedSpeaker = this.resolveHandleOrId(opts.speakerId, opts.accountId, opts.owner)
      if (resolvedSpeaker && !results.has(resolvedSpeaker)) {
        results.set(resolvedSpeaker, {
          personId: resolvedSpeaker,
          matchedToken: '我',
          confidence: 0.98,
          ambiguous: false,
          resolutionKind: 'exact_pattern',
        })
      }
    }

    // 3. Roster-scoped colloquial surname honorifics ("老张", "张哥", "小李")
    const roster = opts.streamId ? this.rostersByStream.get(opts.streamId) : undefined
    const rosterSet = roster ? new Set(roster.memberPersonIds) : null

    for (const re of SURNAME_HONORIFIC_PATTERNS) {
      for (const m of text.matchAll(re)) {
        const surname = m[1]!
        const fullToken = m[0]!
        const rosterCandidates = [...this.actorsById.values()].filter(
          (a) => a.surname === surname && (!rosterSet || rosterSet.has(a.personId)),
        )
        const pool =
          rosterCandidates.length > 0
            ? rosterCandidates
            : [...this.actorsById.values()].filter((a) => a.surname === surname)
        if (pool.length === 0) continue
        const isRosterScoped = rosterCandidates.length > 0 && rosterSet !== null
        const conf = pool.length === 1 ? (isRosterScoped ? 0.95 : 0.8) : Number((1 / pool.length).toFixed(3))
        for (const cand of pool) {
          const existing = results.get(cand.personId)
          if (!existing || conf > existing.confidence) {
            results.set(cand.personId, {
              personId: cand.personId,
              matchedToken: fullToken,
              confidence: conf,
              ambiguous: pool.length > 1,
              resolutionKind: isRosterScoped ? 'roster_honorific' : 'global_honorific',
            })
          }
        }
      }
    }

    return [...results.values()].sort((a, b) => b.confidence - a.confidence)
  }
}

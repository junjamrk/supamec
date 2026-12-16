import type { DatabaseSync } from 'node:sqlite'
import { parseRef, type Ref } from '../domain.ts'
import { ensureOwnerIdentities } from '../storage/migrations/052-owner-identities.ts'
import { ensurePeopleUnified } from '../storage/migrations/060-people-unify.ts'
import {
  bindIdentity, canonicalParticipant, identityKey, participantKey, readKnownPerson, readParticipant,
  type IdentityAddress, type IdentityVerifiedSource, type PersonIdentityRecord,
} from './person-identity.ts'
export type { IdentityAddress, IdentityVerifiedSource, PersonIdentityRecord } from './person-identity.ts'
import { inPeopleTransaction, recordExactKeys, writePerson, type ExactKeys } from './people-view.ts'
import type { Store } from '../storage/store.ts'
import type { KbPersonAliasRecord } from '../storage/knowledge-journal.ts'
import { ensureMemoryV3Schema } from './claims-store.ts'
import type { DualBrainKB, ParsedDualZonePage } from './dual-brain.ts'
import type { TrustTag } from './trust.ts'

const OPEN_ID_PATTERN = /^ou_[a-zA-Z0-9_-]{2,}$/u

export function isValidExternalOpenId(value: string): boolean {
  return OPEN_ID_PATTERN.test(value.trim())
}

export function assertValidExternalOpenId(openId: string): string {
  const trimmed = openId.trim()
  if (!isValidExternalOpenId(trimmed)) {
    throw new Error(`Strict open_id indexing requires a valid external open_id (ou_*), received: '${openId}'`)
  }
  return trimmed
}

export interface PersonV2Record {
  personId: string
  owner: string
  displayName: string
  roleSummary: string | null
  vipWeight: number
  pageSlug: string
  updatedAt: string
}

export type UpsertPersonInput = (
  | { participantRef: Ref; openId?: never; network?: never }
  | { openId: string; network?: string; participantRef?: never }
) & {
  owner: string
  accountId?: string
  canonicalName: string
  aliases?: readonly string[]
  email?: string
  /** Exact keys (phone, directory id, union id). An email given above counts too. */
  keys?: ExactKeys
  pinyin?: string
  role?: string
  team?: string
  vipWeight?: number
  verifiedSource?: IdentityVerifiedSource
  sourceRef: string
  confidence?: number
  trustTag?: TrustTag
  note?: string
  wikilinks?: readonly string[]
  at?: number
}

interface TrieNode {
  children: Map<string, TrieNode>
  fail: TrieNode | null
  outputs: Set<string>
}

/**
 * In-memory Aho-Corasick multi-pattern matcher over display_name, aliases, open_id, email, pinyin.
 * Scans raw unsegmented queries (e.g. "王小明昨天发的PR", "Alice Chen") in O(n) time.
 */
export class AhoCorasickPersonMatcher {
  private readonly root: TrieNode = { children: new Map(), fail: null, outputs: new Set() }
  private built = false

  addPattern(pattern: string, openId: string): void {
    const clean = pattern.trim().toLowerCase()
    if (clean.length < 2) return
    let node = this.root
    for (const ch of clean) {
      let next = node.children.get(ch)
      if (!next) {
        next = { children: new Map(), fail: null, outputs: new Set() }
        node.children.set(ch, next)
      }
      node = next
    }
    node.outputs.add(openId)
    this.built = false
  }

  build(): void {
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

  scan(text: string): string[] {
    if (!text.trim()) return []
    this.build()
    const matched = new Set<string>()
    let node = this.root
    for (const ch of text.toLowerCase()) {
      while (node !== this.root && !node.children.has(ch)) {
        node = node.fail ?? this.root
      }
      node = node.children.get(ch) ?? this.root
      for (const id of node.outputs) {
        matched.add(id)
      }
    }
    return [...matched]
  }
}

export interface IndexedPersonEntry {
  /** Stable local page key. Retains the original open_id on legacy pages. */
  openId: string
  personId: string
  canonicalName: string
  aliases: string[]
  vipWeight: number
  identities: PersonIdentityRecord[]
  records: KbPersonAliasRecord[]
  pageSlug: string
  page: ParsedDualZonePage | null
}

function extractDbFromStore(store: Store): DatabaseSync | null {
  return store.rawDb ?? null
}

export class PeopleIndex {
  private readonly store: Store
  private readonly db: DatabaseSync | null
  private readonly dualBrain: DualBrainKB
  private readonly nowMs: () => number
  private readonly matcherByOwner = new Map<string, { stamp: string; matcher: AhoCorasickPersonMatcher }>()

  constructor(options: {
    store: Store
    db?: DatabaseSync
    dualBrain: DualBrainKB
    nowMs?: () => number
  }) {
    this.store = options.store
    this.db = options.db ?? extractDbFromStore(options.store)
    this.dualBrain = options.dualBrain
    this.nowMs = options.nowMs ?? (() => Date.now())
    if (this.db) {
      ensureMemoryV3Schema(this.db)
      ensureOwnerIdentities(this.db)
      ensurePeopleUnified(this.db)
    }
  }

  invalidateMatcher(owner?: string): void {
    if (owner) this.matcherByOwner.delete(owner)
    else this.matcherByOwner.clear()
  }

  private getMatcher(owner: string, accountId?: string): AhoCorasickPersonMatcher {
    const version = this.db?.prepare('SELECT total_changes() AS n, data_version FROM pragma_data_version').get()
    const stamp = JSON.stringify([version?.n, version?.data_version, accountId])
    const existing = this.matcherByOwner.get(owner)
    if (existing?.stamp === stamp) return existing.matcher
    const matcher = new AhoCorasickPersonMatcher()
    if (this.db) {
      // Aliases follow only a live confirmed link. Keeping the original page
      // intact makes it possible to split a mistaken merge without losing data.
      const rows = this.db.prepare(`
        SELECT target.page_slug, original.display_name, a.alias
        FROM kb_people_v2 original
        LEFT JOIN kb_person_identities i ON i.origin_person_id=original.person_id
        JOIN kb_people_v2 target ON target.person_id=coalesce(i.person_id,original.merged_into,original.person_id)
        LEFT JOIN kb_people_aliases a ON a.owner=original.owner AND 'people/' || a.open_id=original.page_slug
        WHERE original.owner=? AND target.owner=? AND i.revoked_at IS NULL
          AND (? IS NULL OR i.account_id=?)
      `).all(owner,owner,accountId ?? null,accountId ?? null)
      for (const row of rows) {
        const key = String(row.page_slug).slice('people/'.length)
        matcher.addPattern(String(row.display_name), key)
        if (row.alias) matcher.addPattern(String(row.alias), key)
      }
    }
    matcher.build()
    this.matcherByOwner.set(owner, { stamp, matcher })
    return matcher
  }

  private mapPersonV2(r: Record<string, unknown>): PersonV2Record {
    return {
      personId: String(r.person_id),
      owner: String(r.owner),
      displayName: String(r.display_name),
      roleSummary: r.role_summary == null ? null : String(r.role_summary),
      vipWeight: Number(r.vip_weight ?? 1.0),
      pageSlug: String(r.page_slug),
      updatedAt: String(r.updated_at),
    }
  }

  private personIdForOpenId(owner: string, openId: string): string {
    return `person:${owner}:${openId}`
  }

  private upsertPersonV2(input: {
    personId: string
    owner: string
    displayName: string
    roleSummary: string | null
    vipWeight?: number
    pageSlug: string
    updatedAtIso: string
  }): void {
    if (!this.db) return
    ensureMemoryV3Schema(this.db)
    writePerson(this.db, input)
  }

  /**
   * Directory projection: records a source participant under its exact scoped identity. Never
   * merges, never writes a page, and never overwrites a person the owner already confirmed or merged.
   */
  observeParticipant(input: {
    owner: string, participantRef: Ref, displayName: string, accountId?: string, keys?: ExactKeys, at?: number
  }): string | null {
    const db = this.db
    if (!db) return null
    const address: IdentityAddress = { participantRef: canonicalParticipant(input.participantRef), accountId: input.accountId }
    const key = identityKey(address)
    const openId = participantKey(input.owner, key.accountId, key.externalId)
    const displayName = input.displayName.trim() || key.externalId
    const personId = inPeopleTransaction(db, () => {
      const linked = readParticipant(db, input.owner, address)
      const id = linked ? String(linked.person_id) : this.personIdForOpenId(input.owner, openId)
      if (!linked) {
        this.upsertPersonV2({ personId: id, owner: input.owner, displayName, roleSummary: null, pageSlug: `people/${openId}`,
          updatedAtIso: new Date(input.at ?? this.nowMs()).toISOString() })
        bindIdentity(db, { ...address, owner: input.owner, personId: id, verifiedSource: 'api_exact' })
      }
      return input.keys ? recordExactKeys(db, input.owner, id, input.keys) : id
    })
    this.invalidateMatcher(input.owner)
    return personId
  }

  linkIdentity(input: IdentityAddress & {
    owner?: string; personId: string; verifiedSource: IdentityVerifiedSource
  }): PersonIdentityRecord {
    if (!this.db) throw new Error('Person database unavailable')
    const record = bindIdentity(this.db, input)
    this.invalidateMatcher(record.owner)
    return record
  }

  revokeIdentity(input: IdentityAddress & { owner: string; personId: string }): boolean {
    if (!this.db) return false
    const { accountId, network, externalId } = identityKey(input)
    const result = this.db.prepare(`
      UPDATE kb_person_identities SET revoked_at=?
      WHERE owner=? AND account_id=? AND network=? AND external_id=? AND person_id=? AND revoked_at IS NULL
    `).run(this.nowMs(), input.owner, accountId, network, externalId, input.personId)
    this.invalidateMatcher(input.owner)
    return result.changes === 1
  }

  listIdentitiesForPerson(personId: string): PersonIdentityRecord[] {
    if (!this.db) return []
    const rows = this.db.prepare(`
      SELECT * FROM kb_person_identities WHERE person_id=? AND revoked_at IS NULL
      ORDER BY account_id, network, external_id
    `).all(personId)
    return rows.map(r => ({
      owner: String(r.owner), accountId: String(r.account_id), network: String(r.network),
      externalId: String(r.external_id), personId: String(r.person_id), verifiedSource: r.verified_source as IdentityVerifiedSource,
    }))
  }

  resolveByIdentity(owner: string, network: string, externalId: string, accountId?: string): PersonV2Record | null {
    const row = this.db && readParticipant(this.db, owner, {network, externalId, accountId})
    return row ? this.mapPersonV2(row) : null
  }

  resolveParticipant(owner: string, participantRef: Ref, accountId?: string): PersonV2Record | null {
    const row = this.db && readParticipant(this.db, owner, {participantRef, accountId})
    return row ? this.mapPersonV2(row) : null
  }

  getPersonV2(owner: string, personId: string): PersonV2Record | null {
    if (!this.db) return null
    const row = this.db.prepare('SELECT * FROM kb_people_v2 WHERE owner = ? AND person_id = ?').get(owner, personId)
    return row ? this.mapPersonV2(row) : null
  }

  getVipWeight(owner: string, personIdOrOpenId: string, accountId?: string): number {
    return Number((this.db && readKnownPerson(this.db, owner, personIdOrOpenId, accountId))?.vip_weight ?? 1)
  }

  setVipWeight(owner: string, personIdOrOpenId: string, vipWeight: number, at?: number, accountId?: string): PersonV2Record | null {
    if (!this.db) return null
    if (!Number.isFinite(vipWeight) || vipWeight <= 0) throw new Error('Invalid vip_weight')
    const target = readKnownPerson(this.db, owner, personIdOrOpenId, accountId)
    if (!target) return null
    const targetId = String(target.person_id)
    const updatedAtIso = new Date(at ?? this.nowMs()).toISOString()
    const res = this.db.prepare(`
      UPDATE kb_people_v2 SET vip_weight = ?, updated_at = ?
      WHERE owner = ? AND person_id = ?
    `).run(vipWeight, updatedAtIso, owner, targetId)
    if (Number(res.changes) === 0) return null
    return this.getPersonV2(owner, targetId)
  }

  async upsertPerson(input: UpsertPersonInput): Promise<IndexedPersonEntry> {
    const owner = input.owner
    if (!owner.trim()) throw new Error('Owner is required')
    // Native producers supply participantRef. A legacy producer may supply a
    // native id with the participant reference itself as verified provenance.
    let ref = input.participantRef
    if (!ref && input.openId && input.sourceRef.startsWith('ref:') && parseRef(input.sourceRef).kind === 'participant') {
      const parts = parseRef(input.sourceRef)
      if (input.openId !== parts.nativeId || (input.network && input.network !== parts.platform)) {
        throw new Error('Conflicting participant reference')
      }
      ref = canonicalParticipant(input.sourceRef)
    }
    const address: IdentityAddress = ref
      ? {participantRef: ref, accountId: input.accountId}
      : {network: input.network?.trim() || input.sourceRef.split(':')[0] || 'im',
        externalId: assertValidExternalOpenId(input.openId ?? ''), accountId: input.accountId}
    const key = identityKey(address)
    const openId = ref ? participantKey(owner, key.accountId, key.externalId) : key.externalId
    const canonicalName = input.canonicalName.trim()
    if (!canonicalName) {
      throw new Error('canonicalName must be non-empty')
    }
    const at = input.at ?? this.nowMs()
    const atIso = new Date(at).toISOString()
    const confidence = input.confidence ?? 1.0
    const allAliases = [...new Set([
      canonicalName,
      ...(input.aliases ?? []),
      ...(input.email ? [input.email] : []),
      ...(input.pinyin ? [input.pinyin] : []),
    ].map(a => a.trim()).filter(Boolean))]

    const pageSlug = `people/${openId}`
    const personId = this.personIdForOpenId(owner, openId)
    const roleSummary = [input.role?.trim(), input.team?.trim()].filter(Boolean).join(' · ') || null
    const persist = () => {
      const linked = this.db && readParticipant(this.db, owner, address)
      if (linked && linked.person_id !== personId) {
        // A refresh of a merged identity must not undo the owner's decision
        // or overwrite the other account's verified name and preferences.
        return this.entryForKey(owner, String(linked.page_slug).slice('people/'.length))
      }
      this.upsertPersonV2({personId, owner, displayName: canonicalName, roleSummary,
        vipWeight: input.vipWeight, pageSlug, updatedAtIso: atIso})
      if (!linked && this.db) this.linkIdentity({...address, owner, personId, verifiedSource: input.verifiedSource ?? 'api_exact'})
      for (const alias of allAliases) {
        this.store.knowledgeJournal.upsertPersonAlias({
          owner, openId, canonicalName, alias, sourceRef: input.sourceRef, confidence, updatedAt: at,
        })
      }
      const keys: ExactKeys = { ...input.keys, ...(input.email ? { email: input.email } : {}) }
      const canonical = this.db ? recordExactKeys(this.db, owner, personId, keys) : personId
      if (canonical !== personId) {
        // Same exact key as a person already known: this record now belongs to that person.
        const merged = this.getPersonV2(owner, canonical)
        return merged ? this.entryForKey(owner, merged.pageSlug.slice('people/'.length)) : null
      }
    }
    const existing = this.db?.isTransaction ? persist() : this.store.transaction(persist)
    if (existing) return existing
    const records = this.store.knowledgeJournal.listPeopleByOpenId(owner,openId)
    const mergedAliases = [...new Set(records.map(r => r.alias))]
    this.invalidateMatcher(owner)

    const truthLines = [
      ref ? `- person_id: \`${personId}\`` : `- open_id: \`${openId}\``,
      `- canonical_name: ${canonicalName}`,
      `- aliases: ${mergedAliases.join(', ')}`,
      ...(input.role ? [`- role: ${input.role.trim()}`] : []),
      ...(input.team ? [`- team: ${input.team.trim()}`] : []),
      `- strict_identity: ${ref ? 'scoped_participant' : 'open_id_only'} (fuzzy_merge=forbidden)`,
      ...(input.note ? ['', input.note.trim()] : []),
    ]

    await this.dualBrain.writePage({
      brain: 'work',
      slug: pageSlug,
      title: `${canonicalName} (${openId})`,
      compiledTruth: truthLines.join('\n'),
      timelineEntry: `Indexed aliases [${mergedAliases.join(', ')}] from ${input.sourceRef}`,
      appendTimeline: true,
      wikilinks: input.wikilinks,
      trustTag: input.trustTag ?? 'owner_verified',
      sensitivity: 'normal',
      sourceRef: input.sourceRef,
      commitMessage: `kb(people): index ${openId}`,
      nowMs: at,
      extraFrontmatter: {
        ...(ref ? {person_id: personId} : {open_id: openId}),
        canonical_name: canonicalName,
      },
    })

    const page = this.dualBrain.readPage('work', pageSlug, 'owner')
    const v2 = this.getPersonV2(input.owner, personId)
    return {
      openId,
      personId,
      canonicalName,
      aliases: mergedAliases,
      vipWeight: v2?.vipWeight ?? input.vipWeight ?? 1.0,
      identities: this.listIdentitiesForPerson(personId),
      records,
      pageSlug,
      page,
    }
  }

  resolveByOpenId(owner: string, rawOpenId: string): IndexedPersonEntry | null {
    const openId = assertValidExternalOpenId(rawOpenId)
    const row = this.db && readKnownPerson(this.db,owner,openId)
    return row ? this.entryForKey(owner,String(row.page_slug).slice('people/'.length)) : null
  }

  private entryForKey(owner: string, openId: string): IndexedPersonEntry | null {
    const v2 = this.db?.prepare('SELECT * FROM kb_people_v2 WHERE owner=? AND page_slug=?').get(owner,`people/${openId}`)
    if (!v2) return null
    const { personId, pageSlug, displayName, vipWeight } = this.mapPersonV2(v2)
    const records = this.store.knowledgeJournal.listPeopleByOpenId(owner,openId)
    return {
      openId, personId, canonicalName: displayName, aliases: [...new Set(records.map(r => r.alias))],
      vipWeight, identities: this.listIdentitiesForPerson(personId), records, pageSlug,
      page: this.dualBrain.readPage('work',pageSlug,'owner'),
    }
  }

  /** Names are candidates. An explicit reference uses exact, case-sensitive identity lookup. */
  scanQuery(owner: string, rawQuery: string, accountId?: string): IndexedPersonEntry[] {
    const entries = new Map<string, IndexedPersonEntry>()
    const add = (entry: IndexedPersonEntry | null) => { if (entry) entries.set(entry.personId, entry) }
    const text = rawQuery.replace(/ref:[^\s/?#]+\/[^\s/?#]+\/participant\/[\w.!~*'()%-]+/gu, raw => {
      let ref: Ref
      try { ref = canonicalParticipant(raw) } catch { return ' ' }
      const person = this.resolveParticipant(owner,ref,accountId)
      if (person) add(this.entryForKey(owner,person.pageSlug.slice('people/'.length)))
      return ' '
    })
    if (text.trim()) {
      for (const key of this.getMatcher(owner,accountId).scan(text)) add(this.entryForKey(owner,key))
      if (!accountId) for (const m of text.matchAll(/\bou_[a-zA-Z0-9_-]{2,}\b/gu)) add(this.resolveByOpenId(owner,m[0]))
    }
    return [...entries.values()]
  }

  findByNameOrAlias(owner: string, query: string, accountId?: string): IndexedPersonEntry[] {
    return this.scanQuery(owner, query, accountId)
  }
}

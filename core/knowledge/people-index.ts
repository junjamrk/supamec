import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { parseRef, type Ref } from '../domain.ts'
import { ensureOwnerIdentities } from '../storage/migrations/052-owner-identities.ts'
import {
  bindIdentity, canonicalParticipant, identityKey, participantKey, readKnownPerson, readParticipant,
  type IdentityAddress, type IdentityVerifiedSource, type PersonIdentityRecord,
} from './person-identity.ts'
export type { IdentityAddress, IdentityVerifiedSource, PersonIdentityRecord } from './person-identity.ts'
import { ensurePolicyAndChannelsSchema } from '../outbound/intents.ts'
import type { Store } from '../storage/store.ts'
import type { KbPersonAliasRecord } from '../storage/knowledge-journal.ts'
import { ensureMemoryV3Schema } from './claims-store.ts'
import type { DualBrainKB, ParsedDualZonePage } from './dual-brain.ts'
import type { TrustTag } from './trust.ts'

const OPEN_ID_PATTERN = /^ou_[a-zA-Z0-9_-]{2,}$/u
export const MAX_OPEN_MERGE_SUGGESTIONS = 5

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

export interface PersonMergeSuggestionRecord {
  id: string
  personA: string
  personB: string
  evidenceDiff: unknown
  status: 'open' | 'merged' | 'distinct'
  createdAt: string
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
        JOIN kb_people_v2 target ON target.person_id=coalesce(i.person_id,original.person_id)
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
    this.db.prepare(`
      INSERT INTO kb_people_v2(person_id, owner, display_name, role_summary, vip_weight, page_slug, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(person_id) DO UPDATE SET
        display_name = excluded.display_name,
        role_summary = COALESCE(excluded.role_summary, kb_people_v2.role_summary),
        vip_weight = CASE WHEN ? IS NOT NULL THEN ? ELSE kb_people_v2.vip_weight END,
        page_slug = excluded.page_slug,
        updated_at = excluded.updated_at
    `).run(
      input.personId,
      input.owner,
      input.displayName,
      input.roleSummary,
      input.vipWeight ?? 1.0,
      input.pageSlug,
      input.updatedAtIso,
      input.vipWeight ?? null,
      input.vipWeight ?? 1.0,
    )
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

  /**
   * Queues a candidate duplicate suggestion for explicit owner confirmation (`kb_person_merge_suggestions`).
   * NEVER auto-merges, and caps open suggestions at `MAX_OPEN_MERGE_SUGGESTIONS` (5).
   */
  proposeMergeSuggestion(input: {
    owner?: string
    personA: string
    personB: string
    evidenceDiff: Record<string, unknown>
    at?: number
  }): PersonMergeSuggestionRecord | null {
    if (!this.db) return null
    ensureMemoryV3Schema(this.db)
    const [a, b] = [input.personA.trim(), input.personB.trim()].sort()
    if (!a || !b || a === b) return null
    const owners = this.db.prepare('SELECT DISTINCT owner FROM kb_people_v2 WHERE person_id IN (?, ?)').all(a,b)
    if (owners.length > 1 || (input.owner && owners.some(r => r.owner !== input.owner))) return null

    // Permanently respect prior 'distinct' rejections!
    const distinctRow = this.db.prepare(`
      SELECT 1 FROM kb_person_merge_suggestions
      WHERE person_a = ? AND person_b = ? AND status = 'distinct'
    `).get(a, b)
    if (distinctRow) {
      return null
    }

    const existing = this.db.prepare(`
      SELECT * FROM kb_person_merge_suggestions
      WHERE person_a = ? AND person_b = ? AND status = 'open'
    `).get(a, b)
    if (existing) {
      return this.mapMergeSuggestion(existing)
    }

    const openCountRow = this.db.prepare("SELECT COUNT(*) AS n FROM kb_person_merge_suggestions WHERE status = 'open'").get() as { n?: number } | undefined
    if (Number(openCountRow?.n ?? 0) >= MAX_OPEN_MERGE_SUGGESTIONS) {
      return null
    }

    const id = `mrg_${createHash('sha256').update(`${a}|${b}`).digest('hex').slice(0, 16)}`
    const nowMs = input.at ?? this.nowMs()
    const createdAt = new Date(nowMs).toISOString()
    this.db.prepare(`
      INSERT INTO kb_person_merge_suggestions(id, person_a, person_b, evidence_diff_json, status, created_at)
      VALUES (?, ?, ?, ?, 'open', ?)
      ON CONFLICT(id) DO UPDATE SET
        evidence_diff_json = excluded.evidence_diff_json,
        status = 'open',
        created_at = excluded.created_at
    `).run(id, a, b, JSON.stringify(input.evidenceDiff), createdAt)

    // Emit unified learning_proposals(kind='person_merge')
    try {
      ensurePolicyAndChannelsSchema(this.db)
      const owner = input.owner ?? String(owners[0]?.owner ?? 'owner')
      const scopeKey = `person_merge:${a}|${b}`
      const alreadyDismissed = this.db.prepare(`
        SELECT 1 FROM learning_proposals
        WHERE owner = ? AND kind = 'person_merge' AND scope_key = ? AND status = 'dismissed'
      `).get(owner, scopeKey)
      const alreadyOpen = this.db.prepare(`
        SELECT 1 FROM learning_proposals
        WHERE owner = ? AND kind = 'person_merge' AND scope_key = ? AND status = 'open'
      `).get(owner, scopeKey)
      if (!alreadyDismissed && !alreadyOpen) {
        this.db.prepare(`
          INSERT INTO learning_proposals(proposal_id, owner, kind, scope_key, payload_json, status, created_at, resolved_at)
          VALUES (?, ?, 'person_merge', ?, ?, 'open', ?, NULL)
        `).run(
          `prop_${randomUUID()}`,
          owner,
          scopeKey,
          JSON.stringify({ suggestionId: id, personA: a, personB: b, evidenceDiff: input.evidenceDiff }),
          nowMs,
        )
      }
    } catch {
      // learning_proposals optional in minimal test DBs
    }

    const row = this.db.prepare('SELECT * FROM kb_person_merge_suggestions WHERE id = ?').get(id)!
    return this.mapMergeSuggestion(row)
  }

  listMergeSuggestions(status: 'open' | 'merged' | 'distinct' | 'all' = 'open'): PersonMergeSuggestionRecord[] {
    if (!this.db) return []
    const rows = this.db.prepare(`
      SELECT * FROM kb_person_merge_suggestions
      WHERE (? = 'all' OR status = ?)
      ORDER BY created_at DESC, id ASC
    `).all(status, status)
    return rows.map(r => this.mapMergeSuggestion(r))
  }

  mergeConfirmed(owner: string, personA: string, personB: string): boolean {
    if (!this.db || personA === personB || !this.getPersonV2(owner,personA) || !this.getPersonV2(owner,personB)) return false
    const result = this.db.prepare(`
      UPDATE kb_person_identities SET person_id = ?, verified_source = 'owner_confirmed'
      WHERE owner = ? AND person_id = ? AND revoked_at IS NULL
    `).run(personA, owner, personB)
    this.invalidateMatcher(owner)
    return Number(result.changes) > 0
  }

  resolveMergeSuggestion(
    id: string,
    decision: 'merged' | 'distinct',
    owner?: string,
  ): PersonMergeSuggestionRecord | null {
    const db = this.db
    if (!db) return null
    const existing = db.prepare(`
      SELECT s.*, a.owner FROM kb_person_merge_suggestions s
      JOIN kb_people_v2 a ON a.person_id=s.person_a
      JOIN kb_people_v2 b ON b.person_id=s.person_b AND b.owner=a.owner
      WHERE s.id=? AND s.status='open'
    `).get(id)
    if (!existing || (owner !== undefined && owner !== existing.owner)) return null
    const [a,b] = [String(existing.person_a),String(existing.person_b)]
    const scope = String(existing.owner)
    const apply = () => {
      if (decision === 'merged' && !this.mergeConfirmed(scope,a,b)) return null
      db.prepare('UPDATE kb_person_merge_suggestions SET status=? WHERE id=?').run(decision,id)
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='learning_proposals'").get()) {
        db.prepare(`
          UPDATE learning_proposals SET status=?, resolved_at=?
          WHERE owner=? AND kind='person_merge' AND scope_key=? AND status='open'
        `).run(decision === 'merged' ? 'accepted' : 'dismissed', this.nowMs(), scope, `person_merge:${a}|${b}`)
      }
      return this.mapMergeSuggestion({...existing,status:decision})
    }
    return db.isTransaction ? apply() : this.store.transaction(apply)
  }

  private mapMergeSuggestion(r: Record<string, unknown>): PersonMergeSuggestionRecord {
    let evidenceDiff: unknown = {}
    try {
      evidenceDiff = JSON.parse(String(r.evidence_diff_json ?? '{}'))
    } catch {
      // keep empty
    }
    return {
      id: String(r.id),
      personA: String(r.person_a),
      personB: String(r.person_b),
      evidenceDiff,
      status: String(r.status) as 'open' | 'merged' | 'distinct',
      createdAt: String(r.created_at),
    }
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

  /**
   * Scans `kb_people_v2` for ambiguous duplicate display names and emits `person_merge` proposals
   * (never auto-merging, and permanently respecting `'distinct'` rejections).
   */
  detectAmbiguousPersonMerges(owner: string, at?: number): PersonMergeSuggestionRecord[] {
    if (!this.db) return []
    const rows = this.db.prepare(`
      SELECT person_id, display_name, role_summary FROM kb_people_v2 WHERE owner = ? ORDER BY person_id ASC
    `).all(owner) as Array<{ person_id: string, display_name: string, role_summary: string | null }>
    const byName = new Map<string, Array<{ person_id: string, display_name: string, role_summary: string | null }>>()
    for (const r of rows) {
      const key = r.display_name.trim().toLowerCase()
      if (!key) continue
      const list = byName.get(key) ?? []
      list.push(r)
      byName.set(key, list)
    }
    const created: PersonMergeSuggestionRecord[] = []
    for (const group of byName.values()) {
      if (group.length < 2) continue
      for (let i = 0; i < group.length; i += 1) {
        for (let j = i + 1; j < group.length; j += 1) {
          const sug = this.proposeMergeSuggestion({
            owner,
            personA: group[i]!.person_id,
            personB: group[j]!.person_id,
            evidenceDiff: {
              reason: 'ambiguous_display_name',
              displayName: group[i]!.display_name,
              roleA: group[i]!.role_summary,
              roleB: group[j]!.role_summary,
            },
            at,
          })
          if (sug) created.push(sug)
        }
      }
    }
    return created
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

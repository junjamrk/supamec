import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Store } from '../storage/store.ts'
import type { KbPersonAliasRecord } from '../storage/super-agent.ts'
import { ensureMemoryV3Schema } from './claims-store.ts'
import type { DualBrainKB, ParsedDualZonePage } from './dual-brain.ts'
import type { TrustTag } from './trust.ts'

const OPEN_ID_PATTERN = /^ou_[a-zA-Z0-9_-]{2,}$/u
export const MAX_OPEN_MERGE_SUGGESTIONS = 5

export function isValidFeishuOpenId(value: string): boolean {
  return OPEN_ID_PATTERN.test(value.trim())
}

export function assertValidFeishuOpenId(openId: string): string {
  const trimmed = openId.trim()
  if (!isValidFeishuOpenId(trimmed)) {
    throw new Error(`Strict open_id indexing requires a Feishu open_id (ou_*), received: '${openId}'`)
  }
  return trimmed
}

export type IdentityVerifiedSource = 'api_exact' | 'owner_confirmed'

export interface PersonV2Record {
  personId: string
  owner: string
  displayName: string
  roleSummary: string | null
  vipWeight: number
  pageSlug: string
  updatedAt: string
}

export interface PersonIdentityRecord {
  network: string
  externalId: string
  personId: string
  verifiedSource: IdentityVerifiedSource
}

export interface PersonMergeSuggestionRecord {
  id: string
  personA: string
  personB: string
  evidenceDiff: unknown
  status: 'open' | 'merged' | 'distinct'
  createdAt: string
}

export interface UpsertPersonInput {
  owner: string
  openId: string
  canonicalName: string
  aliases?: readonly string[]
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

export interface IndexedPersonEntry {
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
  return (store as unknown as { db?: DatabaseSync }).db ?? null
}

export class PeopleIndex {
  private readonly store: Store
  private readonly db: DatabaseSync | null
  private readonly dualBrain: DualBrainKB
  private readonly nowMs: () => number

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
    }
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

  linkIdentity(input: {
    network: string
    externalId: string
    personId: string
    verifiedSource: IdentityVerifiedSource
  }): PersonIdentityRecord {
    if (!this.db) {
      throw new Error('Database handle is required for kb_person_identities')
    }
    if (input.verifiedSource !== 'api_exact' && input.verifiedSource !== 'owner_confirmed') {
      throw new Error(`Strict identity resolution allows only api_exact or owner_confirmed, got: ${String(input.verifiedSource)}`)
    }
    ensureMemoryV3Schema(this.db)
    const network = input.network.trim()
    const externalId = input.externalId.trim()
    if (!network || !externalId) {
      throw new Error('network and externalId must be non-empty')
    }
    this.db.prepare(`
      INSERT INTO kb_person_identities(network, external_id, person_id, verified_source)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(network, external_id) DO UPDATE SET
        person_id = excluded.person_id,
        verified_source = excluded.verified_source
    `).run(network, externalId, input.personId, input.verifiedSource)
    return {
      network,
      externalId,
      personId: input.personId,
      verifiedSource: input.verifiedSource,
    }
  }

  listIdentitiesForPerson(personId: string): PersonIdentityRecord[] {
    if (!this.db) return []
    const rows = this.db.prepare('SELECT * FROM kb_person_identities WHERE person_id = ? ORDER BY network, external_id').all(personId)
    return rows.map(r => ({
      network: String(r.network),
      externalId: String(r.external_id),
      personId: String(r.person_id),
      verifiedSource: String(r.verified_source) as IdentityVerifiedSource,
    }))
  }

  resolveByIdentity(owner: string, network: string, externalId: string): PersonV2Record | null {
    if (!this.db) return null
    const row = this.db.prepare(`
      SELECT p.* FROM kb_person_identities i
      JOIN kb_people_v2 p ON p.person_id = i.person_id
      WHERE p.owner = ? AND i.network = ? AND i.external_id = ?
    `).get(owner, network.trim(), externalId.trim())
    return row ? this.mapPersonV2(row) : null
  }

  getPersonV2(owner: string, personId: string): PersonV2Record | null {
    if (!this.db) return null
    const row = this.db.prepare('SELECT * FROM kb_people_v2 WHERE owner = ? AND person_id = ?').get(owner, personId)
    return row ? this.mapPersonV2(row) : null
  }

  getVipWeight(owner: string, personIdOrOpenId: string): number {
    if (!this.db) return 1.0
    const trimmed = personIdOrOpenId.trim()
    const direct = this.getPersonV2(owner, trimmed)
    if (direct) return direct.vipWeight
    const viaOpenId = this.getPersonV2(owner, this.personIdForOpenId(owner, trimmed))
    return viaOpenId?.vipWeight ?? 1.0
  }

  setVipWeight(owner: string, personIdOrOpenId: string, vipWeight: number, at?: number): PersonV2Record | null {
    if (!this.db) return null
    if (!Number.isFinite(vipWeight) || vipWeight <= 0) {
      throw new Error(`Invalid vip_weight: ${String(vipWeight)}`)
    }
    const trimmed = personIdOrOpenId.trim()
    const targetId = this.getPersonV2(owner, trimmed)
      ? trimmed
      : this.personIdForOpenId(owner, trimmed)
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
    personA: string
    personB: string
    evidenceDiff: Record<string, unknown>
    at?: number
  }): PersonMergeSuggestionRecord | null {
    if (!this.db) return null
    ensureMemoryV3Schema(this.db)
    const [a, b] = [input.personA.trim(), input.personB.trim()].sort()
    if (!a || !b || a === b) return null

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
    const createdAt = new Date(input.at ?? this.nowMs()).toISOString()
    this.db.prepare(`
      INSERT INTO kb_person_merge_suggestions(id, person_a, person_b, evidence_diff_json, status, created_at)
      VALUES (?, ?, ?, ?, 'open', ?)
      ON CONFLICT(id) DO UPDATE SET
        evidence_diff_json = excluded.evidence_diff_json,
        status = 'open',
        created_at = excluded.created_at
    `).run(id, a, b, JSON.stringify(input.evidenceDiff), createdAt)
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

  resolveMergeSuggestion(
    id: string,
    decision: 'merged' | 'distinct',
  ): PersonMergeSuggestionRecord | null {
    if (!this.db) return null
    const existing = this.db.prepare('SELECT * FROM kb_person_merge_suggestions WHERE id = ?').get(id)
    if (!existing) return null
    this.db.prepare('UPDATE kb_person_merge_suggestions SET status = ? WHERE id = ?').run(decision, id)
    if (decision === 'merged') {
      // Only on explicit owner confirmation: repoint identities from person_b -> person_a with verified_source='owner_confirmed'
      const personA = String(existing.person_a)
      const personB = String(existing.person_b)
      this.db.prepare("UPDATE kb_person_identities SET person_id = ?, verified_source = 'owner_confirmed' WHERE person_id = ?")
        .run(personA, personB)
    }
    const updated = this.db.prepare('SELECT * FROM kb_person_merge_suggestions WHERE id = ?').get(id)!
    return this.mapMergeSuggestion(updated)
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

  /**
   * Indexes a person strictly by Feishu `open_id` (`ou_*`) into `kb_people_v2` & `kb_person_identities`.
   * Fuzzy name auto-merging is strictly forbidden: distinct `open_id`s with identical display names
   * always remain separate records and separate `work-brain/people/<open_id>.md` pages.
   */
  async upsertPerson(input: UpsertPersonInput): Promise<IndexedPersonEntry> {
    const openId = assertValidFeishuOpenId(input.openId)
    const canonicalName = input.canonicalName.trim()
    if (!canonicalName) {
      throw new Error('canonicalName must be non-empty')
    }
    const at = input.at ?? this.nowMs()
    const atIso = new Date(at).toISOString()
    const confidence = input.confidence ?? 1.0
    const allAliases = [...new Set([canonicalName, ...(input.aliases ?? []).map(a => a.trim()).filter(Boolean)])]

    for (const alias of allAliases) {
      this.store.superAgent.upsertPersonAlias({
        owner: input.owner,
        openId,
        canonicalName,
        alias,
        sourceRef: input.sourceRef,
        confidence,
        updatedAt: at,
      })
    }

    const records = this.store.superAgent.listPeopleByOpenId(input.owner, openId)
    const mergedAliases = [...new Set(records.map(r => r.alias))]
    const pageSlug = `people/${openId}`
    const personId = this.personIdForOpenId(input.owner, openId)
    const roleSummary = [input.role?.trim(), input.team?.trim()].filter(Boolean).join(' · ') || null

    if (this.db) {
      this.upsertPersonV2({
        personId,
        owner: input.owner,
        displayName: canonicalName,
        roleSummary,
        vipWeight: input.vipWeight,
        pageSlug,
        updatedAtIso: atIso,
      })
      this.linkIdentity({
        network: 'feishu',
        externalId: openId,
        personId,
        verifiedSource: input.verifiedSource ?? 'api_exact',
      })
    }

    const truthLines = [
      `- open_id: \`${openId}\``,
      `- canonical_name: ${canonicalName}`,
      `- aliases: ${mergedAliases.join(', ')}`,
      ...(input.role ? [`- role: ${input.role.trim()}`] : []),
      ...(input.team ? [`- team: ${input.team.trim()}`] : []),
      `- strict_identity: open_id_only (fuzzy_merge=forbidden)`,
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
        open_id: openId,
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
    const openId = assertValidFeishuOpenId(rawOpenId)
    const records = this.store.superAgent.listPeopleByOpenId(owner, openId)
    const pageSlug = `people/${openId}`
    const page = this.dualBrain.readPage('work', pageSlug, 'owner')
    const personId = this.personIdForOpenId(owner, openId)
    const v2 = this.getPersonV2(owner, personId)
    if (records.length === 0 && !page && !v2) return null
    const canonicalName = v2?.displayName ?? records[0]?.canonicalName ?? page?.frontmatter.canonical_name ?? openId
    const aliases = [...new Set(records.map(r => r.alias))]
    return {
      openId,
      personId,
      canonicalName,
      aliases,
      vipWeight: v2?.vipWeight ?? 1.0,
      identities: this.listIdentitiesForPerson(personId),
      records,
      pageSlug,
      page,
    }
  }

  /**
   * Returns all distinct `open_id` entries matching a name or alias WITHOUT merging them.
   * Callers receive an array so ambiguous display names remain explicitly disambiguated.
   */
  findByNameOrAlias(owner: string, query: string): IndexedPersonEntry[] {
    const matches = this.store.superAgent.findPeopleByAlias(owner, query)
    const distinctOpenIds = new Set(matches.map(m => m.openId))
    if (this.db) {
      const q = query.trim()
      if (q) {
        const v2Matches = this.db.prepare(`
          SELECT person_id, page_slug FROM kb_people_v2
          WHERE owner = ? AND lower(display_name) = lower(?)
        `).all(owner, q) as Array<{ person_id: string, page_slug: string }>
        for (const m of v2Matches) {
          const slugId = m.page_slug.replace(/^people\//u, '')
          if (isValidFeishuOpenId(slugId)) distinctOpenIds.add(slugId)
        }
      }
    }
    const entries: IndexedPersonEntry[] = []
    for (const openId of distinctOpenIds) {
      const resolved = this.resolveByOpenId(owner, openId)
      if (resolved) entries.push(resolved)
    }
    return entries
  }
}

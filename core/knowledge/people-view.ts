import type { DatabaseSync } from 'node:sqlite'
import { KnowledgeJournal } from '../storage/knowledge-journal.ts'

/**
 * The one people view. Connectors' raw `participants` stay the source archive; kb_people_v2 with its
 * identities and aliases is what memory, attention and perception all resolve people against.
 *
 * Merges are automatic and happen only on an exact shared key (email, phone, directory id, Lark
 * union_id). The absorbed record keeps its row with `merged_into` and its identities keep their
 * `origin_person_id`, so every merge carries its reason and can be split again. Anything fuzzier, such
 * as the same display name, stays two people: a missed merge is cheap, a wrong one attributes drafts
 * and loops to the wrong person. Clues still link the two through shared anchors.
 */

export const EXACT_KEY_KINDS = ['email', 'phone', 'directory', 'union_id'] as const
export type ExactKeyKind = typeof EXACT_KEY_KINDS[number]
export type ExactKeys = Partial<Record<ExactKeyKind, string>>

export interface PersonRow {
  personId: string
  displayName: string
  aliases: string[]
  email?: string
  pinyin?: string
  surname?: string
  team?: string
  vipWeight: number
  isOwner: boolean
}

export interface PersonWrite {
  personId: string
  owner: string
  displayName: string
  pageSlug: string
  updatedAtIso: string
  roleSummary?: string | null
  vipWeight?: number
  team?: string | null
  pinyin?: string | null
  surname?: string | null
  isOwner?: boolean
}

const MAX_MERGE_HOPS = 8

export function normalizeExactKey(kind: ExactKeyKind, raw: string): string | null {
  const value = raw.trim()
  if (!value) return null
  if (kind === 'email') {
    const email = value.toLowerCase()
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) ? email : null
  }
  if (kind === 'phone') {
    const digits = value.replace(/\D/gu, '')
    return digits.length >= 7 ? (value.startsWith('+') ? '+' : '') + digits : null
  }
  return value
}

/** Runs `body` atomically, nesting inside a caller's transaction when there is one. */
export function inPeopleTransaction<T>(db: DatabaseSync, body: () => T): T {
  db.exec('SAVEPOINT people_view')
  try {
    const value = body()
    db.exec('RELEASE people_view')
    return value
  } catch (error) {
    db.exec('ROLLBACK TO people_view')
    db.exec('RELEASE people_view')
    throw error
  }
}

/** Upserts a person. Returns false when the id belongs to another owner (nothing is written). */
export function writePerson(db: DatabaseSync, w: PersonWrite): boolean {
  const result = db.prepare(`
    INSERT INTO kb_people_v2(person_id, owner, display_name, role_summary, vip_weight, page_slug, updated_at,
      team, pinyin, surname, is_owner)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(person_id) DO UPDATE SET
      display_name = excluded.display_name,
      role_summary = COALESCE(excluded.role_summary, kb_people_v2.role_summary),
      vip_weight = CASE WHEN ? IS NOT NULL THEN excluded.vip_weight ELSE kb_people_v2.vip_weight END,
      updated_at = excluded.updated_at,
      team = COALESCE(excluded.team, kb_people_v2.team),
      pinyin = COALESCE(excluded.pinyin, kb_people_v2.pinyin),
      surname = COALESCE(excluded.surname, kb_people_v2.surname),
      is_owner = CASE WHEN ? IS NOT NULL THEN excluded.is_owner ELSE kb_people_v2.is_owner END
    WHERE kb_people_v2.owner = excluded.owner
  `).run(
    w.personId, w.owner, w.displayName, w.roleSummary ?? null, w.vipWeight ?? 1.0, w.pageSlug, w.updatedAtIso,
    w.team ?? null, w.pinyin ?? null, w.surname ?? null, w.isOwner ? 1 : 0,
    w.vipWeight ?? null, w.isOwner === undefined ? null : 1,
  )
  return Number(result.changes) > 0
}

/** Replaces the aliases one source contributed to a person, leaving other sources' aliases alone. */
export function replaceAliases(
  db: DatabaseSync, owner: string, personId: string, aliases: readonly string[], sourceRef: string, atMs: number,
): void {
  const person = db.prepare('SELECT page_slug, display_name FROM kb_people_v2 WHERE owner=? AND person_id=?').get(owner, personId)
  if (!person) return
  const openId = String(person.page_slug).slice('people/'.length)
  const journal = new KnowledgeJournal(db)
  journal.removePersonAliasesFromSource(owner, openId, sourceRef)
  for (const alias of new Set(aliases.map(a => a.trim()).filter(Boolean))) {
    journal.upsertPersonAlias({ owner, openId, canonicalName: String(person.display_name), alias, sourceRef, updatedAt: atMs })
  }
}

/** Follows `merged_into` to the person a record now belongs to. */
export function canonicalPersonId(db: DatabaseSync, owner: string, personId: string): string {
  let current = personId
  for (let hop = 0; hop < MAX_MERGE_HOPS; hop += 1) {
    const row = db.prepare('SELECT merged_into FROM kb_people_v2 WHERE owner=? AND person_id=?').get(owner, current)
    if (!row?.merged_into) return current
    current = String(row.merged_into)
  }
  return current
}

function mergePeople(db: DatabaseSync, owner: string, from: string, into: string): void {
  db.prepare(`
    UPDATE kb_person_identities SET person_id = ?,
      verified_source = CASE WHEN verified_source = 'owner_confirmed' THEN verified_source ELSE 'exact_key' END
    WHERE owner = ? AND person_id = ? AND revoked_at IS NULL
  `).run(into, owner, from)
  db.prepare(`
    UPDATE kb_people_v2 SET
      vip_weight = max(vip_weight, (SELECT vip_weight FROM kb_people_v2 WHERE owner = ? AND person_id = ?)),
      is_owner = max(is_owner, (SELECT is_owner FROM kb_people_v2 WHERE owner = ? AND person_id = ?))
    WHERE owner = ? AND person_id = ?
  `).run(owner, from, owner, from, owner, into)
  db.prepare('UPDATE kb_people_v2 SET merged_into = ? WHERE owner = ? AND (person_id = ? OR merged_into = ?)').run(into, owner, from, from)
}

/**
 * Records a person's exact keys. A key another person already holds merges this person into that one
 * (the earlier holder stays canonical). A key the owner revoked never merges again. Returns the
 * canonical person id.
 */
export function recordExactKeys(db: DatabaseSync, owner: string, personId: string, keys: ExactKeys): string {
  let canonical = canonicalPersonId(db, owner, personId)
  for (const kind of EXACT_KEY_KINDS) {
    const raw = keys[kind]
    const value = raw ? normalizeExactKey(kind, raw) : null
    if (!value) continue
    const network = `key:${kind}`
    const holder = db.prepare(`
      SELECT person_id, revoked_at FROM kb_person_identities
      WHERE owner = ? AND account_id = '' AND network = ? AND external_id = ?
    `).get(owner, network, value)
    if (!holder) {
      db.prepare(`
        INSERT INTO kb_person_identities(owner, account_id, network, external_id, person_id, origin_person_id, verified_source)
        VALUES (?, '', ?, ?, ?, ?, 'api_exact')
      `).run(owner, network, value, canonical, canonical)
      continue
    }
    if (holder.revoked_at !== null) continue
    const target = canonicalPersonId(db, owner, String(holder.person_id))
    if (target === canonical) continue
    mergePeople(db, owner, canonical, target)
    canonical = target
  }
  return canonical
}

export function ownerPersonIds(db: DatabaseSync, owner: string): string[] {
  return (db.prepare('SELECT person_id FROM kb_people_v2 WHERE owner = ? AND is_owner = 1').all(owner))
    .map(r => String(r.person_id))
}

/** Changes whenever a person, identity, merge or alias changes for this owner. */
export function peopleStamp(db: DatabaseSync, owner: string): string {
  const row = db.prepare(`
    SELECT
      (SELECT count(*) || ':' || coalesce(max(updated_at), '') || ':' || coalesce(sum(merged_into IS NOT NULL), 0)
        FROM kb_people_v2 WHERE owner = ?) AS people,
      (SELECT count(*) || ':' || coalesce(sum(revoked_at IS NULL), 0) || ':' || coalesce(sum(person_id <> origin_person_id), 0)
        FROM kb_person_identities WHERE owner = ?) AS identities,
      (SELECT count(*) || ':' || coalesce(max(updated_at), 0) FROM kb_people_aliases WHERE owner = ?) AS aliases
  `).get(owner, owner, owner)
  return `${row?.people}|${row?.identities}|${row?.aliases}`
}

/**
 * Every live person of an owner. A merged record folds its name and aliases into the person it now
 * belongs to; a record whose identities were all revoked is left out.
 */
export function listPeopleRows(db: DatabaseSync, owner: string): PersonRow[] {
  const people = db.prepare(`
    SELECT person_id, display_name, page_slug, vip_weight, team, pinyin, surname, is_owner, merged_into
    FROM kb_people_v2 WHERE owner = ? ORDER BY person_id
  `).all(owner)
  const identities = db.prepare(`
    SELECT network, external_id, person_id, origin_person_id, revoked_at FROM kb_person_identities WHERE owner = ?
  `).all(owner)
  const aliasesByKey = new Map<string, string[]>()
  for (const row of db.prepare('SELECT open_id, alias FROM kb_people_aliases WHERE owner = ?').all(owner)) {
    const list = aliasesByKey.get(String(row.open_id)) ?? []
    list.push(String(row.alias))
    aliasesByKey.set(String(row.open_id), list)
  }
  const live = new Set<string>()
  const withOrigin = new Set<string>()
  const emails = new Map<string, string>()
  for (const i of identities) {
    withOrigin.add(String(i.origin_person_id))
    if (i.revoked_at !== null) continue
    live.add(String(i.person_id))
    if (i.network === 'key:email') emails.set(String(i.person_id), String(i.external_id))
  }
  const rows = new Map<string, PersonRow>()
  const absorbed: Array<{ into: string, names: string[] }> = []
  for (const p of people) {
    const personId = String(p.person_id)
    const names = [String(p.display_name), ...(aliasesByKey.get(String(p.page_slug).slice('people/'.length)) ?? [])]
    if (p.merged_into) {
      absorbed.push({ into: canonicalPersonId(db, owner, personId), names })
      continue
    }
    if (withOrigin.has(personId) && !live.has(personId)) continue
    rows.set(personId, {
      personId,
      displayName: names[0]!,
      aliases: names.slice(1),
      ...(emails.has(personId) ? { email: emails.get(personId)! } : {}),
      ...(p.pinyin ? { pinyin: String(p.pinyin) } : {}),
      ...(p.surname ? { surname: String(p.surname) } : {}),
      ...(p.team ? { team: String(p.team) } : {}),
      vipWeight: Number(p.vip_weight ?? 1),
      isOwner: Number(p.is_owner ?? 0) === 1,
    })
  }
  for (const { into, names } of absorbed) {
    const target = rows.get(into)
    if (target) target.aliases = [...new Set([...target.aliases, ...names])].filter(n => n !== target.displayName)
  }
  return [...rows.values()]
}

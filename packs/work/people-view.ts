import { createHash } from 'node:crypto'
import type { PeopleStorage } from '../../core/sdk/pack.ts'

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

export function inPeopleTransaction<T>(db: PeopleStorage, body: () => T): T {
  db.prepare('SAVEPOINT people_view').run()
  try {
    const value = body()
    db.prepare('RELEASE people_view').run()
    return value
  } catch (error) {
    db.prepare('ROLLBACK TO people_view').run()
    db.prepare('RELEASE people_view').run()
    throw error
  }
}

/** Upserts a person. Returns false when the id belongs to another owner (nothing is written). */
export function writePerson(db: PeopleStorage, w: PersonWrite): boolean {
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

export function ownerPersonIds(db: PeopleStorage, owner: string): string[] {
  return (db.prepare('SELECT person_id FROM kb_people_v2 WHERE owner = ? AND is_owner = 1').all(owner))
    .map(r => String(r.person_id))
}

export function peopleStamp(db: PeopleStorage, owner: string): string {
  return String(db.prepare('SELECT revision FROM work_people_revisions WHERE owner=?').get(owner)?.revision ?? 0)
}

export function addAliases(db: PeopleStorage, owner: string, openId: string, name: string,
  aliases: readonly string[], source: string, at: number): void {
  const insert = db.prepare(`
    INSERT INTO kb_people_aliases(alias_id, owner, open_id, canonical_name, alias, source_ref, confidence, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?) ON CONFLICT(owner, open_id, alias) DO NOTHING`)
  for (const alias of new Set(aliases.map(a => a.trim()).filter(Boolean))) {
    const id = createHash('sha256').update(JSON.stringify([owner, openId, alias])).digest('hex').slice(0, 24)
    insert.run('pal_' + id, owner, openId, name, alias, source, at)
  }
}

export function replaceAliases(db: PeopleStorage, owner: string, personId: string, aliases: readonly string[],
  source: string, at: number): void {
  const row = db.prepare('SELECT page_slug, display_name FROM kb_people_v2 WHERE owner=? AND person_id=?').get(owner, personId)
  if (!row) return
  const key = String(row.page_slug).slice('people/'.length)
  db.prepare('DELETE FROM kb_people_aliases WHERE owner=? AND open_id=? AND source_ref=?').run(owner, key, source)
  addAliases(db, owner, key, String(row.display_name), aliases, source, at)
}

export function aliasesFor(db: PeopleStorage, owner: string, openId: string): string[] {
  return db.prepare('SELECT alias FROM kb_people_aliases WHERE owner=? AND open_id=? ORDER BY alias')
    .all(owner, openId).map(row => String(row.alias))
}

export function listPeopleRows(db: PeopleStorage, owner: string, accountId?: string): PersonRow[] {
  const people = db.prepare(`
    SELECT p.person_id, p.display_name, p.page_slug, p.vip_weight, p.team, p.pinyin, p.surname, p.is_owner,
      i.network, i.external_id
    FROM kb_people_v2 p
    LEFT JOIN kb_person_identities i ON i.owner=p.owner AND i.origin_person_id=p.person_id
    WHERE p.owner=? AND i.revoked_at IS NULL AND (? IS NULL OR i.account_id=?)
    ORDER BY p.person_id`).all(owner, accountId ?? null, accountId ?? null)
  const aliasesByKey = new Map<string, string[]>()
  for (const row of db.prepare('SELECT open_id, alias FROM kb_people_aliases WHERE owner=?').all(owner)) {
    const key = String(row.open_id)
    const list = aliasesByKey.get(key) ?? []
    list.push(String(row.alias))
    aliasesByKey.set(key, list)
  }
  const rows = new Map<string, PersonRow>()
  for (const p of people) {
    const personId = String(p.person_id)
    const key = String(p.page_slug).slice('people/'.length)
    const person: PersonRow = rows.get(personId) ?? {
      personId, displayName: String(p.display_name), aliases: aliasesByKey.get(key) ?? [],
      ...(p.pinyin ? { pinyin: String(p.pinyin) } : {}),
      ...(p.surname ? { surname: String(p.surname) } : {}),
      ...(p.team ? { team: String(p.team) } : {}),
      vipWeight: Number(p.vip_weight ?? 1), isOwner: p.is_owner === 1,
    }
    if (p.network === 'key:email') person.email = String(p.external_id)
    rows.set(personId, person)
  }
  return [...rows.values()]
}

import type { DatabaseSync } from 'node:sqlite'
import type { Ref } from '../domain.ts'
import type { PeopleIndex } from './people-index.ts'
import { EXACT_KEY_KINDS, type ExactKeys } from './people-view.ts'

/**
 * Projects connector-reported participants into the people view. Humans only, exact identity only;
 * an exact key the connector reports (email, phone, directory id, union id) merges people that share
 * it. Rebuildable from the participants archive, so a missed run just catches up on the next one.
 */
export function projectPeople(db: DatabaseSync, people: Pick<PeopleIndex, 'observeParticipant'>, owner: string, sinceIso: string): { projected: number, watermark: string } {
  const rows = db.prepare(`SELECT ref, data, recorded_at FROM participants WHERE recorded_at > ? ORDER BY recorded_at LIMIT 2000`)
    .all(sinceIso) as Array<{ ref: string, data: string, recorded_at: string }>
  let projected = 0
  let watermark = sinceIso
  for (const row of rows) {
    watermark = row.recorded_at
    let person: { displayName?: unknown, kind?: unknown, keys?: unknown }
    try { person = JSON.parse(row.data) as typeof person } catch { continue }
    if (person.kind !== 'human' || row.ref === owner) continue
    try {
      const keys = exactKeys(person.keys)
      if (people.observeParticipant({ owner, participantRef: row.ref as Ref, displayName: String(person.displayName ?? ''),
        ...(keys ? { keys } : {}) })) projected++
    } catch { /* malformed ref: skip */ }
  }
  return { projected, watermark }
}

function exactKeys(raw: unknown): ExactKeys | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const keys: ExactKeys = {}
  for (const kind of EXACT_KEY_KINDS) {
    const value = (raw as Record<string, unknown>)[kind]
    if (typeof value === 'string' && value.trim()) keys[kind] = value
  }
  return Object.keys(keys).length ? keys : undefined
}

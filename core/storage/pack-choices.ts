import { statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

/** Read before building connectors. A missing database/table is a fresh or pre-migration
 * install. Any other error must surface before a disabled source can be contacted. */
export function readPackChoices(dbPath: string, owner: string): ReadonlyMap<string, boolean> {
  const choices = new Map<string, boolean>()
  if (dbPath === ':memory:' || !statSync(dbPath, { throwIfNoEntry: false })) return choices
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='scenario_pack_choices'").get()) return choices
    for (const row of db.prepare('SELECT pack,enabled FROM scenario_pack_choices WHERE owner=? ORDER BY pack').all(owner)) {
      if (row.enabled !== 0 && row.enabled !== 1) throw new Error('Invalid stored scenario pack choice')
      choices.set(String(row.pack), row.enabled === 1)
    }
    return choices
  } finally {
    db.close()
  }
}

import { constants, type DatabaseSync } from 'node:sqlite'
import type { PeopleStorage } from '../people-ports.ts'

export function peopleStorage(db: DatabaseSync): PeopleStorage {
  const statements = new Map<string, ReturnType<PeopleStorage['prepare']>>()
  const tables = new Set(['kb_people_v2', 'kb_person_identities', 'kb_people_aliases', 'stream_rosters'])
  const loopFields = new Set(['owner', 'state', 'unified_state', 'counterparty', 'metadata_json', 'superseded_by_id'])
  const functions = new Set(['count', 'coalesce', 'sum', 'max', 'json_extract', 'json_array_length'])
  const authorize: NonNullable<Parameters<DatabaseSync['setAuthorizer']>[0]> = (action, table, column, _database, trigger) => {
    if (table === 'work_people_revisions' && trigger?.startsWith('people_revision_')) return constants.SQLITE_OK
    switch (action) {
      case constants.SQLITE_SELECT: return constants.SQLITE_OK
      case constants.SQLITE_SAVEPOINT: return column === 'people_view' ? constants.SQLITE_OK : constants.SQLITE_DENY
      case constants.SQLITE_FUNCTION: return functions.has(column ?? '') ? constants.SQLITE_OK : constants.SQLITE_DENY
      case constants.SQLITE_READ:
        if (table === 'open_loops' && loopFields.has(column ?? '')) return constants.SQLITE_OK
        if (table === 'work_people_revisions') return constants.SQLITE_OK
        break
      case constants.SQLITE_INSERT: break
      case constants.SQLITE_UPDATE: case constants.SQLITE_DELETE:
        return tables.has(table ?? '') ? constants.SQLITE_OK : constants.SQLITE_DENY
      default: return constants.SQLITE_DENY
    }
    return tables.has(table ?? '') || table === 'work_person_evidence' ? constants.SQLITE_OK : constants.SQLITE_DENY
  }
  return {
    prepare(sql) {
      const cached = statements.get(sql)
      if (cached) return cached
      db.setAuthorizer(authorize)
      try {
        const stmt = db.prepare(sql)
        const query: ReturnType<PeopleStorage['prepare']> = {
          get: (...args) => stmt.get(...args), all: (...args) => stmt.all(...args), run: (...args) => stmt.run(...args),
        }
        statements.set(sql, query)
        return query
      } finally {
        db.setAuthorizer(null)
      }
    },
  }
}

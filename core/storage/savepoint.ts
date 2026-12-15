import type { DatabaseSync } from 'node:sqlite'

export function withStoreSavepoint<T>(db: DatabaseSync, work: () => T): T {
  db.exec('SAVEPOINT super_agent_store')
  try {
    const value = work()
    db.exec('RELEASE super_agent_store')
    return value
  } catch (error) {
    db.exec('ROLLBACK TO super_agent_store; RELEASE super_agent_store')
    throw error
  }
}

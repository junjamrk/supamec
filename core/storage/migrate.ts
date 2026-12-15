import type { DatabaseSync } from 'node:sqlite'

import { runMigrations } from './migrations/runner.ts'
import type { Migration } from './migrations/runner.ts'

import { baseSql } from './migrations/001-core.ts'

export function migrate(db: DatabaseSync, additions: readonly Migration[] = []): void {
  runMigrations(db, baseSql, additions)
}

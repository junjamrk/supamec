import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'
import { ensureV6SingleSourceConvergence } from './045-v6-single-source-convergence.ts'
import { migrateAttentionState } from './050-attention.ts'
import { migrateJudgeReceipts } from './050-judge.ts'
import { migrateProjectClaims } from './050-project-claims.ts'

export function convergePerception(db: DatabaseSync): void {
  ensureV6SingleSourceConvergence(db)
  migrateAttentionState(db)
  migrateProjectClaims(db)
  migrateJudgeReceipts(db)
}

export const perceptionConvergenceMigration: Migration = {
  id: '050-perception-convergence',
  dependsOn: ['049-delegation-lifecycle'],
  sql: '',
  run: convergePerception,
}

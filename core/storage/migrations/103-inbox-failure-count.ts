import { ensureUnifiedInboxTimersSourcesSchema } from './098-unified-inbox-timers-sources.ts'
import type { Migration } from './runner.ts'

/** Entries that waited for something and entries whose handling failed used to share one count. Every entry starts with no failures. */
export const inboxFailureCountMigration: Migration = {
  id: '103-inbox-failure-count',
  dependsOn: ['102-session-listed'],
  sql: '',
  run: ensureUnifiedInboxTimersSourcesSchema,
}

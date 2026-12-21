import type { Migration } from './runner.ts'

export function ensureChiefConversation(db: { exec(sql: string): unknown }): void {
  try {
    db.exec('ALTER TABLE durable_requests ADD COLUMN main_question TEXT')
  } catch (error) {
    if (!(error instanceof Error) || !/duplicate column name: main_question/iu.test(error.message)) throw error
  }
  db.exec(`CREATE INDEX IF NOT EXISTS durable_main_conversation ON durable_requests(owner)
    WHERE scope='chief_ask' AND main_question IS NOT NULL`)
}

export const chiefConversationMigration: Migration = {
  id: '076-chief-conversation',
  dependsOn: ['032-durable-request-boot-epoch'],
  sql: '',
  run: ensureChiefConversation,
}

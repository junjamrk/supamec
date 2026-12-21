import type { Migration } from './runner.ts'

export const replyReceiptsMigration: Migration = {
  id: '077-reply-receipts',
  dependsOn: ['048-outbound-proof'],
  sql: `
    CREATE INDEX IF NOT EXISTS personal_outbound_intents_obligations ON personal_outbound_intents(owner, state)
      WHERE state IN ('submitted', 'unknown', 'confirmed')
        AND CASE WHEN json_valid(data) THEN json_type(data, '$.sourceReply.obligations') END = 'array';
  `,
}

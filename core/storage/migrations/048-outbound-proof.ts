import type { Migration } from './runner.ts'

export const legacyOutboundProofMigration: Migration = {
  id: '048-outbound-proof',
  dependsOn: ['047-inbound-projections'],
  // Preserve the old reference for audit. Unknown rows are never automatically submitted again.
  sql: `
    UPDATE personal_outbound_intents
    SET state='unknown', resolved_at=NULL,
        data=json_set(json_remove(data, '$.receipt'), '$.state', 'unknown', '$.resolvedAt', NULL,
          '$.historicalReceipt', json_extract(data,'$.receipt'), '$.evidence.kind', 'historical_unverified')
    WHERE state='confirmed' AND json_extract(data,'$.evidence') IS NULL
      AND (
        NULLIF(trim(json_extract(data,'$.receipt')), '') IS NULL
        OR json_extract(data,'$.receipt') GLOB 'ref:research/digest/entity/*'
        OR json_extract(data,'$.receipt') GLOB 'ref:mail/personal/message/*'
        OR json_extract(data,'$.receipt') GLOB 'ref:calendar/personal/entity/*'
      )
  `,
}

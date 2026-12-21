import type { ObligationReply } from './model.ts'
import type { SourceReply } from '../outbound/intent-types.ts'
import type { Store } from '../storage/store.ts'
import type { Conversation } from './delivery.ts'

type References = NonNullable<SourceReply['obligations']>
type Reference = References[number]

const key = (item: Reference) => JSON.stringify([item.id, item.actionVersion])

// A submitted or uncertain write also reserves the version until reconciliation.
// Use the outbound ledger as the only source of truth, including across restarts.
export function submittedObligations(store: Store, owner: string) {
  const submitted = new Map<string, ObligationReply['status']>()
  const rows = store.rawDb.prepare(`
    SELECT item.value ->> 'id' AS id, item.value ->> 'actionVersion' AS version, intent.state,
      json_extract(intent.data, '$.evidence.kind') AS proof, json_extract(intent.data, '$.receipt') AS receipt
    FROM personal_outbound_intents AS intent, json_each(intent.data, '$.sourceReply.obligations') AS item
    WHERE intent.owner = ? AND intent.state IN ('submitted', 'unknown', 'confirmed')
      AND CASE WHEN json_valid(intent.data) THEN json_type(intent.data, '$.sourceReply.obligations') END = 'array'
  `).iterate(owner)
  for (const row of rows) {
    const id = key({ id: String(row.id), actionVersion: String(row.version) })
    const verified = row.state === 'confirmed' && row.proof === 'read_back'
      && typeof row.receipt === 'string' && row.receipt.trim()
    submitted.set(id, verified ? 'confirmed' : row.state === 'submitted' ? 'submitted' : 'unknown')
  }
  return (item: Reference) => submitted.get(key(item))
}

export function pendingReply(store: Store, { record, seed }: Conversation, items: References) {
  if (!items.length || new Set(items.map(item => item.id)).size !== items.length) return false
  const pending = new Set(seed.pendingObligations?.map(key))
  const submitted = submittedObligations(store, record.owner)
  return items.every(item => pending.has(key(item)) && !submitted(item))
}

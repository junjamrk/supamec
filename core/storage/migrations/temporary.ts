import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export function createVectorCache(index: DatabaseSync) {
  index.exec('CREATE TABLE vectors(doc_id TEXT PRIMARY KEY, content_hash TEXT NOT NULL, embedding BLOB)')
}

export function watchArchiveChanges(db: DatabaseSync) {
  const table = 'session_dirty_' + randomBytes(8).toString('hex')
  const watches = [
    ['events', 'stream'], ['message_withdrawals', 'stream'],
    ['message_receipts', 'event'], ['event_mailbox', 'stream_ref'],
  ] as const
  const triggers: { name: string; sql: string }[] = []
  for (const [source, column] of watches) {
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
      const name = table + '_' + source + '_' + op
      const rows = op === 'UPDATE' ? ['OLD', 'NEW'] : [op === 'DELETE' ? 'OLD' : 'NEW']
      const write = rows.map(row => {
        const ref = row + '.' + column
        const stream = column === 'event' ? '(SELECT stream FROM events WHERE id=' + ref + ')' : ref
        return `INSERT INTO ${table} VALUES (${stream}) ON CONFLICT DO NOTHING;`
      }).join('\n')
      const action = source === 'event_mailbox' && op === 'UPDATE'
        ? 'UPDATE OF owner, source_id, account_id, logical_event_key, stream_ref' : op
      triggers.push({ name, sql: `CREATE TEMP TRIGGER ${name} AFTER ${action} ON main.${source} BEGIN ${write} END;` })
    }
  }
  db.exec(`CREATE TEMP TABLE ${table}(stream TEXT PRIMARY KEY); ${triggers.map(t => t.sql).join('\n')}`)
  return {
    table,
    close() {
      db.exec(triggers.map(t => 'DROP TRIGGER temp.' + t.name + ';').join('\n') + 'DROP TABLE temp.' + table)
    },
  }
}

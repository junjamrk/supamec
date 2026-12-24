import { sessionId } from '../../sessions/model.ts'
import type { Migration } from './runner.ts'

/**
 * Whether an assistant stands on the left. Unset follows the default: the assistants the product supplies wait
 * behind "+", the owner's own are shown. Supplied ones the owner already worked with keep their place.
 */
export const sessionListedMigration: Migration = {
  id: '102-session-listed',
  dependsOn: ['101-app-host-storage'],
  sql: '',
  run(db) {
    if (db.prepare("SELECT 1 FROM pragma_table_info('session_state') WHERE name='listed'").get()) return
    db.exec('ALTER TABLE session_state ADD COLUMN listed INTEGER CHECK(listed IN (0,1))')
    // Very old databases reach this point before the preset table exists, and have no supplied assistants to keep.
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='pack_preset_owners'").get()) return
    const used = db.prepare(`
      SELECT DISTINCT r.owner AS owner, s.agent_spec_id AS spec FROM sessions s JOIN runs r ON s.run_id = r.run_id
      WHERE s.agent_spec_id IN (SELECT id FROM pack_preset_owners UNION SELECT spec_id FROM program_assistants)
    `).all()
    const keep = db.prepare(`INSERT INTO session_state (owner, session_id, updated_at, listed) VALUES (?, ?, 0, 1)
      ON CONFLICT(owner, session_id) DO UPDATE SET listed = 1`)
    for (const row of used) {
      keep.run(String(row.owner), sessionId({ scenario: 'core', kind: 'assistant', key: [String(row.spec)] }))
    }
  },
}

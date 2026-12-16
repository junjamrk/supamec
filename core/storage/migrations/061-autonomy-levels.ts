import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'

/**
 * Collapses the send-mode scale into the autonomy level scale and retires the promotion ladder.
 *
 * Every stored value keeps the behaviour it had, never more: `strict` let the agent initiate nothing
 * (observe); `auto-60s` only ran with the global allowAuto60s dial on; `auto-silent` only ran once the
 * scope had been promoted (accepted proposal, or 10 unmodified approvals in 14 days). Anything that was not actually auto-sending becomes `ask`.
 */
const AUTO_SILENT_THRESHOLD = 10
const AUTO_SILENT_WINDOW_MS = 14 * 24 * 60 * 60 * 1000
const RANK = Object.freeze({ observe: 0, draft: 1, ask: 2, auto_undo: 3, silent_auto: 4 } as const)
type Level = keyof typeof RANK

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

function parseJson(raw: unknown): unknown {
  try { return JSON.parse(String(raw)) } catch { return undefined }
}

function stricter(a: Level, b: Level): Level {
  return RANK[a] <= RANK[b] ? a : b
}

function initiativeLevel(raw: unknown): number | null {
  if (raw === 'strict') return 0
  if (raw === 'normal') return 1
  if (raw === 'proactive') return 2
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 4 ? raw : null
}

function migrateDials(db: DatabaseSync, nowMs: number): void {
  const owners = db.prepare("SELECT DISTINCT owner FROM policy_dials").all().map(r => String(r.owner))
  const upsert = db.prepare(`
    INSERT INTO policy_dials (owner, scope_key, field, value_json, revision, updated_at) VALUES (?, ?, ?, ?, 1, ?)
    ON CONFLICT(owner, scope_key, field) DO UPDATE SET value_json = excluded.value_json, revision = policy_dials.revision + 1, updated_at = excluded.updated_at
  `)
  const readDial = db.prepare('SELECT value_json FROM policy_dials WHERE owner = ? AND scope_key = ? AND field = ?')
  const promoted = hasTable(db, 'learning_proposals')
    ? db.prepare("SELECT 1 FROM learning_proposals WHERE owner = ? AND kind = 'send_mode_promotion' AND status = 'accepted' AND scope_key = ? LIMIT 1")
    : null
  const unmodified = hasTable(db, 'send_mode_promotion_events')
    ? db.prepare('SELECT COUNT(*) AS n FROM send_mode_promotion_events WHERE owner = ? AND contact_ref = ? AND category = ? AND modified = 0 AND at >= ?')
    : null

  // A scope had earned auto-silent if the owner accepted its promotion or it still met the live threshold.
  const autoSilentEarned = (owner: string, contactRef: string, category: string): boolean =>
    Boolean(promoted?.get(owner, `contact:${contactRef}`))
    || Number(unmodified?.get(owner, contactRef, category, nowMs - AUTO_SILENT_WINDOW_MS)?.n ?? 0) >= AUTO_SILENT_THRESHOLD

  for (const owner of owners) {
    const allowAuto60s = db.prepare("SELECT 1 FROM policy_dials WHERE owner = ? AND field = 'allowAuto60s' AND value_json = 'true' LIMIT 1").get(owner) !== undefined
    const level = (token: unknown, autoSilentEarned: boolean): Level => {
      if (token === 'strict') return 'observe'
      if (token === 'auto' || token === 'auto-60s') return allowAuto60s ? 'auto_undo' : 'ask'
      if (token === 'auto-silent') return autoSilentEarned ? 'silent_auto' : 'ask'
      return 'ask'
    }
    const levels = new Map<string, Level>()
    const merge = (scope: string, next: Level) => {
      const prior = levels.get(scope)
      levels.set(scope, prior === undefined ? next : stricter(prior, next))
    }

    for (const row of db.prepare("SELECT scope_key, value_json FROM policy_dials WHERE owner = ? AND field IN ('sendMode', 'send_mode')").all(owner)) {
      const scope = String(row.scope_key)
      const contactRef = scope.startsWith('contact:') ? scope.slice('contact:'.length) : null
      merge(scope, level(parseJson(row.value_json), contactRef !== null && autoSilentEarned(owner, contactRef, 'general')))
    }
    for (const row of db.prepare("SELECT value_json FROM policy_dials WHERE owner = ? AND field = 'send_mode_policy'").all(owner)) {
      const policy = parseJson(row.value_json) as { contactRef?: unknown; category?: unknown; sendMode?: unknown; initiative?: unknown } | undefined
      const contactRef = typeof policy?.contactRef === 'string' ? policy.contactRef.trim() : ''
      if (!contactRef) continue
      const category = typeof policy?.category === 'string' ? policy.category : 'general'
      const scope = `contact:${contactRef}`
      merge(scope, level(policy?.sendMode, autoSilentEarned(owner, contactRef, category)))
      const initiative = initiativeLevel(policy?.initiative)
      if (initiative !== null && readDial.get(owner, scope, 'initiative') === undefined) {
        upsert.run(owner, scope, 'initiative', JSON.stringify(initiative), nowMs)
      }
    }

    for (const [scope, next] of levels) {
      const existing = parseJson(readDial.get(owner, scope, 'autonomyLevel')?.value_json)
      const kept = typeof existing === 'string' && existing in RANK ? stricter(existing as Level, next) : next
      upsert.run(owner, scope, 'autonomyLevel', JSON.stringify(kept), nowMs)
    }
  }
  db.exec("DELETE FROM policy_dials WHERE field IN ('sendMode', 'send_mode', 'send_mode_policy', 'allowAuto60s')")
}

function migrateIntents(db: DatabaseSync): void {
  if (!hasTable(db, 'personal_outbound_intents')) return
  db.exec(`
    UPDATE personal_outbound_intents
    SET data = json_set(json_remove(data, '$.sendMode'), '$.autonomy',
      CASE json_extract(data, '$.sendMode')
        WHEN 'strict' THEN 'observe'
        WHEN 'auto-60s' THEN 'auto_undo'
        WHEN 'auto-silent' THEN 'silent_auto'
        ELSE 'ask'
      END)
    WHERE json_valid(data) AND json_extract(data, '$.sendMode') IS NOT NULL;
  `)
}

export const autonomyLevelsMigration: Migration = {
  id: '061-autonomy-levels',
  dependsOn: ['040-single-track-convergence'],
  sql: '',
  run(db) {
    if (hasTable(db, 'policy_dials')) migrateDials(db, Date.now())
    migrateIntents(db)
    if (hasTable(db, 'learning_proposals')) db.exec("DELETE FROM learning_proposals WHERE kind = 'send_mode_promotion'")
    db.exec(`
      DROP INDEX IF EXISTS send_mode_promotion_window;
      DROP TABLE IF EXISTS send_mode_promotion_events;
      DROP TABLE IF EXISTS outbound_send_modes;
    `)
  },
}

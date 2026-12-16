import type { DatabaseSync } from 'node:sqlite'

/** Frozen copy of the retired proposal dedupe key, so this backfill stays reproducible (062 drops the table). */
function proposalDedupeKey(situation: string | null, kind: string, refs: readonly string[], time: number): string {
  const boundary = kind === 'jit_context_surfacing' || kind === 'stuck_thrashing_assist'
  return JSON.stringify([situation, kind, [...refs].sort(), boundary ? time : null])
}

export const attentionTriageBudgetSql = `
  CREATE TABLE IF NOT EXISTS attention_triage_budget (
    owner TEXT NOT NULL, day TEXT NOT NULL, used INTEGER NOT NULL, burst REAL NOT NULL, PRIMARY KEY(owner, day)
  );
`

const attentionProposalSql = `
  CREATE TABLE IF NOT EXISTS attention_proposals (
    proposal_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    situation_id TEXT,
    kind TEXT NOT NULL,
    level TEXT NOT NULL,
    title TEXT NOT NULL,
    rationale TEXT NOT NULL,
    suggested_draft TEXT,
    target_audience_scope TEXT,
    evidence_refs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence_refs_json)),
    soft_edge_tainted INTEGER NOT NULL DEFAULT 0 CHECK (soft_edge_tainted IN (0, 1)),
    redline_flags_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(redline_flags_json)),
    im_score REAL NOT NULL,
    net_utility REAL NOT NULL,
    workflow_state TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'cancelled_oob', 'accepted', 'dismissed', 'expired')),
    decision_channel TEXT, confidence REAL, dedupe_key TEXT, deferred_order INTEGER,
    cancelled_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_attention_proposals_status ON attention_proposals(owner, status, created_at DESC);

  CREATE TABLE IF NOT EXISTS attention_pattern_state (
    owner TEXT NOT NULL,
    pattern_key TEXT NOT NULL,
    alpha REAL NOT NULL DEFAULT 2.0,
    beta REAL NOT NULL DEFAULT 2.0,
    consecutive_dismissals INTEGER NOT NULL DEFAULT 0,
    cooldown_until INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner, pattern_key)
  ) STRICT;

  CREATE UNIQUE INDEX IF NOT EXISTS idx_attention_proposal_dedupe ON attention_proposals(owner, dedupe_key) WHERE dedupe_key IS NOT NULL;
`

/** The legacy tables have no foreign keys. Verify every original column before retiring them. */
export function migrateAttentionState(db: DatabaseSync): void {
  const has = (table: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table))
  db.exec('SAVEPOINT migrate_attention_state')
  try {
    db.exec(attentionProposalSql)
    for (const [source, target] of [
      ['proactive_proposals', 'attention_proposals'],
      ['attention_posteriors', 'attention_pattern_state'],
    ] as const) {
      if (!has(source)) continue
      const columns = db.prepare(`PRAGMA table_info(${source})`).all().map(c => '"' + String(c.name).replaceAll('"', '""') + '"').join(',')
      db.exec(`INSERT OR IGNORE INTO ${target}(${columns}) SELECT ${columns} FROM ${source}`)
      if (db.prepare(`SELECT ${columns} FROM ${source} EXCEPT SELECT ${columns} FROM ${target} LIMIT 1`).get()) {
        throw new Error('Conflicting attention records migrating ' + source)
      }
      db.exec(`DROP TABLE ${source}`)
    }
    const setKey = db.prepare('UPDATE OR IGNORE attention_proposals SET dedupe_key=? WHERE proposal_id=?')
    for (const row of db.prepare('SELECT * FROM attention_proposals WHERE dedupe_key IS NULL ORDER BY created_at,proposal_id').all()) {
      const refs: string[] = JSON.parse(String(row.evidence_refs_json))
      setKey.run(proposalDedupeKey(row.situation_id == null ? null : String(row.situation_id), String(row.kind), refs, Number(row.created_at)), row.proposal_id!)
    }
    if (has('attention_deferred_proposals')) {
      db.exec(`UPDATE attention_proposals AS p SET deferred_order = d.rowid FROM attention_deferred_proposals AS d
        WHERE p.proposal_id = d.proposal_id AND p.owner = d.owner AND p.deferred_order IS NULL`)
      const missing = db.prepare(`SELECT d.owner FROM attention_deferred_proposals d LEFT JOIN attention_proposals p
        ON p.proposal_id=d.proposal_id AND p.owner=d.owner WHERE p.deferred_order IS NULL LIMIT 1`).get()
      if (missing) throw new Error('Deferred attention entry has no matching proposal')
      db.exec('DROP TABLE attention_deferred_proposals')
    }
    db.exec('RELEASE migrate_attention_state')
  } catch (error) {
    db.exec('ROLLBACK TO migrate_attention_state')
    db.exec('RELEASE migrate_attention_state')
    throw error
  }
}

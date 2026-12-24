import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { migrate } from '../storage/migrate.ts'
import {
  applyUnifiedSchemaModules,
  ensurePerceptionFusionSchema,
  MIGRATIONS,
} from '../storage/migrations/index.ts'
import { Store } from '../storage/store.ts'

// `actors` is gone: perception reads and writes people through the unified people view (060).
const PERCEPTION_DEDICATED_TABLES = [
  'stream_rosters',
  'presence_spans',
  'situations',
  'situation_episodes',
  'artifacts_index',
  'situation_edges',
  'pending_intent_anchors',
  'blocked_edge_tombstones',
  'search_fts',
] as const

const PERCEPTION_042_TABLES = [
  ...PERCEPTION_DEDICATED_TABLES,
  'proactive_proposals',
  'attention_posteriors',
  'situation_claims',
  'situation_loops',
] as const

describe('M2.1 Migration 042-perception-fusion & V6 Single-Source Convergence', () => {
  it('applies 042-perception-fusion (13 tables) at step 042 and converges situation_* into kb_claims/open_loops at V6 (045)', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mig-042-fresh-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const db = new DatabaseSync(join(dir, 'fresh.sqlite'))
    t.after(() => db.close())

    const upTo042 = MIGRATIONS.filter(m => Number(m.id.slice(0, 3)) <= 42)
    migrate(db, upTo042)

    const migRow = db.prepare("SELECT id FROM schema_migrations WHERE id = '042-perception-fusion'").get() as { id?: string } | undefined
    assert.equal(migRow?.id, '042-perception-fusion')

    for (const table of PERCEPTION_042_TABLES) {
      const row = db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) as { ok?: number } | undefined
      assert.equal(row?.ok, 1, `Missing 042 perception table ${table}`)
    }

    // Complete migration through V6 (045-v6-single-source-convergence): dedicated tables stay, duplicate projection tables dropped
    migrate(db, MIGRATIONS)
    for (const table of PERCEPTION_DEDICATED_TABLES) {
      const row = db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) as { ok?: number } | undefined
      assert.equal(row?.ok, 1, `Missing dedicated perception table ${table}`)
    }
    for (const dropped of ['situation_claims', 'situation_loops', 'proactive_proposals', 'attention_posteriors', 'actors'] as const) {
      const row = db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = ?").get(dropped) as { ok?: number } | undefined
      assert.equal(row, undefined, `Expected V6 to drop duplicate table ${dropped}`)
    }

    const idxRow = db
      .prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND name = 'idx_open_loops_situation'")
      .get() as { name?: string; sql?: string } | undefined
    assert.equal(idxRow?.name, 'idx_open_loops_situation')
    assert.match(idxRow?.sql ?? '', /open_loops\s*\(\s*owner\s*,\s*entity_key\s*,\s*unified_state\s*\)/iu)
  })

  it('upgrades a legacy 041 DB idempotently without modifying existing open_loops or kb_claims rows', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mig-042-legacy-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const db = new DatabaseSync(join(dir, 'legacy041.sqlite'))
    t.after(() => db.close())

    const pre042 = MIGRATIONS.filter(m => Number(m.id.slice(0, 3)) < 42)
    migrate(db, pre042)

    const nowMs = Date.parse('2026-12-09T02:00:00.000Z')
    const nowIso = '2026-12-09T02:00:00.000Z'

    db.prepare(`
      INSERT INTO open_loops (
        loop_id, owner, stream, dedupe_key, state, unified_state, direction, title,
        entity_key, opened_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('loop_existing_1', 'alice', 'stream_1', 'dk_1', 'pending_me', 'pending_me', 'i_owe', 'Existing loop', 'ent_1', nowMs, nowMs)

    db.prepare(`
      INSERT INTO kb_claims (
        claim_id, owner, brain, subject_id, predicate, qualifier, value_json,
        cardinality, decay_tier, trust_tag, sensitivity, status,
        t_valid_from, t_recorded_at, source_ref
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'claim_existing_1',
      'alice',
      'work',
      'proj_alpha',
      'deadline',
      'q4',
      JSON.stringify('2026-12-20'),
      'single',
      'commitment_3m',
      'owner_verified',
      'normal',
      'active',
      nowIso,
      nowIso,
      'manual:owner',
    )

    const loopBefore = db.prepare('SELECT * FROM open_loops WHERE loop_id = ?').get('loop_existing_1')
    const claimBefore = db.prepare('SELECT * FROM kb_claims WHERE claim_id = ?').get('claim_existing_1')

    // Apply 042, then run again + applyUnifiedSchemaModules to prove idempotency
    migrate(db, MIGRATIONS)
    migrate(db, MIGRATIONS)
    ensurePerceptionFusionSchema(db)
    applyUnifiedSchemaModules(db)

    const loopAfter = db.prepare('SELECT * FROM open_loops WHERE loop_id = ?').get('loop_existing_1')
    const claimAfter = db.prepare('SELECT * FROM kb_claims WHERE claim_id = ?').get('claim_existing_1')

    assert.deepEqual(loopAfter, loopBefore)
    assert.deepEqual({ ...claimAfter }, { ...(claimBefore as Record<string, unknown>), consolidation_scope: null })
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  })

  it('supports ensurePerceptionFusionSchema inside an active Store transaction', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mig-042-store-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'super-agent.sqlite'))
    t.after(() => store.close())

    store.transaction(() => {
      ensurePerceptionFusionSchema(store.rawDb)

      store.rawDb.prepare(`
        INSERT INTO kb_claims (
          claim_id, owner, brain, subject_id, predicate, qualifier, value_json,
          cardinality, decay_tier, trust_tag, sensitivity, status,
          t_valid_from, t_recorded_at, source_ref
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'sc_tx_1',
        'alice',
        'work',
        'checkout',
        'decision',
        'stripe_timeout',
        JSON.stringify('8000ms'),
        'single',
        'durable_1y',
        'owner_verified',
        'normal',
        'active',
        '2026-12-09T02:00:00.000Z',
        '2026-12-09T02:00:00.000Z',
        'msg:1',
      )
    })

    // Host Store DB must still be open, free of duplicate situation_claims, and contain the committed kb_claims row
    const duplicateTable = store.rawDb
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'situation_claims'")
      .get()
    assert.equal(duplicateTable, undefined)
    const claimRow = store.rawDb
      .prepare('SELECT value_json, trust_tag FROM kb_claims WHERE owner = ? AND qualifier = ?')
      .get('alice', 'stripe_timeout') as { value_json?: string; trust_tag?: string } | undefined
    assert.equal(claimRow?.value_json, JSON.stringify('8000ms'))
    assert.equal(claimRow?.trust_tag, 'owner_verified')
  })
})

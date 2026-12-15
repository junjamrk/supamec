import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { UnifiedLoopLedger } from '../../proactivity/unified-loops.ts'
import { migrate } from '../../storage/migrate.ts'
import { MIGRATIONS } from '../../storage/migrations/index.ts'
import { convergePerception } from '../../storage/migrations/050-perception-convergence.ts'

test('mixed-version projections retain both raw situation rows and accept either historical ID on replay', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  migrate(db, MIGRATIONS.filter(m => Number(m.id.slice(0, 3)) <= 44))
  const ledger = new UnifiedLoopLedger(db)
  ledger.upsertRecord({ owner: 'alice', loopId: 'canonical', stream: 'release', dedupeKey: 'sitloop:second-key',
    kind: 'commitment', direction: 'i_owe', title: 'Review release', state: 'done', nowMs: 100,
    originSource: 'perception_bridge', originId: 'first-id' })
  const save = db.prepare(`INSERT INTO situation_loops
    (loop_id,owner,stream_id,audience_scope,dedupe_key,state,direction,priority,category,title,source_quote,source_ref,opened_at,updated_at)
    VALUES(?, 'alice','release','dm:alice',?,'pending_me','i_owe','P1','request','Review release',?,?,10,20)`)
  save.run('first-id', 'first-key', 'first quote', 'message-1')
  save.run('second-id', 'second-key', 'second quote', 'message-2')
  const original = db.prepare('SELECT * FROM situation_loops ORDER BY loop_id').all().map(row => ({ ...row }))
  migrate(db, MIGRATIONS)
  convergePerception(db)
  const canonical = ledger.getUnifiedLoop('canonical')!
  assert.deepEqual(canonical.metadata.legacySituationLoops, original)
  assert.equal(ledger.getLoop('first-id')?.loopId, 'canonical')
  assert.equal(ledger.getLoop('second-id')?.loopId, 'canonical')
  const replay = ledger.situations.upsertLoop({ owner: 'alice', situationId: null, streamId: 'release', audienceScope: 'dm:alice',
    dedupeKey: 'first-key', state: 'pending_me', direction: 'i_owe', title: 'Review release', sourceQuote: 'first quote',
    sourceRef: 'message-1', timestampMs: 20 })
  assert.equal(replay.loopId, 'canonical')
  assert.equal(replay.state, 'done')
  assert.equal(ledger.listUnifiedLoops('alice').length, 1)
  assert.equal(ledger.transitionState('alice', 'second-id', 'pending_me', { nowMs: 200 }).loop?.state, 'pending_me')
  assert.equal(ledger.getUnifiedLoop('canonical')?.state, 'pending_me')
})

import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { VirtualClock } from '../clock.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import { Store } from '../storage/store.ts'
import { migrateAttentionState } from '../storage/migrations/050-attention.ts'
import { dropAttentionProposalsMigration } from '../storage/migrations/062-drop-attention-proposals.ts'
import type { SituationLoopRecord } from '../perception/types.ts'
import { attentionBudgetSql } from '../storage/migrations/049-delegation-lifecycle.ts'

test('an idle chat flushes once at its deadline; closing the bridge cancels a pending batch', async t => {
  const store = new Store(':memory:')
  const clock = new VirtualClock('2026-12-10T08:00:00Z')
  const errors: unknown[] = []
  const bridge = new PerceptionBridge({
    db: store.rawDb, owner: 'reader', openLoops: store.openLoops, attentionEngine: new AttentionEngine(store.rawDb),
    clock, clockMs: () => clock.now().getTime(), microBatchDelayMs: 100, onError: e => errors.push(e),
  })
  t.after(() => { bridge.close(); store.close() })
  const ingest = (eventId: string) => bridge.ingestInboundChange({
    kind: 'chat', eventId, owner: 'reader', streamId: 'direct', audienceScope: 'dm:direct', senderId: 'peer',
    text: 'Can you review the design doc tomorrow?', isSelf: false, mentions: ['reader'], timestampMs: clock.now().getTime(),
  })
  const count = () => Number(store.rawDb.prepare("SELECT COUNT(*) AS n FROM situation_episodes WHERE owner='reader'").get()?.n)
  await ingest('first')
  await clock.advanceBy(50)
  await ingest('second')
  await clock.advanceBy(49)
  assert.equal(count(), 0)
  await clock.advanceBy(1)
  const flushed = count()
  assert.ok(flushed > 0)
  await clock.advanceBy(200)
  assert.equal(count(), flushed)
  await ingest('manual')
  const a = bridge.flushMicroBatch()
  const b = bridge.flushMicroBatch()
  assert.strictEqual(a, b)
  await a
  const afterManual = count()
  await clock.advanceBy(200)
  assert.equal(count(), afterManual)
  await ingest('closing')
  bridge.close()
  await clock.advanceBy(200)
  assert.equal(count(), afterManual)
  assert.deepEqual(errors, [])
})

test('legacy proposals converge in 050 and are retired by 062', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(attentionBudgetSql)
  db.exec(`CREATE TABLE proactive_proposals(proposal_id TEXT PRIMARY KEY,owner TEXT,situation_id TEXT,kind TEXT,level TEXT,
    title TEXT,rationale TEXT,suggested_draft TEXT,target_audience_scope TEXT,evidence_refs_json TEXT,soft_edge_tainted INTEGER,
    redline_flags_json TEXT,im_score REAL,net_utility REAL,workflow_state TEXT,status TEXT,cancelled_reason TEXT,created_at INTEGER,updated_at INTEGER);
    CREATE TABLE attention_posteriors(owner TEXT,pattern_key TEXT,alpha REAL,beta REAL,consecutive_dismissals INTEGER,cooldown_until INTEGER,updated_at INTEGER);
    INSERT INTO attention_posteriors VALUES('reader','urgent_obligation_interrupt',2,6,2,123456,77)`)
  for (const id of ['a','b']) db.prepare("INSERT INTO proactive_proposals VALUES(?,'reader','sit','urgent_obligation_interrupt','L1_ambient_badge','title','why',NULL,'local_private','[]',0,'[]',4,1.5,'DEEP_FLOW','active',NULL,123,124)").run(id)
  for (const id of ['b','a']) db.prepare("INSERT INTO attention_deferred_proposals VALUES('reader',?)").run(id)
  migrateAttentionState(db)
  migrateAttentionState(db)
  assert.deepEqual(db.prepare('SELECT proposal_id FROM attention_proposals ORDER BY deferred_order').all().map(r => r.proposal_id), ['b','a'])
  db.exec(dropAttentionProposalsMigration.sql)
  db.exec(dropAttentionProposalsMigration.sql)
  for (const table of ['attention_proposals', 'attention_pattern_state', 'proactive_proposals', 'attention_posteriors', 'attention_deferred_proposals']) {
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table), undefined, table)
  }
})

test('an urgent P0 loop interrupts; a P1 loop during deep flow waits in the digest', t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const attention = new AttentionEngine(store.rawDb, { nowMs: () => 1_000 })
  const loop = (loopId: string, priority: SituationLoopRecord['priority']): SituationLoopRecord => ({
    loopId, owner: 'reader', situationId: 'sit', streamId: 'direct', audienceScope: 'dm:direct', dedupeKey: loopId,
    state: 'pending_me', direction: 'i_owe', priority, category: 'incident', title: 'Production checkout is down',
    sourceQuote: '', sourceRef: 'ev:' + loopId, counterpartyId: 'peer', claimedByPeerId: null, resolution: null,
    dueAt: null, openedAt: 0, updatedAt: 0, closedAt: null,
  })
  assert.equal(attention.routeUrgentLoop({ loop: loop('p0', 'P0'), isP0: true, confidence: 1, atMs: 1_000 }, 'DEEP_FLOW'), 'interrupt')
  assert.equal(attention.routeUrgentLoop({ loop: loop('p1', 'P1'), isP0: false, confidence: 1, atMs: 1_000 }, 'DEEP_FLOW'), 'digest')
  assert.equal(attention.getCoalescedDigestSummary('reader').entries[0]?.ref, 'p1')
})

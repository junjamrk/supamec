import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { VirtualClock } from '../clock.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import { Store } from '../storage/store.ts'
import { migrateAttentionState } from '../storage/migrations/050-attention.ts'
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

test('attention migration preserves legacy identifiers, posterior and release order when retried', t => {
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
  const attention = new AttentionEngine(db)
  assert.deepEqual(attention.releaseDeferredProposals('reader', 'agent_completed', 250).map(p => p.proposalId), ['b','a'])
  assert.equal(attention.releaseDeferredProposals('reader', 'agent_completed', 251).length, 0)
  const feedback = { owner: 'reader', proposalId: 'a', outcome: 'proposal_accepted' as const, nowMs: 300 }
  attention.recordProposalFeedback(feedback)
  attention.recordProposalFeedback(feedback)
  assert.deepEqual({ ...db.prepare('SELECT alpha,beta,consecutive_dismissals,cooldown_until FROM attention_pattern_state').get() },
    { alpha: 3.2, beta: 6, consecutive_dismissals: 0, cooldown_until: 0 })
  assert.equal(attention.getProposal('reader','a')?.status, 'accepted')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM attention_feedback').get()?.n, 1)
})

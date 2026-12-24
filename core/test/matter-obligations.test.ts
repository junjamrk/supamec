import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { it, type TestContext } from 'node:test'
import type { Capabilities } from '../capabilities.ts'
import { PersonalLedger } from '../personal/ledger.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { backfillLegacyLedgersToMatters } from '../storage/migrations/099-unified-matters-reviewer.ts'
import { Store } from '../storage/store.ts'

const owner = 'me', project = 'acme/app', minute = 60_000
const start = Date.parse('2030-01-02T00:00:00Z')

/** A pull request read from its source the way Capabilities records it. Only the source's answer is made up. */
function pullRequest(t: TestContext) {
  let now = start, revision = 0
  const store = new Store(':memory:', undefined, { nowMs: () => now })
  t.after(() => { store.close() })
  const scope = { owner, project }, entityKey = 'ref:github/github.com/entity/acme%2Fapp%231'
  let current: { fact: object }
  const observe = (phase: string, conclusion = 'Review PR 1') => {
    now += minute; revision += 1
    const at = new Date(now).toISOString(), proof = { grant: 'g', contract: 'c/v1', fields: [] }
    const fact = { phase, category: 'review', revision, policy: 'review', conclusion, ...(phase !== 'done' && { reopenAt: revision }) }
    const read = store.recordPrivateRead(scope, { status: 'ok', entityKey, entityType: 'github.pr', observedAt: at,
      source: { capability: 'review', command: 'get', args: [] }, freshness: { maxAgeSec: 60, swrSec: 30, sieSec: 0 }, fields: {} } as never, at, proof as never)
    store.responsibilities.record(scope as never, read as never, proof as never, fact as never,
      store.responsibilities.ticket(scope as never, 'review', entityKey))
    current = { ...read, fact }
  }
  const caps = { enabled: () => true, title: () => ({ zh: 'x', en: 'x' }), legacyConclusionEn: (value: string) => value,
    confirmEvidence: async (_: string, _s: unknown, _r: unknown, verify: (item: unknown) => boolean) => verify(current),
    responsibility: (_: string, item: { fact: unknown }) => item.fact } as unknown as Capabilities
  const ledger = new PersonalLedger(store, caps)
  const id = () => store.responsibilities.candidates(owner, '')[0]!.id
  const matter = () => new UnifiedMatterLedger(store.rawDb, { nowMs: () => now }).getMatter(owner, id())!
  const desk = async () => (await ledger.read(owner, new Date(now), id())).detail!
  return { store, ledger, observe, id, matter, desk, wait: (ms: number) => { now += ms }, clock: () => new Date(now) }
}

it('a pull request that closes and reopens is open again in the ledger and on the desk', async t => {
  const pr = pullRequest(t)
  pr.observe('pending_me')
  assert.equal(pr.matter().status, 'pending_owner')
  pr.observe('done')
  assert.equal(pr.matter().status, 'resolved')
  assert.equal((await pr.desk()).state, 'done')
  pr.observe('pending_me')
  assert.equal(pr.matter().status, 'pending_owner')
  assert.equal((await pr.desk()).state, 'pending_me')
})

it('a closure copied by the upgrade follows the source from then on', async t => {
  const pr = pullRequest(t)
  pr.observe('pending_me'); pr.observe('done')
  pr.store.rawDb.exec('DELETE FROM matters')
  backfillLegacyLedgersToMatters(pr.store.rawDb, pr.clock().getTime())
  assert.equal(pr.matter().status, 'resolved')
  pr.observe('pending_me')
  assert.equal(pr.matter().status, 'pending_owner')
  assert.equal(pr.ledger.readMaterialized(owner, pr.clock()).groups.pending_me.length, 1)
})

it('what the owner dismissed stays dismissed until the source starts another round', t => {
  const pr = pullRequest(t)
  pr.observe('pending_me')
  const ledger = new UnifiedMatterLedger(pr.store.rawDb)
  ledger.resolveMatter({ owner, matterId: pr.id(), status: 'ignored', reason: 'owner_dismissed', nowMs: pr.clock().getTime() })
  pr.observe('waiting_other', 'Waiting for the author')
  assert.equal(pr.matter().status, 'ignored')
  pr.observe('done'); pr.observe('pending_me')
  assert.equal(pr.matter().status, 'pending_owner')
})

it('snoozing a card snoozes its matter, and the matter wakes when the time has passed', async t => {
  const pr = pullRequest(t)
  pr.observe('waiting_other')
  const until = new Date(pr.clock().getTime() + 10 * minute).toISOString()
  await pr.ledger.act(owner, pr.id(), { action: 'snooze', until: { time: until }, requestId: randomUUID(),
    baseVersion: (await pr.desk()).actionVersion! }, pr.clock)
  assert.equal(pr.matter().status, 'snoozed')
  assert.equal(pr.matter().snoozedUntilMs, Date.parse(until))
  pr.wait(11 * minute)
  assert.equal(pr.matter().status, 'waiting_other')
  const ledger = new UnifiedMatterLedger(pr.store.rawDb, { nowMs: () => pr.clock().getTime() })
  assert.deepEqual(ledger.listMatters(owner, { statuses: ['waiting_other'] }).map(m => m.matterId), [pr.id()])
})

it('a responsibility handed to someone else leaves the ledger without counting as finished', t => {
  const pr = pullRequest(t)
  pr.observe('pending_me')
  const id = pr.id()
  pr.observe('released')
  const matter = new UnifiedMatterLedger(pr.store.rawDb).getMatter(owner, id)!
  assert.equal(matter.status, 'ignored')
  assert.equal(matter.resolutionReason, 'superseded')
})

it('the upgrade copies neither an undone "done" nor an unconfirmed candidate', t => {
  const store = new Store(':memory:')
  t.after(() => { store.close() })
  const db = store.rawDb, at = new Date(start).toISOString()
  db.exec('PRAGMA foreign_keys=OFF')
  const signal = (anchor: string, kind: string, progress?: string) => db.prepare('INSERT INTO chat_signals(scope,version,item,anchor,root,data) VALUES(?,?,?,?,?,?)')
    .run('s', 'v', 'item', anchor, 'root', JSON.stringify({ signal: { item: 'item', kind, progress, summary: 'Send the list', quote: anchor, at } }))
  signal('root', 'request'); signal('sent', 'resolution', 'done')
  db.prepare(`INSERT INTO obligation_actions(owner,request_id,obligation,seq,epoch,phase,accepted_at,payload,business_ref,chat_scope,chat_version,chat_root)
    VALUES('owner','r','item',1,'e','pending_me',?,?,NULL,'s','v','root')`).run(start, JSON.stringify({ action: 'undo_progress', event: 'sent' }))
  store.funnel.upsertCandidate({ owner, project, tier: 'L3', sourceKind: 'broadcast', stream: 'room', anchor: 'a', entityKey: 'e', sender: 'u',
    template: null, title: 'Maybe', quote: 'q', reason: '', confidence: 'low', urgency: 'fyi', dueAt: null, evidence: [], occurredAt: at, updatedAt: start } as never)
  db.exec('DELETE FROM matters')
  backfillLegacyLedgersToMatters(db, start)
  assert.deepEqual(db.prepare('SELECT matter_id,status FROM matters').all().map(r => ({ ...r })), [{ matter_id: 'item', status: 'pending_owner' }])
})

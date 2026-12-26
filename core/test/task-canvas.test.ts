import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { it, type TestContext } from 'node:test'
import type { Capabilities } from '../capabilities.ts'
import { VirtualClock } from '../clock.ts'
import { laneKey } from '../derive/chat-lanes.ts'
import { ChatWorker } from '../derive/chat-worker.ts'
import type { Ref } from '../domain.ts'
import { taskCanvas } from '../perception/clues/task-canvas.ts'
import { PersonalLedger } from '../personal/ledger.ts'
import { taskPermit } from '../reading/task-gate.ts'
import { ReadingWork } from '../reading/work.ts'
import { Store } from '../storage/store.ts'
import { TaskLines, type CanvasConflict } from '../storage/task-lines.ts'

const owner = 'me', project = 'P', now = new Date('2030-01-02T00:00:00Z')
const id = (name: string) => createHash('sha256').update(name).digest('hex')

/** The real ledger and canvas. Only what the source answers is made up. */
function lab(t: TestContext, chats?: (store: Store) => ChatWorker) {
  const store = new Store(':memory:')
  t.after(() => { store.close() })
  const records = new Map<string, { fact: unknown }>()
  const failing = new Map<string, string>()
  const off = new Set<string>()
  const regranted = new Set<string>()
  const caps = {
    enabled: (capability: string) => !off.has(capability), title: () => ({ zh: 'x', en: 'x' }), legacyConclusionEn: (value: string) => value,
    async confirmEvidence(_: string, subject: { entityKey: string }, _receipt: unknown, verify: (item: unknown) => boolean, replaced?: () => void) {
      const kind = failing.get(subject.entityKey)
      if (kind) throw Object.assign(new Error(kind), { kind })
      if (regranted.has(subject.entityKey)) { replaced?.(); return false }
      return verify(records.get(subject.entityKey))
    },
    responsibility: (_: string, item: { fact: unknown }) => item.fact,
  } as unknown as Capabilities
  const ledger = new PersonalLedger(store, caps, chats?.(store))
  store.context.services.taskLedger = () => ledger
  const key = (name: string) => 'ref:work/team/entity/' + name
  const put = (name: string, capability = 'review') => {
    const scope = { owner, project }, at = now.toISOString(), proof = { grant: 'g', contract: 'c/v1', fields: [] }
    const fact = { phase: 'pending_me', category: 'request', revision: 1, policy: capability, conclusion: 'task ' + name }
    const evidence = store.recordPrivateRead(scope, {
      status: 'ok', entityKey: key(name), entityType: 'github.pr', observedAt: at, source: { capability, command: 'get', args: [] },
      freshness: { maxAgeSec: 60, swrSec: 30, sieSec: 0 }, fields: {},
    } as never, at, proof as never)
    store.responsibilities.record(scope as never, evidence as never, proof as never, fact as never,
      store.responsibilities.ticket(scope as never, capability, key(name)))
    records.set(key(name), { ...evidence, fact })
    return store.responsibilities.candidates(owner, '').find(row => row.entity === key(name))!.id
  }
  const board = () => taskCanvas(store, ledger, owner, now)
  const prune = async (card: string) => taskCanvas(store, ledger, owner, now,
    { requestId: randomUUID(), baseVersion: (await board()).version, action: 'prune', card })
  const wait = async (from: string, to: string) => { await taskCanvas(store, ledger, owner, now,
    { requestId: randomUUID(), baseVersion: (await board()).version, action: 'link', kind: 'wait', from, to }) }
  const permitted = async (item: string) => !!await taskPermit(store, owner, { item }, now.getTime())
  const ignore = async (origin: string, title: string) => {
    const predicate = { all: [{ field: 'title', op: 'contains', value: title }] }, clock = () => now
    const { proof, affected } = await ledger.dryRunRule(owner, { origin, predicate }, clock)
    await ledger.activateRule(owner, { requestId: randomUUID(), origin, predicate, proof, acknowledged: affected.map(item => item.id) }, clock)
  }
  return { store, put, prune, wait, permitted, failing, off, regranted, records, key, board, ignore }
}
const refused = (error: CanvasConflict) => error.status === 409

// The owner clears the line that holds a reply. That is right only when what it waits for is really gone.
for (const [what, clears] of [
  ['no longer exists', true], ['is from a source the owner switched off', true], ['belongs to an account that signed in again', true],
  ['needs a new sign-in', false], ['needs another permission', false], ['cannot be reached', false], ['has changed since it was read', false],
] as const) {
  it(`a reply waiting for something that ${what} ${clears ? 'can be released by the owner' : 'stays held'}`, async t => {
    const fx = lab(t)
    const first = fx.put('A', 'other'), second = fx.put('B')
    await fx.wait(first, second)
    const failure = { 'no longer exists': 'not_found', 'needs a new sign-in': 'auth_required', 'needs another permission': 'auth_missing_scope', 'cannot be reached': 'network' }
    if (what === 'is from a source the owner switched off') fx.off.add('other')
    else if (what === 'belongs to an account that signed in again') fx.regranted.add(fx.key('A'))
    else if (what === 'has changed since it was read') fx.records.delete(fx.key('A'))
    else fx.failing.set(fx.key('A'), failure[what])
    const held = await fx.board()
    assert.equal(held.cards.find(card => card.id === second)?.readiness, 'waiting')
    assert.ok(!JSON.stringify(held).includes(first), 'nothing about the hidden matter is shown')
    assert.equal(await fx.permitted(second), false)
    if (clears) await fx.prune(second)
    else await assert.rejects(fx.prune(second), refused)
    assert.equal(await fx.permitted(second), clears)
  })
}

it('a reply waiting for something the owner chose to ignore stays held until the owner releases it', async t => {
  const fx = lab(t)
  const first = fx.put('A'), second = fx.put('B')
  await fx.wait(first, second)
  await fx.ignore(first, 'task A')
  assert.equal(await fx.permitted(second), false)
  await fx.prune(second)
  assert.equal(await fx.permitted(second), true)
})

it('a reply waiting for a chat matter stays held while the chat is not connected', async t => {
  const stream = 'ref:slack/demo/conversation/g' as Ref, me = 'ref:slack/demo/participant/me' as Ref
  const message = 'ref:slack/demo/message/m1' as Ref, peer = 'ref:slack/demo/participant/p' as Ref
  const scope = { owner, project, connector: 'slack', sessionOwner: me, stream, aliases: [], sensitivity: 'normal' as const, session: stream, direct: true }
  const client = {
    archiveAccess: 'private', me: async () => ({ owner: me, grantVersion: 'v1' }), probe: async () => ({ history: 'full' }),
    confirmMessages: async (_: Ref, rows: { id: Ref }[]) => new Set(rows.map(row => row.id)),
  }
  let worker!: ChatWorker
  const fx = lab(t, store => worker = new ChatWorker(store, new VirtualClock(now.getTime()), { scopeFor: () => scope } as never, { slack: client } as never, () => true))
  t.after(() => worker.stop())
  worker.start()
  const at = new Date(now.getTime() - 3_600_000).toISOString(), chat = id('chat task'), lane = { key: laneKey(scope as never), scope, client }
  fx.store.directory(stream, { ref: stream, kind: 'dm', title: 'G' } as never, now.toISOString())
  fx.store.ingest('slack', {
    id: message, kind: 'message.created', stream, author: peer, authorKind: 'human', isSelf: false, occurredAt: at,
    content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '请把合同发我' }] }] },
  } as never, stream, true, at, me)
  new ReadingWork(fx.store.rawDb).put(lane as never, 'v1', message, '', at, Date.parse(at), true, true)
  fx.store.rawDb.prepare('INSERT INTO chat_signals(scope,version,item,root,anchor,data) VALUES(?,?,?,?,?,?)').run(lane.key, 'v1', chat, message, message,
    JSON.stringify({ signal: { id: id('s'), item: chat, kind: 'request', anchor: message, counterparty: peer, refersTo: null, summary: '合同',
      quote: '请把合同发我', at, dueAt: null, confidence: 'high', urgency: 'soon', direction: 'owe_other' }, proofs: [] }))
  const second = fx.put('B')
  const lines = new TaskLines(fx.store.rawDb, owner)
  lines.infer({ from: chat, to: second, kind: 'wait' }, 'agent', message, now.getTime())
  await assert.rejects(fx.prune(second), refused)
  assert.deepEqual(lines.requires(second), [chat])
})

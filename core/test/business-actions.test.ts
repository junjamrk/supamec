import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import { VirtualClock } from '../clock.ts'
import type { ActionIntent, Ref } from '../domain.ts'
import { HookBus } from '../hooks/bus.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate, type CreateDraftInput } from '../outbound/gate.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { Store } from '../storage/store.ts'

const owner = 'owner'
const ticket = 'ref:work/tenant/entity/42' as Ref, chat = 'ref:work/tenant/conversation/42' as Ref

/** A business system beside a chat. `state` is how the system answers. */
function office(t: TestContext, state: 'confirmed' | 'unknown') {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const router = new OutboundChannelRouter(), hookBus = new HookBus()
  const done: ActionIntent[] = [], said: string[] = []
  router.registerWriter({ channelId: 'tickets', async write(action) { done.push(action); return state === 'confirmed' ? { state, receipt: ticket } : { state } } }, { kind: 'business' })
  const gate = new OutboundGate({
    store: store.outbound, channelRouter: router, clock: new VirtualClock(1000), hookBus, openLoops: store.openLoops, breaker: new AutoSendBreaker(store.rawDb),
    connector: {
      async write(_target, op) { said.push('text' in op ? op.text : ''); return { state: 'confirmed', receipt: 'ref:work/tenant/message/1' as Ref } },
      reconcile: async () => ({ state: 'unknown' }),
    },
  })
  const terms = { knowledgeRevisions: ['ticket@3'], grantVersion: 'g1', audience: [] }
  const close: ActionIntent = { kind: 'close', target: '42', channel: 'tickets', redLines: ['business_write'], payload: { title: 'Done', expectedRevision: '3' } }
  const draft = (more: Partial<CreateDraftInput> = {}) =>
    gate.createDraft({ owner, initiatedBy: 'owner', sourceRef: 'ticket:42', project: 'p', target: ticket, actionIntent: close, ...terms, ...more })
  const approve = (key: string, more: object = {}) => gate.approveAndSubmit(owner, key, { draftRevision: 1, ...terms, acknowledgedRedLines: true, ...more })
  return { store, router, hookBus, gate, done, said, close, draft, approve }
}

it('an approved business action runs once, exactly as approved, and does not count as the owner answering a chat', async t => {
  const { store, hookBus, gate, done, said, close, draft, approve } = office(t, 'confirmed')
  const answered: string[] = []
  hookBus.subscribe('outbound.owner_replied', event => { answered.push(event.stream) })
  const { idempotencyKey: key } = draft()
  await assert.rejects(approve(key, { acknowledgedRedLines: false }))
  assert.equal(done.length, 0)
  for (let i = 0; i < 2; i++) assert.equal((await approve(key)).state, 'confirmed')
  assert.deepEqual(done.map(action => action.payload), [close.payload])
  // The older form: the same action, addressed to the conversation it came from.
  await approve(draft({ target: chat, op: { kind: 'send', text: 'Done' } }).idempotencyKey)
  assert.deepEqual([answered, store.echoRegistry.listActive(owner, chat, 1000), gate.getPolicyGate()!.listLearningSignals(owner)], [[], [], []])
  assert.deepEqual(said, [])

  await approve(draft({ sourceRef: 'chat', target: chat, actionIntent: undefined, op: { kind: 'send', text: 'Hello' } }).idempotencyKey)
  assert.deepEqual([said, answered], [['Hello'], [chat]], 'a message does')
})

it('an action of unknown outcome is not repeated by itself, and a second try needs a new approval of the same action', async t => {
  const { router, gate, done, said, draft, approve } = office(t, 'unknown')
  const first = draft()
  for (let i = 0; i < 2; i++) assert.equal((await approve(first.idempotencyKey)).state, 'unknown')
  assert.equal(done.length, 1)
  const { intent: retry } = await gate.resendUnknown(owner, first.idempotencyKey)
  assert.deepEqual([retry.state, retry.op, retry.actionIntent, retry.sendChannel], ['draft', first.op, first.actionIntent, 'tickets'])
  await assert.rejects(approve(retry.idempotencyKey, { grantVersion: 'g2' }))
  router.unregisterWriter('tickets')
  assert.equal((await approve(retry.idempotencyKey)).state, 'unsupported')
  assert.deepEqual([done.length, said], [1, []], 'it never leaves as a chat message instead')
})

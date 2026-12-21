import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { Socket } from 'node:net'
import { join } from 'node:path'
import { until, withDemo } from './demo-driver.mjs'

const failures = []
async function check(name, run) {
  try {
    await run()
    console.log('PASS', name)
  } catch (error) {
    failures.push(name)
    console.error('FAIL', name, error.message)
  }
}

const { stateDir, dm, card } = await withDemo(['--verify-sources', '--cards'], async ({ api, command, stateDir }) => {
  await api('sources/slack.user/install', 'POST', {})
  const dm = await until(async () => (await api('sessions')).sessions.find(s =>
    s.source?.id === 'slack' && s.kind === 'person' && s.canDeliver), 'demo DM')
  const session = 'sessions/' + encodeURIComponent(dm.id)
  const path = session + '/deliveries'
  const prepare = async requestId => api(path, 'POST', {
    requestId: 'request-' + requestId, text: 'Owner reply', replyRevision: (await api(session)).replyRevision,
  })
  const decide = (draft, decision, status = 200) => api(path + '/' + draft.id + '/decision', 'POST', {
    decision, version: draft.version, acknowledgedRedLines: true,
  }, status)
  async function direct(draft, status) {
    const path = 'intents/' + draft.id
    const { intent: { draftRevision, audience, knowledgeRevisions, grantVersion } } = await api(path)
    return api(path + '/approve', 'POST', { draftRevision, audience, knowledgeRevisions, grantVersion, acknowledgedRedLines: true }, status)
  }
  const receive = async input => {
    const previous = (await api(session)).messages.at(-1).id
    await command(input)
    return until(async () => {
      const { messages, delivery } = await api(session)
      const last = messages.at(-1)
      if (last.isSelf || last.id === previous) return
      return input === 'quiet' ? !delivery : delivery?.messageId === last.id && delivery
    }, input)
  }
  const first = await until(async () => (await api(session)).delivery, 'needs card')
  assert.equal(first.channel, 'needs')
  const edited = await prepare('edited')
  assert.equal(edited.channel, undefined)
  assert.equal(edited.messageId, undefined)
  assert.deepEqual(edited.redLines, [])
  assert.equal((await prepare('edited')).id, edited.id)
  const previous = (await api(session)).replyRevision
  await decide(first, 'reject')
  await api(path, 'POST', { requestId: 'request-stale', text: 'Old revision', replyRevision: previous }, 409)
  await check('reject invalidates edit', () => decide(edited, 'approve', 409))
  await check('generic approval after reject', () => direct(edited, 403))

  const idle = await prepare('idle')
  await receive('quiet')
  await check('new quiet inbound invalidates idle compose', () => decide(idle, 'approve', 409))
  await check('generic approval after quiet inbound', () => direct(idle, 403))
  const suggestion = await receive('suggest')
  assert.equal(suggestion.channel, 'suggest')
  const manual = await prepare('suggestion')
  await decide(suggestion, 'pause_suggestions')
  await check('paused suggestion invalidates manual reply', () => direct(manual, 403))

  await api(session, 'PATCH', { level: 'auto_undo' })
  const undo = await receive('dm')
  assert.equal(undo.level, 'auto_undo')
  await decide(undo, 'approve', 409)
  await check('no manual bypass of undo', async () => {
    const parallel = await prepare('parallel')
    await direct(parallel, 403)
    await decide(parallel, 'approve', 409)
  })
  await decide(undo, 'reject')
  await command('receipts')
  await check('no stale writes reached demo writer', () =>
    assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'receipts.json'), 'utf8')), []))

  await api(session, 'PATCH', { level: 'ask' })
  return { dm, stateDir, card: await receive('dm') }
})

Socket.prototype.connect = () => assert.fail('Network disabled')
registerHooks({
  resolve(specifier, context, next) {
    assert.doesNotMatch(specifier, /^(?:@slack\/|@larksuiteoapi\/|telegram(?:\/|$)|@mtcute\/)/u)
    return next(specifier, context)
  },
})
const { VirtualClock } = await import('../../core/clock.ts')
const { Store } = await import('../../core/storage/store.ts')
const { OutboundGate } = await import('../../core/outbound/gate.ts')
const { bindingOf } = await import('../../core/outbound/intents.ts')
const { OutboundChannelRouter } = await import('../../core/outbound/router.ts')
const { UnifiedPolicyGate } = await import('../../core/policy/gate.ts')
const { conversation, sessionAllowed } = await import('../../core/sessions/authority.ts')
const { decideDelivery, deliveryDraft, prepareDelivery } = await import('../../core/sessions/delivery.ts')
const { workPack } = await import('../../packs/work/index.ts')

const { owner } = dm
const store = new Store(join(stateDir, 'super-agent.sqlite'))
store.context.packRegistry.register(workPack)
const clock = new VirtualClock(Date.now() + 1000)
const now = () => clock.now().getTime()
const policyGate = new UnifiedPolicyGate(store.rawDb, { nowMs: now })
const { grantVersion, sendChannel, target } = store.outbound.getIntent(owner, card.id)
const sourceService = {
  installed: () => [], canDeliver: () => true,
  matchesDelivery: (readers, member, stream, channel, grant) =>
    stream === target && channel === sendChannel && grant === grantVersion,
  route: async () => ({ grantVersion, sendChannel }),
}
const router = new OutboundChannelRouter()
const writes = []
router.registerWriter({
  channelId: sendChannel,
  async write({ op }) {
    writes.push(op.text)
    const receipt = 'ref:slack/TDEMO/message/' + writes.length
    return { state: 'confirmed', receipt, evidence: { kind: 'read_back', reference: receipt, version: '1' } }
  },
}, { kind: 'im' })
const deps = { store, clock, policyGate, sourceService }
const gate = new OutboundGate({
  clock, policyGate, store: store.outbound, breaker: store.breaker, channelRouter: router,
  sessionAllowed: (intent, mode) => sessionAllowed(deps, owner, intent, mode),
})
const current = await conversation(deps, owner, dm.id)
const prepare = async id => prepareDelivery(gate,
  await deliveryDraft(store, sourceService, current, 'Owner ' + id, id, 'ask'), current)
const approve = draft => decideDelivery(gate, sourceService, current, draft.id, {
  decision: 'approve', version: draft.version, acknowledgedRedLines: true,
}, store, now())
const direct = draft => gate.approveAndSubmit(owner, draft.id, {
  ...bindingOf(gate.getIntent(owner, draft.id)), acknowledgedRedLines: true,
})
async function scenario(name, run) {
  writes.length = 0
  store.rawDb.exec('SAVEPOINT scenario')
  try { await check(name, run) } finally { store.rawDb.exec('ROLLBACK TO scenario; RELEASE scenario') }
}
try {
  await scenario('fresh reply after rejection', async () => {
    gate.rejectDraft(owner, card.id)
    const fresh = await prepare('fresh')
    assert.equal((await approve(fresh)).state, 'confirmed')
    assert.equal((await direct(fresh)).state, 'confirmed')
    assert.deepEqual(writes, [fresh.text])
  })
  await scenario('card edited during review', async () => {
    const pending = await prepare('before-edit')
    const changed = gate.editDraft(owner, card.id, { kind: 'send', text: 'Changed draft' })
    assert.equal(changed.draftRevision, card.version + 1)
    assert.equal(store.rawDb.prepare('SELECT draft_revision FROM personal_outbound_intents WHERE owner = ? AND idempotency_key = ?')
      .get(owner, card.id).draft_revision, changed.draftRevision)
    await assert.rejects(approve(card), { code: 'stale_approval' })
    await assert.rejects(direct(pending), { status: 403 })
    await assert.rejects(approve(pending), { code: 'stale_approval' })
    assert.equal(writes.length, 0)
  })
  await scenario('no echo, competing replies', async () => {
    const first = await prepare('first')
    const second = await prepare('second')
    const outcomes = await Promise.allSettled([direct(first), direct(second), direct(card)])
    assert.equal(writes.length, 1, 'writer saw ' + JSON.stringify(writes))
    assert.equal(outcomes.filter(r => r.value?.state === 'confirmed').length, 1)
    await Promise.allSettled([approve(first), approve(second), approve(card)])
    assert.equal(writes.length, 1)
  })
  await scenario('cancel edit keeps original approvable', async () => {
    const pending = await prepare('cancel')
    gate.rejectDraft(owner, pending.id)
    assert.equal((await approve(card)).state, 'confirmed')
    assert.deepEqual(writes, [card.text])
  })
} finally {
  store.close()
}
assert.deepEqual(failures, [])

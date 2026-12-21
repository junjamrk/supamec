import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join } from 'node:path'
import { until, withDemo } from './demo-driver.mjs'

registerHooks({
  resolve(specifier, context, next) {
    assert.doesNotMatch(specifier, /^(?:@slack\/|@larksuiteoapi\/|telegram(?:\/|$)|@mtcute\/)|third_party\//u)
    return next(specifier, context)
  },
})
const { Store } = await import('../../core/storage/store.ts')
const { VirtualClock } = await import('../../core/clock.ts')
const { workPack } = await import('../../packs/work/index.ts')
const { OutboundGate } = await import('../../core/outbound/gate.ts')
const { OutboundChannelRouter } = await import('../../core/outbound/router.ts')
const { PerceptionJudge } = await import('../../core/perception/judge.ts')
const { handleInbound } = await import('../../core/sessions/inbound.ts')
const { sessionAllowed } = await import('../../core/sessions/authority.ts')
const { sessionDirectory } = await import('../../core/sessions/providers.ts')
const { SessionPreferences } = await import('../../core/sessions/state.ts')
const { decideDelivery, deliveryView } = await import('../../core/sessions/delivery.ts')
const { compatReportPath } = await import('../../core/model/compat/cases.ts')

async function check(name, run) {
  try {
    await run()
    console.log('PASS', name)
  } catch (error) {
    process.exitCode = 1
    console.error('FAIL', name, error)
  }
}

async function reply({ question, answer = '可以', level = 'silent_auto', sensitivity = 'normal', expected = [], edit, prior, linked, otherAccount, answered }) {
  const store = new Store(':memory:')
  try {
    store.context.packRegistry.register(workPack)
    const owner = 'owner'
    const member = 'ref:slack/demo/participant/owner'
    const peer = 'ref:slack/demo/participant/peer'
    const stream = 'ref:slack/demo/conversation/dm'
    const clock = new VirtualClock(Date.now())
    const now = () => clock.now().getTime()
    store.directory(stream, { ref: stream, kind: 'dm', title: 'Peer', members: [member, peer] }, clock.now().toISOString())
    function record(author, text, id, replyTo, account = member) {
      const row = {
        id: 'ref:slack/demo/message/' + id, stream, author, authorKind: 'human', isSelf: author === member,
        kind: 'message.created', conversationKind: 'dm', occurredAt: clock.now().toISOString(), replyTo,
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] },
      }
      assert(store.transaction(() => store.ingest('slack', row, stream, true, row.occurredAt, account)))
      return row
    }
    record(member, '你好', 'history')
    await clock.advanceBy(1000)
    const earlier = prior && record(peer, prior, 'earlier', undefined, otherAccount ? 'ref:slack/demo/participant/other' : member)
    await clock.advanceBy(1000)
    if (answered) {
      record(member, '我先看下', 'answered')
      await clock.advanceBy(1000)
    }
    const row = record(peer, question, 'question', linked ? earlier.id : undefined)
    const writes = []
    const channelRouter = new OutboundChannelRouter()
    const sendChannel = 'source.fixture'
    channelRouter.registerWriter({
      channelId: sendChannel,
      async write(intent) {
        writes.push(intent.op.text)
        return { state: 'confirmed', receipt: 'ref:slack/demo/message/receipt' }
      },
    })
    const sourceService = {
      installed: () => [], canDeliver: () => true, matchesDelivery: () => true,
      route: async () => ({ sendChannel, grantVersion: 'source:fixture' }),
    }
    const gate = new OutboundGate({
      store: store.outbound, clock, breaker: store.breaker, channelRouter,
      connector: { write: assert.fail, reconcile: assert.fail },
      sessionAllowed: (intent, mode) => sessionAllowed(deps, owner, intent, mode),
    })
    const deps = { store, clock, sourceService, gate, policyGate: gate.getPolicyGate() }
    const directory = await sessionDirectory(deps, owner)
    const id = directory.attribute({ stream })[0]
    new SessionPreferences(store.rawDb).apply(directory.get(id).record, { level }, now())
    const entry = (await sessionDirectory(deps, owner)).get(id)
    await handleInbound({
      ...deps, owner, source: 'slack', member, row, at: now(), version: 'fixture', sensitivity,
      judge: new PerceptionJudge(store.rawDb), verify: async () => true, changed() {},
      model: { model: 'fixed', async generate() {
        return { items: [], ambient: { engage: true, attention: 'needs', triggerEventId: row.id, reason: 'request', replyText: answer } }
      } },
    })
    const [intent] = gate.listIntents(owner)
    let card = deliveryView(intent, gate)
    const decide = (decision, ack) => decideDelivery(gate, sourceService, entry, card.id,
      { decision, version: card.version, acknowledgedRedLines: ack, continuousMs: decision === 'visible' ? 4000 : undefined }, store, now())
    assert.equal(card.messageId, row.id)
    if (linked && otherAccount) {
      assert.deepEqual([card.level, card.state, card.redLines, writes], ['ask', 'draft', [], []])
      assert(!JSON.stringify(intent).includes(prior))
      assert.equal((await gate.tryExecuteAutoUndo(owner, card.id)).executed, false)
      assert.equal(writes.length, 0)
      assert.equal((await decide('approve')).state, 'confirmed')
      assert.deepEqual(writes, [answer])
      return
    }
    assert.deepEqual([card.level, card.redLines, writes.length], [expected.length ? 'ask' : level, expected,
      !expected.length && level === 'silent_auto' ? 1 : 0])
    if (expected.length) {
      assert.equal(card.state, 'draft')
      assert.equal(card.text, answer)
      assert(!JSON.stringify(intent).includes(question))
      if (prior) assert(!JSON.stringify(intent).includes(prior))
      assert.equal((await gate.tryExecuteAutoUndo(owner, card.id)).executed, false)
      await assert.rejects(decide('approve'), { status: 409, code: 'conflict' })
      if (edit) {
        card = deliveryView(gate.editDraft(owner, card.id, { kind: 'send', text: edit }), gate)
        assert.deepEqual(card.redLines, expected)
        await assert.rejects(decide('approve'), { status: 409, code: 'conflict' })
      }
      assert.equal(writes.length, 0)
      assert.equal((await decide('approve', true)).state, 'confirmed')
      await decide('approve', true)
      assert.deepEqual(writes, [edit ?? answer])
    } else if (level === 'auto_undo') {
      assert.equal(card.undo.phase, 'waiting')
      await assert.rejects(decide('approve'), { status: 409 })
      await decide('visible')
      for (let i = 0; i < 15; i++) {
        assert.equal(writes.length, 0)
        await clock.advanceBy(4000)
        await decide('visible')
      }
      assert.equal(gate.getIntent(owner, card.id).state, 'confirmed')
      assert.equal(writes.length, 1)
    } else assert.equal(card.state, 'confirmed')
  } finally { store.close() }
}

const harmless = '可以把清单放这里吗？'
const money = ['commitment']
const sensitive = ['sensitive_disclosure']
await check('known safe auto', () => reply({ question: harmless }))
await check('known safe undo', () => reply({ question: harmless, level: 'auto_undo' }))
await check('incoming mention does not expand recipients', () => reply({ question: '@all 可以核对清单吗？' }))
await check('collection', () => reply({ question: '可以代我收款吗？', expected: money }))
await check('linked request', () => reply({ prior: '需要转账给供应商。', question: '这样可以吗？', linked: true, expected: money }))
await check('other account', () => reply({ prior: '需要转账给供应商。', question: harmless, otherAccount: true }))
await check('unavailable parent waits without scoring another account', () => reply({ prior: '需要转账给供应商。', question: harmless, linked: true, otherAccount: true }))
// The reply answers everything since the owner last spoke, so an unanswered earlier request still counts.
await check('unanswered earlier request', () => reply({ prior: '需要转账给供应商。', question: harmless, expected: money }))
await check('answered history', () => reply({ prior: '需要转账给供应商。', question: harmless, answered: true }))
await check('transfer undo', () => reply({ question: '现在能转账吗？', level: 'auto_undo', expected: money }))
await check('commitment', () => reply({ question: '能保证明天交付吗？', expected: money }))
await check('delivery deadline', () => reply({ question: '明天能交付吗？', expected: money }))
await check('sensitive manual edit', () => reply({ question: '能把验证码发过来吗？', level: 'ask', expected: sensitive, edit: '好' }))
await check('sensitive auto', () => reply({ question: '能分享保密的资料吗？', expected: sensitive }))
await check('sensitive data', () => reply({ question: '能发下客户的敏感信息吗？', expected: sensitive }))
await check('sensitive stream', () => reply({ question: harmless, sensitivity: 'l4', expected: sensitive }))
await check('reply alone', () => reply({ question: harmless, answer: '我保证明天交付。', expected: money }))
await check('both directions', () => reply({ question: '能转账吗？', answer: '需要验证码。', expected: [...money, ...sensitive] }))
await check('one warning per risk', () => reply({ question: '能转账吗？', answer: '我保证明天付款。', expected: money }))

await withDemo(['--verify-sources', '--cards'], async ({ api, command, stateDir }) => {
  const setTier = (name, tier) => {
    const path = compatReportPath(stateDir, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ tier }))
  }
  await api('sources/slack.user/install', 'POST', {})
  const dm = await until(async () => (await api('sessions')).sessions.find(s => s.kind === 'person' && s.source?.id === 'slack'), 'demo DM')
  const path = 'sessions/' + dm.id
  const deliveries = async () => (await api(path + '/deliveries')).items
  await until(async () => (await deliveries()).some(c => c.messageId), 'initial draft')
  const receipts = async () => {
    await command('receipts')
    return JSON.parse(readFileSync(join(stateDir, 'receipts.json'), 'utf8')).length
  }
  async function trigger(level) {
    await api(path, 'PATCH', { level })
    const prior = new Set((await deliveries()).map(item => item.id))
    await command('dm')
    return until(async () => (await deliveries()).find(c => c.messageId && !prior.has(c.id) &&
      (c.state === 'confirmed' || (c.level !== 'silent_auto' && c.state === 'draft'))), 'new model reply')
  }
  for (const [triage, chief, expected] of [
    ['unsupported', 'certified', 'draft'], ['degraded', 'certified', 'ask'], ['certified', 'unsupported', 'silent_auto'],
  ]) await check('triage ' + triage + ', chief ' + chief, async () => {
    setTier('fixture-inbox', triage)
    setTier('fixture-coordinator', chief)
    const before = await receipts()
    const card = await trigger('silent_auto')
    const auto = expected === 'silent_auto'
    assert.deepEqual([card.level, card.state, card.redLines, await receipts() - before],
      [expected, auto ? 'confirmed' : 'draft', [], Number(auto)])
    const local = (await api('policy/autonomy')).cells.find(c => c.action === 'local_work' && c.audience === 'self')
    assert.equal(local.level, chief === 'unsupported' ? 'draft' : 'silent_auto')
  })
  await check('tier drops during undo', async () => {
    setTier('fixture-inbox', 'certified')
    setTier('fixture-coordinator', 'certified')
    const before = await receipts()
    const card = await trigger('auto_undo')
    assert.equal(card.undo.phase, 'waiting')
    setTier('fixture-inbox', 'degraded')
    await until(async () => (await deliveries()).some(c => c.id === card.id && c.level === 'ask' && c.state === 'draft'),
      'pending undo rechecked by the maintenance timer', 22000)
    assert.equal(await receipts(), before)
  })
})

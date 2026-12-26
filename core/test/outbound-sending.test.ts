import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { VirtualClock } from '../clock.ts'
import type { Change, Ref } from '../domain.ts'
import { HarnessFacade } from '../harness/facade.ts'
import { HookBus } from '../hooks/bus.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate, type CreateDraftInput } from '../outbound/gate.ts'
import { bindingOf } from '../outbound/intent-policy.ts'
import { type OutboundIntentRecord } from '../outbound/intent-types.ts'
import { PerceptionEngine } from '../perception/engine.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { UNATTENDED_EXPIRATION_MS } from '../policy/gate-rules.ts'
import { sessionAllowed } from '../sessions/authority.ts'
import { deliveryDraft } from '../sessions/delivery.ts'
import { sessionDirectory } from '../sessions/providers.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { Store } from '../storage/store.ts'
import { workPack } from '../../packs/work/index.ts'

/*
 * What decides whether a message may leave in the owner's name. The order of events (undo, stop, crash, a newer message)
 * is in outbound-send-order.test.ts, and the whole way from a source to a send in session-auto-send.test.ts.
 */
const owner = 'owner'
const ref = (kind: string, id: string) => `ref:slack/demo/${kind}/${id}` as Ref
const dm = ref('conversation', 'dm'), peer = ref('participant', 'peer')
const contact = 'contact:' + peer

function desk(t: TestContext, extra: Partial<ConstructorParameters<typeof OutboundGate>[0]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'outbound-sending-'))
  const clock = new VirtualClock('2026-12-24T06:00:00.000Z')
  const hookBus = new HookBus()
  const sent: string[] = []
  const facts: Record<string, string> = { price: '1' }
  const boot = () => {
    const store = new Store(join(dir, 'core.sqlite'))
    const gate: OutboundGate = new OutboundGate({
      store: store.outbound, clock, hookBus, breaker: new AutoSendBreaker(store.rawDb, { autoSendEnabled: true, maxConsecutiveAutoSends: 5 }),
      contextRevProvider: (who, scope) => store.funnel.getContextRev(who, scope),
      knowledgeRevisionProvider: () => ({ claimRevisions: { ...facts }, kbPageShas: {} }),
      connector: {
        async write(_target, op) { sent.push('text' in op ? op.text : ''); return { state: 'confirmed', receipt: ref('message', 'r' + sent.length) } },
        reconcile: async () => ({ state: 'unknown' }),
      },
      // Who reviews an automatic send has tests of its own below.
      requireIndependentReview: false, ...extra,
    })
    let open = true
    const stop = () => { if (open) { open = false; store.close() } }
    t.after(() => { stop(); rmSync(dir, { recursive: true, force: true }) })
    return { store, gate, policy: gate.getPolicyGate()!, stop }
  }
  let drafts = 0
  const draft = (text: string, more: Partial<CreateDraftInput> = {}): CreateDraftInput => ({
    owner, initiatedBy: 'owner', project: 'p', sourceRef: `src/${++drafts}`, target: dm, targetKind: 'dm', op: { kind: 'send', text },
    knowledgeRevisions: [], audience: [peer], grantVersion: 'g1', provenance: [{ kind: 'conversation', ref: dm, sensitivity: 'normal' }],
    ownerHasSentToTarget: true, ...more,
  })
  const automatic = (text: string, more: Partial<CreateDraftInput> = {}) =>
    draft(text, { initiatedBy: 'agent', contactRef: peer, category: 'checkin', ...more })
  const approve = (gate: OutboundGate, row: OutboundIntentRecord, more: object = {}) =>
    gate.approveAndSubmit(owner, row.idempotencyKey, { ...bindingOf(row), ...more })
  return { ...boot(), boot, clock, hookBus, sent, facts, draft, automatic, approve }
}

const refused = (code: string) => (error: unknown) => (error as { code?: string }).code === code

it('an approval covers only the words, facts and people the owner saw', async t => {
  const { gate, store, sent, facts, draft, approve } = desk(t)
  const fresh = () => gate.createDraft(draft('The price is 40.', { claimRevisions: { price: facts.price! }, contextScopeKey: dm }))
  const changes: Record<string, () => object | void> = {
    'the words': () => ({ draftRevision: 2 }),
    'a fact it relies on': () => { facts.price += '1' },
    'the conversation': () => { store.funnel.bumpContextRev(owner, dm, ref('message', 'newer'), 1) },
    'the people it reaches': () => ({ audience: [peer, ref('participant', 'other')] }),
    'the account it goes from': () => ({ grantVersion: 'g2' }),
  }
  for (const [what, change] of Object.entries(changes)) {
    const row = fresh()
    await assert.rejects(async () => approve(gate, row, change() ?? {}), refused('stale_approval'), what)
  }
  assert.deepEqual(sent, [])
  await approve(gate, fresh())
  assert.deepEqual(sent, ['The price is 40.'])
})

it('Stop still holds after a restart', async t => {
  const { gate, stop, boot, sent, draft, approve } = desk(t)
  const row = gate.createDraft(draft('Hello'))
  gate.setStop(owner, true)
  stop()
  const again = boot()
  await assert.rejects(approve(again.gate, row), refused('stopped'))
  assert.deepEqual(sent, [])
  again.gate.setStop(owner, false)
  await approve(again.gate, row)
  assert.deepEqual(sent, ['Hello'])
})

it('money, secrets, strangers, business writes and large audiences wait for the owner at every automatic level', async t => {
  const { gate, policy, sent, automatic, approve } = desk(t)
  const lines: [code: string, text: string, more?: Partial<CreateDraftInput>][] = [
    ['commitment', 'Transferring $1,500 now.'], ['commitment', '定金 ¥5000'], ['commitment', 'That makes 2500 USD'],
    ['sensitive_disclosure', 'My key is sk-proj-aaaaaaaaaaaaaaaaaaaaaaaa'],
    ['sensitive_disclosure', 'As noted', { provenance: [{ kind: 'entity', ref: 'diary', sensitivity: 'l4' }] }],
    ['sensitive_disclosure', 'As noted', { provenance: undefined }],
    ['first_contact', 'Hello', { ownerHasSentToTarget: false }], ['first_contact', 'Hello', { ownerHasSentToTarget: undefined }],
    ['first_contact', 'Hello', { targetKind: undefined }],
    ['business_write', 'Approve the ticket', { actionKind: 'business_write' }],
    ['git_push_or_mr', 'Push the branch', { actionKind: 'git_push_or_mr' }],
    ['large_audience', 'Hello @all'],
    ['large_audience', 'Hello', { audience: Array.from({ length: 100 }, (_, i) => ref('participant', 'p' + i)) }],
    ['large_audience', 'Hello', { ownerTenant: 'demo', audience: [peer, 'ref:slack/elsewhere/participant/x' as Ref] }],
  ]
  for (const level of ['silent_auto', 'auto_undo'] as const) {
    policy.setDial(owner, contact, 'autonomyLevel', level)
    for (const [code, text, more] of lines) {
      const { intent, executed } = await gate.executeAutoSend(automatic(text, more))
      assert.deepEqual([executed, intent.autonomy, intent.redLines.map(hit => hit.code)], [false, 'ask', [code]], `${level}: ${text}`)
      await assert.rejects(approve(gate, intent), refused('conflict'), 'a plain approval does not confirm the warning')
    }
  }
  assert.deepEqual(sent, [])
  policy.setDial(owner, contact, 'autonomyLevel', 'silent_auto')
  for (const text of ['The nightly build passed.', '说明书是 1.4.2 那一版。', 'https://docs.example.com/500']) {
    assert.equal((await gate.executeAutoSend(automatic(text))).executed, true, text)
  }
})

it('words changed on the way out are checked again, and blocked or hidden words never leave', async t => {
  const { gate, policy, hookBus, clock, sent, draft, automatic, approve } = desk(t)
  let words = 'Hello @all'
  hookBus.subscribe('beforeOutboundSubmit', () => ({ text: words }))
  const attempts: Record<string, () => Promise<unknown>> = {
    'approved by the owner': async () => approve(gate, gate.createDraft(draft('Hello')), { acknowledgedRedLines: true }).catch(() => {}),
    'sent silently': async () => {
      policy.setDial(owner, contact, 'autonomyLevel', 'silent_auto')
      await gate.executeAutoSend(automatic('Hello'))
    },
    'sent after the undo time': async () => {
      policy.setDial(owner, contact, 'autonomyLevel', 'auto_undo')
      const { intent } = await gate.executeAutoSend(automatic('Hello'))
      assert.equal(intent.autonomy, 'auto_undo')
      gate.markVisible(owner, intent.idempotencyKey)
      await clock.advanceBy(61_000)
      await gate.tryExecuteAutoUndo(owner, intent.idempotencyKey)
    },
  }
  policy.upsertDisclosureRule({ owner, pattern: 'Bluebird', label: 'project', action: 'hard_block' })
  policy.upsertDisclosureRule({ owner, pattern: 'Redwood', label: 'project', action: 'redact' })
  for (const [how, attempt] of Object.entries(attempts)) {
    for (words of ['Hello @all', 'Bluebird ships today']) {
      await attempt()
      assert.deepEqual(sent, [], `${how}: ${words}`)
    }
    words = 'Redwood ships today'
    await attempt()
    assert.equal(sent.length, 1, how)
    assert.match(sent.pop()!, /^\[REDACTED:project\] ships today/u, how)
  }
})

it('nothing but the owner\'s own setting makes a message go by itself', async t => {
  const { gate, policy, sent, automatic } = desk(t)
  const attempt = async (more: Partial<CreateDraftInput> = {}) => (await gate.executeAutoSend(automatic('Hello', more))).executed
  assert.equal(await attempt({ requestedLevel: 'silent_auto' }), false, 'an agent cannot ask for more than the owner set')
  policy.setDial(owner, contact, 'autonomyLevel', 'silent_auto')
  assert.equal(await attempt({ requestedLevel: 'ask' }), false)
  assert.equal(await attempt({ isChildSession: true }), false, 'a helper')
  assert.equal(await attempt({ memoryTrustTags: ['owner_verified', 'agent_dreamed'] }), false, 'something nobody confirmed')
  policy.setAutonomy(owner, 'reply_1to1', 'known_1to1', 'ask')
  assert.equal(await attempt(), false, 'the owner set direct messages to ask')
  policy.setAutonomy(owner, 'reply_1to1', 'known_1to1', null)
  policy.setDial(owner, contact, 'initiative', 0)
  assert.equal(await attempt(), false, 'initiative is off')
  assert.deepEqual(sent, [])
  policy.setDial(owner, contact, 'initiative', 2)
  assert.equal(await attempt(), true)
})

it('approving never raises a level, refusing three times lowers initiative, and ignoring does neither', async t => {
  const { gate, policy, clock, draft, approve } = desk(t)
  const next = () => gate.createDraft(draft('Hello', { contextScopeKey: contact }))
  const now = () => { const { autonomyLevel, initiative } = policy.resolveDials(owner, [contact]); return [autonomyLevel.value, initiative.value] }
  policy.setDial(owner, contact, 'initiative', 2)
  for (let i = 0; i < 10; i++) { await clock.advanceBy(1000); await approve(gate, next()) }
  assert.deepEqual(now(), ['ask', 2])
  for (let i = 0; i < 3; i++) next()
  await clock.advanceBy(UNATTENDED_EXPIRATION_MS + 1000)
  assert.equal(gate.expireUnattended(owner).length, 3)
  assert.deepEqual(now(), ['ask', 2])
  for (const left of [2, 2, 1]) {
    await clock.advanceBy(1000)
    gate.rejectDraft(owner, next().idempotencyKey)
    assert.deepEqual(now(), ['ask', left])
  }
})

it('stopping one run cancels its own drafts and no others', async t => {
  const { gate, store, sent, draft, approve } = desk(t)
  const engine = new HarnessFacade({ store: store.harness, runCanaryProbeOnSpawn: false })
  const [stopped, other] = ['a', 'b'].map(title => engine.startRun({ owner, title }).run.runId)
  const [first, second, mine] = [stopped, other, undefined].map(runId => gate.createDraft(draft('Hello', { runId })))
  await engine.stopRun(stopped!)
  assert.equal((await approve(gate, first!)).state, 'denied')
  assert.deepEqual(sent, [])
  for (const row of [second!, mine!]) assert.equal((await approve(gate, row)).state, 'confirmed')
})

it('without a sound verdict of the reviewer, or once the matter is finished, nothing goes by itself', async t => {
  const { gate, policy, store, clock, sent, automatic } = desk(t, { requireIndependentReview: undefined })
  policy.setDial(owner, contact, 'autonomyLevel', 'silent_auto')
  const matters = new UnifiedMatterLedger(store.rawDb)
  matters.upsertMatter({ owner, title: 'Done', entityRefs: ['order:done'], status: 'resolved' })
  matters.upsertMatter({ owner, title: 'Open', entityRefs: ['order:open'], status: 'pending_owner' })
  const text = 'The manual is version 2.'
  let seen: string[] = []
  const send = async (more: Partial<CreateDraftInput> = {}) => (await gate.executeAutoSend(automatic(text, {
    scopedFacts: [{ factId: 'manual', scope: 'about_owner', content: text, revision: '1' }], matterId: 'order:open', ...more,
  }))).executed
  assert.equal(await send(), false, 'no reviewer')
  const verdict = (more: object = {}) => gate.setIndependentReviewer({
    async reviewBeforeAutoSend(request) {
      seen = request.scopedFacts.map(fact => fact.factId)
      return { reviewId: request.reviewId, approved: true, effectiveLevel: request.hardFacts.requestedAutoLevel, redlines: [],
        citedRuleIds: [], citedFactIds: ['manual'], citations: [{ itemId: 'manual', quote: text }], explanation: 'ok',
        reviewerModelId: 'fixture', isolatedCleanContext: true, reviewedAtMs: Date.parse('2026-12-24T06:00:00.000Z'), ...more }
    },
  })
  for (const [name, wrong] of Object.entries({
    'about another draft': { reviewId: 'other' }, 'cites what it was not given': { citedFactIds: ['invented'], citations: [{ itemId: 'invented', quote: text }] },
    'quotes words that are not there': { citations: [{ itemId: 'manual', quote: 'version 3' }] }, 'lists a red line': { redlines: ['money_or_financial_order'] },
    'is not readable': { redlines: { code: 'x' } },
  })) {
    verdict(wrong)
    assert.equal(await send(), false, name)
  }
  verdict()
  assert.equal(await send({ matterId: 'order:done' }), false, 'the matter is finished')
  assert.deepEqual(sent, [])

  const at = clock.now().toISOString()
  const { claim } = store.claims.reconcileClaim({ owner, brain: 'work', subjectId: ref('participant', 'other'), predicate: 'note', qualifier: 'deal',
    value: 'A discount', effect: 'changes', trustTag: 'owner_verified', sensitivity: 'normal', occurredAt: at, recordedAt: at, sourceRef: 'e', sourceQuote: 'A discount' })
  assert.equal(await send({ scopedFacts: [
    { factId: claim!.claimId, scope: 'current_session', content: 'A discount', revision: `${claim!.status}:${claim!.tRecordedAt}` },
    { factId: 'manual', scope: 'about_owner', content: text, revision: '1' },
  ] }), true)
  assert.deepEqual(seen, ['manual'], 'what is known about someone else is no reason to tell this person')
})

it('a draft that uses a conversation its readers are not in waits for the owner', async t => {
  const { gate, store, policy, automatic } = desk(t)
  policy.setDial(owner, contact, 'autonomyLevel', 'silent_auto')
  const room = (id: string, members: Ref[]) => {
    const stream = ref('conversation', id)
    store.directory(stream, { ref: stream, kind: 'group', title: id, members }, new Date().toISOString())
    return stream
  }
  const team = room('team', [peer, ref('participant', 'boss')]), leads = room('leads', [ref('participant', 'boss')])
  const from = async (stream: Ref) => (await gate.executeAutoSend(automatic('As agreed.', {
    provenance: [{ kind: 'conversation', ref: stream, sensitivity: 'normal' }] }))).intent.redLines.map(hit => [hit.code, hit.refs])
  for (const stream of [leads, ref('conversation', 'unknown')]) assert.deepEqual(await from(stream), [['sensitive_disclosure', [stream]]])
  assert.deepEqual(await from(team), [])
})

it('an automatic reply in a group needs the full list of its members from the source', async t => {
  const { store, clock, policy } = desk(t)
  store.context.packRegistry.register(workPack)
  const now = clock.now().getTime(), at = clock.now().toISOString()
  const [me, other, asker, group, id] = ['participant/owner', 'participant/other', 'participant/asker', 'conversation/group', 'message/q']
    .map(path => 'ref:feishu/demo/' + path as Ref) as [Ref, Ref, Ref, Ref, Ref]
  store.directory(group, { ref: group, kind: 'group', title: 'Group', members: [me, other, asker] }, at)
  const question: Change = { id, stream: group, author: asker, authorKind: 'human', isSelf: false, kind: 'message.created',
    conversationKind: 'group', occurredAt: at, content: { blocks: [{ type: 'text', spans: [{ type: 'mention', ref: me, label: '@me' }, { type: 'text', text: ' which one?' }] }] } }
  store.transaction(() => store.ingest('feishu', question, group, true, at, me))
  const permitted = async (groupMembers?: Ref[]) => {
    const deps = { store, clock, policyGate: policy, sourceService: {
      installed: () => [], canDeliver: () => true, matchesDelivery: () => true,
      route: async () => ({ sendChannel: 'source.feishu', grantVersion: 'source:1', confirmHead: async () => true, groupMembers }),
    } } as unknown as Parameters<typeof sessionAllowed>[0]
    const find = async () => { const all = await sessionDirectory(deps, owner); return all.get(all.attribute({ stream: group })[0]!)! }
    new SessionPreferences(store.rawDb).apply((await find()).record, { level: 'auto_undo' }, now)
    const entry = await find()
    const draft = await deliveryDraft(store, deps.sourceService as never, entry as never, 'Version 2.', 'r', 'ask', 'inbound')
    const permit = await sessionAllowed(deps, owner, {
      ...draft, idempotencyKey: 'k', project: 'session/' + entry.record.id, sourceRef: JSON.stringify(['inbound', entry.record.id, question.id, 'needs']),
      draftRevision: 1, resendIndex: 0, redLines: [], audienceWarnings: [], state: 'draft', createdAt: now + 100, updatedAt: now + 100,
      approvedAt: null, submittedAt: null, resolvedAt: null, autonomy: 'auto_undo',
      sourceAuto: { sessionLevel: 'auto_undo', inboundMessageId: question.id, inboundAuthorKind: 'human' },
    } as unknown as OutboundIntentRecord, 'auto')
    return !!permit
  }
  assert.equal(await permitted(), false, 'what Core has seen so far may not be everyone')
  assert.equal(await permitted([me, other]), false, 'the list lacks someone who has spoken')
  assert.equal(await permitted([me, other, asker]), true)
})

it('a draft built on a fact that has changed says so and leaves the words to the owner', t => {
  const { gate, store, draft } = desk(t)
  const perception = new PerceptionEngine({ db: store.rawDb, defaultOwner: owner })
  t.after(() => perception.close())
  store.rawDb.prepare(`INSERT INTO situations (situation_id, owner, brain, title, lifecycle, synthesized_context, context_revision, max_sensitivity, first_seen_at, last_activity_at)
    VALUES ('release', ?, 'work', 'Release', 'active', '', 1, 'normal', 1, 2)`).run(owner)
  for (const [i, value] of ['周四 14:00 全量发布', '周五 18:00 灰度发版'].entries()) {
    perception.graph.claims.reconcile({ owner, situationId: 'release', subjectId: 'release', predicate: 'decision', topicKey: 'release.window', value,
      trustTag: 'owner_verified', audienceScope: `group:${dm}`, occurredAtMs: i + 1, recordedAtMs: i + 1, sourceRef: 'm' + i })
  }
  const text = '本周计划周四 14:00 全量发布，请知悉。'
  const row = gate.createDraft(draft(text, { situationId: 'release', contextScopeKey: 'release' }))
  assert.deepEqual([row.driftWarning?.oldValue, row.driftWarning?.newValue], ['周四 14:00 全量发布', '周五 18:00 灰度发版'])
  assert.deepEqual(gate.getIntent(owner, row.idempotencyKey)?.op, { kind: 'send', text })
  assert.equal(gate.createDraft(draft('周五 18:00 灰度发版。', { situationId: 'release' })).driftWarning, undefined)
})

it('a non-source writer rechecks the owner’s contact level and action policy before posting', async t => {
  for (const setting of ['contact', 'action']) {
    let checked = false
    let posted = false
    const { gate, policy, automatic } = desk(t, {
      autoSendConnector: {
        async write(_target, _op, _key, _grant, _audience, canWrite) {
          checked = true
          if (setting === 'contact') policy.setDial(owner, contact, 'autonomyLevel', 'ask')
          else policy.setAutonomy(owner, 'reply_1to1', 'known_1to1', 'ask')
          if (canWrite?.() === false) return { state: 'denied' }
          posted = true
          return { state: 'confirmed', receipt: ref('message', 'posted') }
        },
        reconcile: async () => ({ state: 'unknown' }),
      },
    })
    policy.setDial(owner, contact, 'autonomyLevel', 'silent_auto')
    const { intent } = await gate.executeAutoSend(automatic('The blue one.'))
    assert.equal(checked, true, setting)
    assert.equal(posted, false, setting)
    assert.equal(intent.autonomy, 'ask')
  }
})

it('a second approval cannot settle a send while its channel is still answering', async t => {
  const accepted = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<void>()
  const { gate, policy, automatic, approve } = desk(t, {
    autoSendConnector: {
      async write() {
        accepted.resolve()
        await answer.promise
        return { state: 'confirmed', receipt: ref('message', 'accepted') }
      },
      reconcile: async () => ({ state: 'unknown' }),
    },
  })
  policy.setDial(owner, contact, 'autonomyLevel', 'silent_auto')
  const send = gate.executeAutoSend(automatic('The blue one.'))
  await accepted.promise
  const pending = gate.listIntents(owner)[0]!
  const again = await approve(gate, pending)
  await gate.sweepAutoUndo(owner)
  answer.resolve()
  assert.equal((await send).intent.state, 'confirmed')
  assert.equal(again.state, 'submitted')
})

it('the automatic channel can settle a lost receipt after a restart without sending again', async t => {
  let written = 0
  let connected = false
  const { gate, policy, automatic, stop, boot } = desk(t, {
    autoSendConnector: {
      async write() { written++; return { state: 'unknown' } },
      async reconcile() {
        if (!connected) throw new Error('Offline')
        return { state: 'confirmed', receipt: ref('message', 'received') }
      },
    },
  })
  policy.setDial(owner, contact, 'autonomyLevel', 'silent_auto')
  const { intent } = await gate.executeAutoSend(automatic('The blue one.'))
  assert.equal(intent.state, 'unknown')
  stop()
  const again = boot().gate
  await again.recoverOnStartup(owner)
  connected = true
  await again.sweepAutoUndo(owner)
  assert.equal(again.getIntent(owner, intent.idempotencyKey)?.receipt, ref('message', 'received'))
  assert.equal(written, 1)
})

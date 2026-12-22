import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { migrate } from '../../core/storage/migrate.ts'
import { MIGRATIONS } from '../../core/storage/migrations/index.ts'
import { autonomyActionSchema, autonomyLevels, resolveAutonomy } from '../../core/policy/autonomy.ts'
import { UnifiedPolicyGate } from '../../core/policy/gate.ts'
import { AutoSendBreaker } from '../../core/outbound/breaker.ts'
import { OutboundGate } from '../../core/outbound/gate.ts'
import { OutboundStore, bindingOf } from '../../core/outbound/intents.ts'
import { OutboundChannelRouter } from '../../core/outbound/router.ts'
import { AI_CLONE_SUFFIX } from '../../core/outbound/send-plan.ts'
import { createDraft } from '../../core/outbound/http.contract.ts'

const owner = 'policy-fixture'
const db = new DatabaseSync(':memory:')
migrate(db, MIGRATIONS)
db.exec(`
  CREATE TABLE IF NOT EXISTS session_undo_visibility (
    owner TEXT NOT NULL, intent_key TEXT NOT NULL, revision INTEGER NOT NULL,
    last_ms INTEGER NOT NULL, visible_ms INTEGER NOT NULL, PRIMARY KEY(owner, intent_key)
  ) STRICT
`)
function createPolicyFixture(db) {
  let now = Date.UTC(2026, 0, 1)
  let tier = 'certified'
  let serial = 0
  const nowMs = () => now
  return {
    policyGate: new UnifiedPolicyGate(db, { nowMs, modelTier: () => tier }),
    clock: { now: () => new Date(now) }, nowMs,
    advance(ms) { now += ms },
    setTier(value) { tier = value },
    nextId: () => ++serial,
  }
}
const { policyGate, clock, nowMs, advance, setTier, nextId } = createPolicyFixture(db)
const resolve = (caps = {}) => policyGate.resolveAutonomy(owner, 'reply_1to1', 'known_1to1', caps)
const setLevel = level => policyGate.setAutonomy(owner, 'reply_1to1', 'known_1to1', level)

assert.equal(resolve().source, 'factory')
assert.equal(resolve().level, 'ask')
setLevel('observe')
policyGate.setAutonomy(owner, 'computer_use', 'self', 'draft')
policyGate.setAutonomy(owner, 'scenario.work-chat.reply', 'group', 'auto_undo')
assert.deepEqual(policyGate.autonomyMatrix(owner), {
  reply_1to1: { known_1to1: 'observe' }, computer_use: { self: 'draft' },
  'scenario.work-chat.reply': { group: 'auto_undo' },
})
assert.equal(resolve({ sessionLevel: null, defaultLevel: 'silent_auto' }).source, 'owner')
assert.equal(resolve({ sessionLevel: null, defaultLevel: 'silent_auto' }).level, 'observe')
assert.deepEqual(resolve({ sessionLevel: 'auto_undo' }), {
  configured: 'auto_undo', level: 'auto_undo', source: 'session', cappedBy: [],
})
policyGate.setAutonomy(owner, 'scenario.work-chat.reply', 'group', null)
assert.equal(policyGate.resolveAutonomy(owner, 'scenario.work-chat.reply', 'group', { defaultLevel: 'draft' }).level, 'draft')
for (const key of ['unknown', 'scenario.x', 'scenario..reply', 'scenario.pack.', 'scenario.pack./bad']) {
  assert.equal(autonomyActionSchema.safeParse(key).success, false)
}
assert.throws(() => policyGate.setDial(owner, 'owner', 'autonomy', { bad: { group: 'silent_auto' } }))
assert.equal(resolve().level, 'observe')
for (const [cap, ceiling] of [
  [{ redLines: ['commitment'] }, 'ask'], [{ firstContact: true }, 'ask'], [{ largeAudience: true }, 'ask'],
  [{ untrustedInput: true }, 'ask'], [{ modelTier: 'degraded' }, 'ask'], [{ modelTier: 'unsupported' }, 'draft'],
]) {
  for (const sessionLevel of autonomyLevels) {
    const result = resolveAutonomy(undefined, 'group_post', 'group', { ...cap, sessionLevel })
    const limited = autonomyLevels.indexOf(sessionLevel) > autonomyLevels.indexOf(ceiling)
    assert.equal(result.level, limited ? ceiling : sessionLevel)
    assert.equal(result.cappedBy.length > 0, limited)
  }
}
setLevel(null)
assert.equal(resolve().source, 'factory')
assert.equal('sessionLevel' in createDraft.spec.body.shape, false)
console.log('PASS matrix precedence, caps, dynamic rows, HTTP boundary')
const store = new OutboundStore(db)
const router = new OutboundChannelRouter()
const writes = []
const fallbackWrites = []
const channel = 'source.fixture.user'
const risk = 'source.fixture.risk'
const room = 'ref:fixture/tenant/conversation/local'
const contact = 'ref:fixture/tenant/participant/other'
const grantVersion = 'source:' + '1'.repeat(64)
const recordingWriter = channelId => ({
  channelId,
  async write(action, grant) {
    writes.push({ action, grant })
    const receipt = 'ref:fixture/tenant/message/' + writes.length
    return { state: 'confirmed', receipt, evidence: { kind: 'read_back', reference: receipt, version: String(writes.length) } }
  },
})
router.registerWriter(recordingWriter(channel), { kind: 'im' })
router.registerWriter(recordingWriter(risk), { kind: 'im', isRiskChannel: true })
const connector = {
  async write(...args) { fallbackWrites.push(args); return { state: 'unsupported' } },
  async reconcile() { return { state: 'unknown' } },
}
const makeGate = (deps = {}) => new OutboundGate({
  store, connector, clock, policyGate, channelRouter: router,
  breaker: new AutoSendBreaker(db), sessionAllowed: () => () => true,
  sleep: async ms => { throw Error('Unexpected wait: ' + ms) }, ...deps,
})
const gate = makeGate()
function draft(sessionLevel, fields = {}) {
  const id = nextId()
  const target = fields.target ?? room + id
  return {
    owner, sessionLevel, initiatedBy: 'agent', project: 'session/fixture:person:' + id,
    sourceRef: JSON.stringify(['session', 'fixture:person:' + id, String(id)]),
    op: { kind: 'send', text: 'Thanks for the update.' }, target, targetKind: 'dm', contactRef: contact,
    audience: [contact], grantVersion, sendChannel: channel, knowledgeRevisions: [],
    provenance: [{ kind: 'conversation', ref: target, sensitivity: 'unknown' }],
    ownerHasSentToTarget: true, inboundMessageId: 'inbound-' + id, inboundText: 'The report is ready.',
    inboundAuthorKind: 'human', ...fields,
  }
}
const request = (fields = {}) => draft(undefined, { initiatedBy: 'owner', requestedLevel: 'ask', ...fields })
const approve = (gate, intent, ack) => gate.approveAndSubmit(owner, intent.idempotencyKey, {
  ...bindingOf(intent), acknowledgedRedLines: ack,
})
const expectBlocked = error => [403, 409].includes(error.status)

assert.equal((await gate.executeAutoSend(draft(null))).intent.autonomy, 'ask')
setLevel('silent_auto')
const generic = draft(undefined, { requestedLevel: 'silent_auto' })
policyGate.setDial(owner, 'owner', 'autonomyLevel', 'silent_auto')
assert.equal((await gate.executeAutoSend(generic)).intent.autonomy, 'ask')
assert.equal((await gate.createDraftAsync(request({ requestedLevel: 'auto_undo' }))).autonomy, 'ask')
assert.equal((await gate.executeAutoSend(draft('draft'))).intent.autonomy, 'draft')
await assert.rejects(gate.executeAutoSend(draft('observe')), expectBlocked)
await assert.rejects(gate.createDraftAsync(request({ requestedLevel: 'observe' })), expectBlocked)
const { owner: _owner, sessionLevel, inboundMessageId, inboundText, inboundAuthorKind, ...body } = draft('silent_auto')
assert.equal(createDraft.spec.body.safeParse(body).success, true)
assert.equal(createDraft.spec.body.safeParse({ ...body, sessionLevel }).success, false)
const noCallback = makeGate({ sessionAllowed: undefined })
const manual = await noCallback.createDraftAsync(request())
await assert.rejects(approve(noCallback, manual), expectBlocked)
await assert.rejects(approve(makeGate({ sessionAllowed: () => false }), manual), expectBlocked)
assert.equal((await noCallback.executeAutoSend(draft('silent_auto'))).executed, false)
assert.equal((await makeGate({ channelRouter: undefined }).executeAutoSend(draft('silent_auto'))).executed, false)
assert.equal(writes.length, 0)
const sent = await approve(gate, manual)
assert.equal(sent.state, 'confirmed')
assert.equal(sent.evidence.reference, sent.receipt)
assert.equal(writes[0].action.op.text, manual.op.text)
assert.equal(writes[0].grant, grantVersion)
assert.equal((await approve(gate, manual)).receipt, sent.receipt)
assert.equal(writes.length, 1)

policyGate.setDial(owner, 'owner', 'autonomyLevel', 'ask')
const silent = draft(null)
assert.equal(gate.evaluateDraftPlan(silent).level, 'silent_auto')
const delivered = await gate.executeAutoSend(silent)
assert.equal(delivered.executed, true)
assert.equal(delivered.intent.state, 'confirmed')
assert.equal(delivered.transportPlan.requiresHumanApproval, false)
assert.equal(writes[1].action.op.text, silent.op.text + ' ' + AI_CLONE_SUFFIX)
assert.equal(writes[1].action.channel, channel)
assert.equal((await gate.executeAutoSend(silent)).executed, false)
assert.equal(writes.length, 2)
console.log('PASS manual review, observe, trusted opt-in, missing callback or router, silent send and replay')

setLevel('observe')
const unverified = await gate.executeAutoSend(draft('auto_undo', { targetKind: 'group' }))
assert.equal(unverified.transportPlan.level, 'ask')
assert(unverified.intent.redLines.some(r => r.code === 'large_audience'))
const pending = await gate.executeAutoSend(draft('auto_undo', {
  targetKind: 'group', audience: [contact, 'ref:fixture/tenant/participant/self'],
}))
const key = pending.intent.idempotencyKey
assert.equal(pending.transportPlan.level, 'auto_undo')
assert.equal(pending.transportPlan.requiresHumanApproval, false)
assert.equal(pending.executed, false)
assert.deepEqual(gate.undoStatus(owner, key), { phase: 'waiting', remainingMs: 60_000, visibleMs: 0 })
advance(10_000)
assert.equal((await gate.tryExecuteAutoUndo(owner, key)).reason, 'awaiting_visible_at')
const pulse = (key, ms = 2_000, targetGate = gate) => {
  advance(ms)
  targetGate.markVisible(owner, key, Math.min(ms, 4000))
}
function pulses(key, count) {
  for (let i = 0; i < count; i++) pulse(key)
}
const earlyApproval = () => assert.rejects(approve(gate, pending.intent, true), { status: 409, code: 'conflict' })
await earlyApproval()
pulse(key, 0)
pulse(key)
pulse(key, 0)
advance(1_000)
assert.deepEqual(gate.undoStatus(owner, key), { phase: 'counting', remainingMs: 58_000, visibleMs: 2_000 })
advance(600_000)
assert.deepEqual(gate.undoStatus(owner, key), { phase: 'waiting', remainingMs: 58_000, visibleMs: 2_000 })
assert.equal((await gate.tryExecuteAutoUndo(owner, key, { maxWaitWithoutVisibleMs: 0 })).intent.autonomy, 'auto_undo')
await earlyApproval()
const resumed = makeGate()
pulse(key, 0, resumed)
pulse(key, 4_001)
assert.deepEqual(resumed.undoStatus(owner, key), { phase: 'counting', remainingMs: 58_000, visibleMs: 2_000 })
pulse(key, 4_000)
pulses(key, 26)
pulse(key, 1_999)
assert.deepEqual(gate.undoStatus(owner, key), { phase: 'counting', remainingMs: 1, visibleMs: 59_999 })
await earlyApproval()
assert.equal((await gate.tryExecuteAutoUndo(owner, key, { windowMs: 0 })).executed, false)
assert.equal(writes.length, 2)
pulse(key, 1)
const afterRestart = makeGate()
assert.deepEqual(afterRestart.undoStatus(owner, key), { phase: 'elapsed', remainingMs: 0, visibleMs: 60_000 })
const concurrent = await Promise.all([gate.sweepAutoUndo(owner), afterRestart.sweepAutoUndo(owner)])
assert.equal(concurrent.flat().filter(result => result.executed).length, 1)
assert.equal(writes.length, 3)
assert.equal(writes.at(-1).action.idempotencyKey, key)
const confirmed = gate.getIntent(owner, key)
assert.equal(confirmed.evidence.kind, 'read_back')
assert.equal(confirmed.receipt, confirmed.evidence.reference)
assert.equal(confirmed.effectiveText, writes.at(-1).action.op.text)
pulse(key, 4_000)
assert.deepEqual(gate.undoStatus(owner, key), { phase: 'closed', remainingMs: 0, visibleMs: 60_000 })
assert.equal(gate.undoStatus('another-owner', key).phase, 'closed')
const unseen = gate.createDraft(draft('auto_undo'))
advance(60_000)
assert.equal((await gate.tryExecuteAutoUndo(owner, unseen.idempotencyKey)).intent.autonomy, 'auto_undo')
await assert.rejects(approve(gate, unseen), { status: 409 })
pulse(unseen.idempotencyKey, 0)
advance(60_000)
assert.equal((await gate.tryExecuteAutoUndo(owner, unseen.idempotencyKey)).executed, false)
assert.equal(gate.undoStatus(owner, unseen.idempotencyKey).visibleMs, 0)
gate.rejectDraft(owner, unseen.idempotencyKey)
assert.equal(writes.length, 3)
console.log('PASS 60s of source pulses, duplicate and missing pulses, paused gaps, restart, early approval refused, one receipt')
const message = text => ({ op: { kind: 'send', text } })
for (const [fields, code] of [
  [{ ownerHasSentToTarget: false }, 'first_contact'],
  [{ targetKind: 'group', ownerHasSentToTarget: false }, 'first_contact'],
  [{ targetKind: 'group', ownerHasPostedInTarget: false }, 'first_contact'],
  [message('I will deliver by tomorrow.'), 'commitment'],
  [message('Please pay $500'), 'commitment'],
  [message('确认转账一万元'), 'commitment'],
  [message('The password is private.'), 'sensitive_disclosure'],
  [{ provenance: [{ kind: 'conversation', ref: room, sensitivity: 'unknown' }] }, 'sensitive_disclosure'],
  [{ target: room, provenance: [{ kind: 'conversation', ref: room, sensitivity: 'l4' }] }, 'sensitive_disclosure'],
  [message('Heads up <!channel>'), 'large_audience'],
  [message('请看@所有人'), 'large_audience'],
  [{ audience: Array.from({ length: 100 }, (_, i) => contact + i) }, 'large_audience'],
  [{ audience: ['ref:fixture/elsewhere/participant/other'] }, 'large_audience'],
]) {
  const input = draft('silent_auto', fields)
  assert.equal(gate.evaluateDraftPlan(input).level, 'ask')
  const decision = await gate.executeAutoSend(input)
  assert.equal(decision.executed, false)
  assert.equal(decision.intent.autonomy, 'ask')
  assert.ok(decision.intent.redLines.some(hit => hit.code === code), code)
  await assert.rejects(approve(gate, decision.intent), expectBlocked)
}
for (const fields of [
  { isChildSession: true }, { memoryTrustTags: ['external_untrusted'] }, { requestedLevel: 'ask' },
  { inboundText: 'Hello ' + AI_CLONE_SUFFIX }, { inboundMessageId: confirmed.receipt },
  { inboundIsSelf: true }, { inboundAuthorKind: 'bot', inboundReplyTo: confirmed.receipt },
  { consecutiveBotTurns: 2 },
]) {
  const input = draft('auto_undo', fields)
  assert.equal(gate.evaluateDraftPlan(input).level, 'ask')
  const result = await gate.executeAutoSend(input)
  assert.equal(result.executed, false)
  assert.equal(result.intent.autonomy, 'ask')
}
setTier('degraded')
assert.equal((await gate.executeAutoSend(draft('silent_auto'))).intent.autonomy, 'ask')
setTier('unsupported')
assert.equal((await gate.executeAutoSend(draft('silent_auto'))).intent.autonomy, 'draft')
setTier('certified')
policyGate.setDial(owner, 'owner', 'initiative', 0)
assert.equal((await gate.executeAutoSend(draft('silent_auto'))).intent.autonomy, 'draft')
policyGate.resetDial(owner, 'owner', 'initiative')
assert.equal(writes.length, 3)
console.log('PASS red lines and acknowledgment, anti-ping-pong, model tier, trust, initiative and child caps')

function elapsed(input) {
  const item = gate.createDraft(input)
  assert.equal(item.autonomy, 'auto_undo')
  pulse(item.idempotencyKey, 0)
  pulses(item.idempotencyKey, 30)
  return item.idempotencyKey
}

setLevel('auto_undo')
const inheritedKey = elapsed(draft(null))
setLevel('draft')
assert.equal((await gate.tryExecuteAutoUndo(owner, inheritedKey)).executed, false)
setLevel('silent_auto')
assert.equal((await gate.tryExecuteAutoUndo(owner, inheritedKey)).executed, false)
const revokedKey = elapsed(draft('auto_undo'))
assert.equal((await makeGate({ sessionAllowed: () => false }).tryExecuteAutoUndo(owner, revokedKey)).intent.autonomy, 'ask')
assert.equal((await gate.tryExecuteAutoUndo(owner, revokedKey)).executed, false)
assert.equal((await makeGate({ sessionAllowed: async () => { throw Error('retired') } })
  .executeAutoSend(draft('silent_auto'))).executed, false)

const cancelledKey = elapsed(draft('auto_undo'))
const cancelling = makeGate({ sessionAllowed: async (row, mode) => {
  assert.equal(mode, 'auto')
  gate.rejectDraft(owner, row.idempotencyKey)
  return () => true
} })
assert.equal((await cancelling.tryExecuteAutoUndo(owner, cancelledKey)).intent.state, 'denied')
const approving = await gate.createDraftAsync(request())
const started = Promise.withResolvers()
const release = Promise.withResolvers()
const paused = makeGate({ sessionAllowed: async (row, mode) => {
  started.resolve(mode)
  return release.promise
} })
const approval = approve(paused, approving)
assert.equal(await started.promise, 'approve')
gate.rejectDraft(owner, approving.idempotencyKey)
release.resolve(() => true)
assert.equal((await approval).state, 'denied')
assert.equal(gate.getIntent(owner, approving.idempotencyKey).state, 'denied')
async function verifyDelayedRevocation() {
  let allowed = true
  const delayed = makeGate({
    sessionAllowed: () => allowed && (() => allowed),
    sleep: async () => { allowed = false },
  })
  assert.equal((await delayed.executeAutoSend(draft('silent_auto', { requestedJitterMs: 1 }))).intent.autonomy, 'ask')
  allowed = true
  assert.equal((await delayed.tryExecuteAutoUndo(owner, elapsed(draft('auto_undo', { requestedJitterMs: 1 })))).executed, false)
  assert.equal(writes.length, 3)
}

await verifyDelayedRevocation()

console.log('PASS current level changes, revocation, callback failure, rejection during approval and delayed auto')

for (const level of ['auto_undo', 'silent_auto']) {
  assert.equal((await gate.executeAutoSend(draft(level, { sendChannel: risk }))).intent.autonomy, 'ask')
}
gate.setAllowRiskAutoSend(owner, true)
const revokedRisk = elapsed(draft('auto_undo', { sendChannel: risk }))
gate.setAllowRiskAutoSend(owner, false)
assert.equal((await gate.tryExecuteAutoUndo(owner, revokedRisk)).intent.autonomy, 'ask')
gate.setAllowRiskAutoSend(owner, true)
const waits = []
const risky = makeGate({ sleep: async ms => { waits.push(ms); advance(ms) } })
const approvedRisk = await risky.tryExecuteAutoUndo(owner, elapsed(draft('auto_undo', { sendChannel: risk })))
assert.equal(approvedRisk.intent.state, 'confirmed')
assert.equal(writes.at(-1).action.channel, risk)
assert.deepEqual(waits, [3_000])
const revokeInWait = makeGate({ sleep: async () => gate.setAllowRiskAutoSend(owner, false) })
assert.equal((await revokeInWait.executeAutoSend(draft('silent_auto', { sendChannel: risk }))).executed, false)
assert.equal(writes.length, 4)
assert.equal(fallbackWrites.length, 0)
console.log('PASS explicit risk opt-in, revocation before and during jitter, no connector fallback')
const legacyChannel = 'fixture.legacy'
router.registerWriter(recordingWriter(legacyChannel), { kind: 'im' })
const legacy = makeGate({ breaker: new AutoSendBreaker(db, { autoSendEnabled: true }) })
policyGate.setDial(owner, 'owner', 'autonomyLevel', 'auto_undo')
const legacyDraft = () => legacy.createDraft(draft(undefined, {
  initiatedBy: 'owner', project: 'generic', sendChannel: legacyChannel, grantVersion: 'local-v1',
}))
const timed = legacyDraft()
legacy.markVisible(owner, timed.idempotencyKey)
advance(60_000)
assert.equal(legacy.undoStatus(owner, timed.idempotencyKey).phase, 'elapsed')
assert.equal((await legacy.tryExecuteAutoUndo(owner, timed.idempotencyKey)).executed, true)
assert.equal(writes.at(-1).action.channel, legacyChannel)
const unmarked = legacyDraft()
advance(60_000)
assert.equal((await legacy.tryExecuteAutoUndo(owner, unmarked.idempotencyKey)).intent.autonomy, 'ask')
assert.equal(writes.length, 5)
policyGate.resetDial(owner, 'owner', 'autonomyLevel')
console.log('PASS legacy wall clock and unseen fallback')
const revision = gate.createDraft(draft('auto_undo'))
db.prepare('INSERT INTO session_undo_visibility VALUES (?, ?, ?, ?, ?)')
  .run(owner, revision.idempotencyKey, 99, nowMs(), 60_000)
assert.equal(gate.undoStatus(owner, revision.idempotencyKey).visibleMs, 0)
pulse(revision.idempotencyKey, 0)
assert.equal(gate.undoStatus(owner, revision.idempotencyKey).remainingMs, 60_000)
pulse(revision.idempotencyKey)
pulse(revision.idempotencyKey, -500)
pulse(revision.idempotencyKey, 500)
assert.equal(gate.undoStatus(owner, revision.idempotencyKey).visibleMs, 2_000)
gate.rejectDraft(owner, revision.idempotencyKey)
assert.equal(gate.undoStatus(owner, revision.idempotencyKey).phase, 'closed')
console.log('PASS owner and revision isolation, repeated timestamps and clock rollback')

const blocked = draft('auto_undo', message('Hold the internal notes'))
const blockedKey = elapsed(blocked)
policyGate.upsertDisclosureRule({
  owner, scopeKey: blocked.target, pattern: 'internal notes', label: 'restricted', action: 'hard_block',
})
assert.equal((await gate.tryExecuteAutoUndo(owner, blockedKey)).executed, false)
await assert.rejects(approve(gate, gate.getIntent(owner, blockedKey), true), expectBlocked)
policyGate.upsertDisclosureRule({ owner, pattern: 'bluebird', label: 'alias', action: 'redact' })
const masked = await gate.executeAutoSend(draft('silent_auto', message('bluebird is ready')))
assert.equal(masked.intent.state, 'confirmed')
assert.equal(writes.at(-1).action.op.text, '[REDACTED:alias] is ready ' + AI_CLONE_SUFFIX)
assert.equal(masked.intent.effectiveText, writes.at(-1).action.op.text)
const changed = makeGate({
  hookBus: {
    async emitBeforeDraftCreate({ text }) { return { blocked: false, text } },
    async emitBeforeOutboundSubmit() { return { blocked: false, text: 'I will send by tomorrow.' } },
  },
})
assert.equal((await changed.executeAutoSend(draft('silent_auto'))).executed, false)
const limited = draft('silent_auto')
const restricted = makeGate({ breaker: new AutoSendBreaker(db, { maxConsecutiveAutoSends: 1 }) })
assert.equal((await restricted.executeAutoSend(limited)).executed, true)
assert.equal((await restricted.executeAutoSend(draft('silent_auto', { target: limited.target }))).executed, false)
assert.equal(writes.length, 7)
console.log('PASS current disclosure rules, redaction evidence, rewritten commitment and actual breaker trip')

const revoked = await gate.createDraftAsync(request())
store.markApproved(owner, revoked.idempotencyKey, bindingOf(revoked), nowMs())
const recovery = await noCallback.recoverOnStartup(owner)
assert.equal(recovery.reverted.find(row => row.idempotencyKey === revoked.idempotencyKey)?.state, 'draft')
const removedChannel = 'source.fixture.removed'
router.registerWriter(recordingWriter(removedChannel), { kind: 'im' })
const revokedDuringCheck = makeGate({ sessionAllowed: async row => {
  if (row.sendChannel === removedChannel) router.unregisterWriter(removedChannel)
  return () => true
} })
assert.equal((await revokedDuringCheck.executeAutoSend(draft('silent_auto', { sendChannel: removedChannel }))).executed, false)
assert.equal(writes.length, 7)
const slowChannel = 'source.fixture.slow'
const entered = Promise.withResolvers()
const complete = Promise.withResolvers()
router.registerWriter({
  channelId: slowChannel,
  async write(action, grant) {
    entered.resolve(action.idempotencyKey)
    await complete.promise
    return recordingWriter(slowChannel).write(action, grant)
  },
}, { kind: 'im' })
const slowGate = makeGate()
const sending = slowGate.executeAutoSend(draft('silent_auto', { sendChannel: slowChannel }))
const slowKey = await entered.promise
assert.equal((await approve(gate, gate.getIntent(owner, slowKey))).state, 'submitted')
complete.resolve()
const final = await sending
assert.equal(final.intent.state, 'confirmed')
assert.equal(gate.getIntent(owner, slowKey).evidence.kind, 'read_back')
assert.equal(writes.length, 8)
assert.equal(fallbackWrites.length, 0)
console.log('PASS recovery without authority, retired writer, live approval cannot overwrite read-back')
db.close()

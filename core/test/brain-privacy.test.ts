import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import type { Ref } from '../domain.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import type { UpsertMatterInput } from '../personal/matters-types.ts'
import { buildAutoScopedFacts } from '../reading/twin.ts'
import { Store } from '../storage/store.ts'
import { bootAcpDaemon, OWNER, script, type StubStep } from './acp-daemon-fixture.ts'
import { bootBrain } from './brain-daemon-fixture.ts'

type Core = Awaited<ReturnType<typeof bootAcpDaemon>>
const savePage = (core: Pick<Core, 'daemon'>, brain: 'work' | 'private', slug: string, compiledTruth: string) =>
  core.daemon.dualBrain()!.writePage({ brain, slug, title: 'Page', compiledTruth, trustTag: 'owner_verified' })

it('an agent chief never sees the owner\'s private notes, by any tool or in its prompt, though the owner finds them', async (t) => {
  const core = await bootAcpDaemon(t)
  await savePage(core, 'private', 'notes/pay', 'Compensation target: Zanzibar level.')
  await savePage(core, 'work', 'notes/team', 'The compensation review is in June, says Okapi.')
  const saved = await core.api('POST', '/api/memory', { section: 'fact', project: 'personal', key: 'compensation_salary', value: 'Salary Quetzal' })
  assert.equal(saved.body.record?.brain, 'private', JSON.stringify(saved.body))
  for (const [scopeKey, ruleText] of [['private:household', 'Use our nickname Xylophone'], ['global', 'Call the launch Marmot']]) {
    core.daemon.evolutionService()!.applyExplicitRule({ owner: OWNER, scopeKey: scopeKey!, sourceKind: 'preference', ruleText: ruleText! })
  }
  const owners = JSON.stringify((await core.api('GET', '/api/memory/search?q=compensation+salary+level')).body)
  assert.match(owners, /Zanzibar/u)
  assert.match(owners, /Quetzal/u)

  const call = (name: string, args: Record<string, unknown>): StubStep => ({ op: 'call', name, args })
  const probes = [
    call('memory_search', { query: 'compensation salary level' }), call('query_kb', { query: 'compensation salary level' }),
    call('memory_read', { brain: 'private', slug: 'notes/pay' }), call('memory_grep', { pattern: 'compensation' }), call('manage_memory', { action: 'list' }),
  ]
  const asked = await core.ask(`What is planned for compensation? ${script(...probes, { op: 'reply', text: 'Done.' })}`)
  assert.equal(asked.status, 200, JSON.stringify(asked.body))
  const log = core.log().filter(entry => entry.prompt || entry.call)
  assert.equal(log.filter(entry => entry.call).length, probes.length)
  assert.match(JSON.stringify(log), /Okapi/u)
  assert.match(JSON.stringify(log), /Marmot/u)
  assert.doesNotMatch(JSON.stringify(log), /Zanzibar|Quetzal|Xylophone/u)
})

const OPEN = 'ref:chat.test/t/conversation/open', SECRET = 'ref:chat.test/t/conversation/secret'
/** What a chief and an assistant in the cloud are given about these open matters, beside one they may see. */
async function givenMatters(t: TestContext, matters: Omit<UpsertMatterInput, 'owner'>[], prepare: (core: Core) => unknown = () => {}) {
  const core = await bootAcpDaemon(t, { config: { knowledge: { defaultSensitivity: 'normal', streamSensitivity: { [SECRET]: 'l4' } } } as never })
  const ledger = new UnifiedMatterLedger(core.daemon.memoryRouter()!.db)
  for (const matter of [{ title: 'Marmot launch', sessionIds: [OPEN] }, ...matters]) ledger.upsertMatter({ owner: OWNER, ...matter })
  await prepare(core)
  await core.ask(`What is open? ${script({ op: 'call', name: 'list_matters' }, { op: 'reply', text: 'Done.' })}`)
  const chief = JSON.stringify(core.log().filter(entry => entry.prompt || entry.call))
  const { promptText } = await core.daemon.memoryRouter()!.assemblePromptContext({ owner: OWNER, query: 'What is open?', caller: 'external', maxSensitivity: 'normal' })
  assert.match(chief, /Marmot/u)
  assert.match(JSON.stringify(core.log().filter(entry => entry.call)), /Marmot/u)
  return { chief, assistant: promptText }
}
const SURGERY = 'Book the Okonkwo surgery'

it('an agent in the cloud is not given a to-do from the owner\'s own life', async (t) => {
  const { chief, assistant } = await givenMatters(t, [{ title: SURGERY, category: 'life', entityRefs: ['calendar:1'] }])
  assert.doesNotMatch(chief + assistant, /Okonkwo/u)
})

it('an agent in the cloud is not given a to-do that quotes a private conversation', async (t) => {
  const { chief, assistant } = await givenMatters(t, [{ title: SURGERY, sessionIds: [OPEN], evidence: [{ sourceId: 'chat.test', ref: 'ref:chat.test/t/message/1', observedAtMs: 1 }] }],
    core => core.daemon.memoryRouter()!.db.prepare(`INSERT INTO events VALUES ('ref:chat.test/t/message/1', ?, 'message.created', '{}', 'Hi', '2026-12-24', '2026-12-24')`).run(SECRET))
  assert.doesNotMatch(chief + assistant, /Okonkwo/u)
})

it('an agent in the cloud is not given a to-do from a source kept on this Mac', async (t) => {
  const { chief, assistant } = await givenMatters(t, [{ title: SURGERY, sourceIds: ['invoices'], entityRefs: ['ref:mail.test/t/entity/1'] }],
    core => core.daemon.memoryRouter()!.db.prepare(`INSERT INTO declared_sources(owner, source_id, origin, transport, local_only, declaration_json, created_at_ms, updated_at_ms)
      VALUES (?, 'mail.test', 'builtin', 'builtin_connector', 1, '{"platform":"mail.test"}', 0, 0)`).run(OWNER))
  assert.doesNotMatch(chief + assistant, /Okonkwo/u)
})

/** Everything the nightly run showed the agent that reads for it, which is a program in the cloud. */
async function shownAtNight(t: TestContext, prepare: (brain: Awaited<ReturnType<typeof bootBrain>>) => unknown) {
  const brain = await bootBrain(t, call => call.purpose === 'learn_facts' ? { facts: [] } : { deltas: [] })
  brain.connectReader()
  await savePage(brain, 'work', 'ops/updates', 'Status updates go out on Mondays.')
  await prepare(brain)
  await brain.runNightly()
  const shown = JSON.stringify(brain.calls)
  assert.match(shown, /Mondays/u)
  return shown
}

it('the nightly run never shows an agent in the cloud what it learned in private', async (t) => {
  const shown = await shownAtNight(t, brain => brain.store.claims.recordLearningSignal({
    signalId: 'said', owner: brain.owner, kind: 'verbal_correction', brain: 'private', sensitivity: 'l4', scopeKey: 'tone',
    createdAt: brain.clock.now().toISOString(), payload: { message: 'Never mention the Okonkwo dinner', target: 'style' },
  }))
  assert.doesNotMatch(shown, /Okonkwo/u)
})

it('the nightly run never shows an agent in the cloud what the owner wrote privately about themselves', async (t) => {
  const shown = await shownAtNight(t, async (brain) => {
    const { record } = await brain.api('/api/memory', { body: { section: 'user', project: 'global', key: 'clinic', value: 'Sees Dr. Lima monthly.', reason: 'owner_mac' } })
    assert.equal(record.brain, 'private')
  })
  assert.doesNotMatch(shown, /Lima/u, 'a private note left the Mac')
})

it('what the owner wrote about themselves in a version without brains is not copied to the page agents read', async (t) => {
  const shown = await shownAtNight(t, brain => brain.store.rawDb.prepare(`INSERT INTO owner_memory(id, owner, section, project, key, value, revision, status, source_ref, updated_at)
    VALUES ('old', ?, 'user', 'global', 'focus', 'Recovering from the Lima surgery', 1, 'active', 'owner:local', 1)`).run(brain.owner))
  assert.doesNotMatch(shown, /Lima/u)
})

/** A session of an agent on this Mac that has read the private brain. */
function privateSession({ store, owner }: Awaited<ReturnType<typeof bootBrain>>) {
  const { runId } = store.harness.createRun({ owner, title: 'Chief' })
  return store.harness.createSession({
    runId, role: 'chief', runtimeId: 'internal', cwd: '/', sandboxTier: 'seatbelt_ro', bootEpoch: 'boot', state: 'waiting', taintTags: ['l4', 'kb:private'],
  }).sessionId
}

it('the nightly run never shows an agent in the cloud the work of a session that read the private brain', async (t) => {
  const shown = await shownAtNight(t, brain => brain.store.claims.recordLearningSignal({
    owner: brain.owner, kind: 'harness_trajectory', brain: 'work', createdAt: brain.clock.now().toISOString(),
    payload: { sessionId: privateSession(brain), goal: 'Plan around the Okonkwo surgery', outcome: 'success', completed: true },
  }))
  assert.doesNotMatch(shown, /Okonkwo/u)
})

it('the nightly run never shows an agent in the cloud what the owner asked in a private session', async (t) => {
  const shown = await shownAtNight(t, brain => brain.store.harness.upsertDurableRequest({
    owner: brain.owner, scope: 'chief_ask', requestId: 'asked', status: 'completed', sessionId: privateSession(brain), mainQuestion: 'When is my Okonkwo surgery?',
  }))
  assert.doesNotMatch(shown, /Okonkwo/u)
})

it('the nightly run never shows an agent in the cloud a to-do from a source kept on this Mac', async (t) => {
  const shown = await shownAtNight(t, async (brain) => {
    await brain.connectConversation()
    await brain.api('/api/sources/feishu.test/policy', { method: 'PATCH', body: { localOnly: true } })
    // What a source holds the owner to names the issue, not a conversation.
    new UnifiedMatterLedger(brain.store.rawDb).upsertMatter({
      owner: brain.owner, title: 'Pay the Okonkwo invoice', sourceIds: ['invoices'], entityRefs: [brain.conversation.room.replace('/conversation/', '/entity/')],
    })
  })
  assert.doesNotMatch(shown, /Okonkwo/u)
})

it('the nightly run never shows an agent in the cloud a to-do from the owner\'s own life', async (t) => {
  const shown = await shownAtNight(t, brain => new UnifiedMatterLedger(brain.store.rawDb).upsertMatter({ owner: brain.owner, title: 'Book the Okonkwo surgery', category: 'life' }))
  assert.doesNotMatch(shown, /Okonkwo/u)
})

it('the run at the end of a session never shows the model what came from a conversation kept on this Mac', async (t) => {
  const brain = await bootBrain(t, () => ({}))
  await brain.connectConversation()
  await brain.api('/api/sources/feishu.test/policy', { method: 'PATCH', body: { localOnly: true } })
  const eventId = brain.conversation.say('peer', 'Hello')
  await brain.eventually(() => !!brain.store.rawDb.prepare('SELECT 1 FROM events WHERE id = ?').get(eventId), 'the message')
  for (const payload of [{ message: 'Never mention the Okonkwo dinner', eventId }, { message: 'Write in short lines' }]) {
    brain.store.claims.recordLearningSignal({ owner: brain.owner, kind: 'verbal_correction', brain: 'work', scopeKey: 'tone', createdAt: brain.clock.now().toISOString(), payload })
  }
  let shown = ''
  await brain.daemon.dreamEngine()!.runDream({ owner: brain.owner, triggerKind: 'session_end', brain: 'work', modelPort: {
    model: 'cloud', async turn(request) { shown = JSON.stringify(request); return { text: '{"deltas":[]}', model: 'cloud', toolCalls: [], latencyMs: 1, usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 } } },
  } })
  assert.match(shown, /short lines/u)
  assert.doesNotMatch(shown, /Okonkwo/u)
})

it('a key cannot be saved in the brain agents read', async (t) => {
  const core = await bootAcpDaemon(t)
  const key = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456'
  await assert.rejects(savePage(core, 'work', 'notes/deploy', `Use the token ${key} for production.`))
  const found = await core.api('GET', '/api/memory/search?q=token+production')
  assert.doesNotMatch(JSON.stringify(found.body.sections), /sk-proj/u)
  await savePage(core, 'work', 'notes/deploy', 'Use the token from the keychain for production.')
})

it('a link placed among the pages does not let the brain read a file outside it', async (t) => {
  const core = await bootAcpDaemon(t)
  const outside = join(core.root, 'outside.md'), pages = join(core.state, 'brains', 'work-brain', 'pages')
  writeFileSync(outside, '# Outside\n\nPrivate file on this Mac.')
  mkdirSync(pages, { recursive: true })
  symlinkSync(outside, join(pages, 'escape.md'))
  const read = await core.api('GET', '/api/memory/pages/work/pages/escape')
  assert.notEqual(read.status, 200)
  assert.doesNotMatch(JSON.stringify(read.body), /Private file/u)
})

it('a fact noted about a person is not assumed to be known to them when a reply goes out by itself', (t) => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const ref = (kind: string, id: string) => `ref:feishu/acme/${kind}/${id}` as Ref
  const at = Date.parse('2026-12-24T07:00:00.000Z'), alice = ref('participant', 'alice')
  const learn = (value: string, sourceRef: string) => store.claims.reconcileClaim({
    owner: 'me', brain: 'work', subjectId: alice, predicate: 'role', qualifier: value, value, trustTag: 'agent_consolidated', sensitivity: 'normal',
    occurredAt: new Date(at).toISOString(), recordedAt: new Date(at).toISOString(), sourceRef, sourceQuote: value,
  })
  const own = ref('message', 'hers'), direct = ref('conversation', 'dm')
  store.ingest('feishu', { id: own, stream: direct, author: alice, authorKind: 'human', isSelf: false, kind: 'message.created', occurredAt: new Date(at).toISOString(),
    content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: 'Okapi' }] }] } }, direct, true, new Date(at).toISOString(), ref('participant', 'me'))
  learn('Zanzibar', 'somebody else said so')
  learn('Okapi', own)
  const allowed = JSON.stringify(buildAutoScopedFacts(store, {
    owner: 'me', project: 'p', connector: 'feishu', sessionOwner: ref('participant', 'me'), stream: direct, direct: true, aliases: [], sensitivity: 'normal', timeZone: 'UTC',
  }, alice, at))
  assert.match(allowed, /Okapi/u)
  assert.doesNotMatch(allowed, /Zanzibar/u)
})

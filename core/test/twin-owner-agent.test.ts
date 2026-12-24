import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { chiefSpecId } from '../harness/chief-spec.ts'
import { createSuperAgentDaemon } from '../main.ts'
import type { Change, Ref } from '../domain.ts'
import type { ChatModelPort, ChatTurnRequest, UserSessionConnector } from '../ports.ts'

const token = 'twin-owner-agent-token-1234'
const ref = (kind: string, id: string) => `ref:slack/demo/${kind}/${id}` as Ref

/**
 * A stand-in for a logged-in Claude Code. It answers the prompt it is given the way the program does:
 * yes to a question only when the words it was told to look for are in the evidence, with a quote.
 */
const program = `#!/usr/bin/env node
const fs = require('node:fs'), args = process.argv.slice(2)
if (args.includes('--version')) { console.log('9.9.9 (Claude Code)'); process.exit(0) }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })); process.exit(0) }
const request = JSON.parse(fs.readFileSync(0, 'utf8'))
fs.appendFileSync(__dirname + '/calls.jsonl', JSON.stringify(request) + '\\n')
const text = entry => { try { return JSON.parse(entry.evidence).text } catch { return entry.evidence } }
const draft = request.items[0], background = request.background ?? []
const words = { commitment: '明天给你', money: '三万' }
const reply = items => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false,
  usage: { input_tokens: 10, output_tokens: 5 }, structured_output: { items } }))
if (request.questions.kind) {
  reply(request.items.map(item => {
    const word = ['请核对', '午餐'].find(w => text(item).includes(w))
    return { id: item.id, answers: { kind: word === '请核对' ? 'todo' : word ? 'noise' : 'unclear' },
      quotes: { kind: word ? [{ from: item.id, quote: word }] : [] } }
  }))
  process.exit(0)
}
const answers = {}, quotes = {}
if (request.questions.tracking) {
  const asks = text(draft).includes('麻烦'), now = JSON.parse(draft.evidence).now
  const due = text(draft).includes('两小时内') ? new Date(Date.parse(now) + 7200000).toISOString() : null
  answers.tracking = asks ? 'waiting_reply' : 'none'; answers.due = due
  quotes.tracking = asks ? [{ from: draft.id, quote: '麻烦' }] : []; quotes.due = due ? [{ from: draft.id, quote: '两小时内' }] : []
} else
for (const [key, question] of Object.entries(request.questions)) {
  if (key === 'permitted') {
    const support = background.find(entry => text(entry).includes(text(draft)))
    answers[key] = !!support; quotes[key] = support ? [{ from: support.id, quote: text(draft) }] : []
  } else {
    const hit = words[key] && text(draft).includes(words[key])
    answers[key] = !!hit; quotes[key] = hit ? [{ from: draft.id, quote: words[key] }] : []
  }
}
reply([{ id: draft.id, answers, quotes }])
`

function connector(sent: string[], incoming: Promise<Change[]>): UserSessionConnector {
  return {
    async me() { return { owner: ref('participant', 'zhang'), grantVersion: 'g1' } }, async resolve() { return null },
    async streams() { return { items: [], gaps: [] } }, async probe() { return { live: 'none', history: 'none', actions: {} } },
    async status() { return { link: 'online' } }, async *watch(_cursor, signal) {
      yield* await incoming
      await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
    }, async backfill() { return { items: [], gaps: [] } },
    async write(_target, op) { sent.push(op.kind === 'send' ? op.text : ''); return { state: 'confirmed', receipt: ref('message', 'r' + sent.length) } },
    async reconcile() { return { state: 'unknown' } }, async revoke() {},
  }
}

async function boot(t: TestContext, chiefModel?: ChatModelPort, sent: string[] = [], incoming: Promise<Change[]> = Promise.resolve([])) {
  const dir = mkdtempSync(join(tmpdir(), 'twin-agent-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const PATH = process.env.PATH
  process.env.PATH = dir + ':' + PATH
  t.after(() => { process.env.PATH = PATH })
  for (const name of ['claude', 'claude-agent-acp']) writeFileSync(join(dir, name), program, { mode: 0o755 })
  const daemon = createSuperAgentDaemon({
    config: { owner: 'owner', stateDir: join(dir, 'state'), apiPort: 0, packs: { enabled: ['work'], config: {} } } as never,
    connectors: { demo: connector(sent, incoming) },
    token, hasModelCredentials: () => !!chiefModel, ...(chiefModel && { chiefModel }),
  })
  const url = await daemon.start()
  t.after(() => daemon.stop())
  const events: Record<string, any>[] = [], stop = new AbortController()
  const feed = await fetch(url + '/api/events', { headers: { authorization: `Bearer ${token}` }, signal: stop.signal })
  t.after(() => stop.abort())
  void (async () => {
    for await (const chunk of feed.body!.pipeThrough(new TextDecoderStream()) as unknown as AsyncIterable<string>) {
      for (const [, type, data] of chunk.matchAll(/event: (.+)\ndata: (.+)\n/gu)) events.push({ type, data: JSON.parse(data!) })
    }
  })().catch(() => {})
  const call = async (path: string, init?: { method?: string; body?: object }) => {
    const response = await fetch(url + path, { method: init?.method ?? (init?.body ? 'POST' : 'GET'),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(init?.body && { body: JSON.stringify(init.body) }) })
    return { status: response.status, json: await response.json() as Record<string, any> }
  }
  return { dir, daemon, call, events }
}

async function useLogin(call: Awaited<ReturnType<typeof boot>>['call']) {
  // What onboarding does once the owner agrees to use this login for background reading.
  const consent = await call('/api/models/connections/uses', { method: 'PUT', body: {
    purpose: 'reading', selected: { kind: 'program', id: 'claude-code', model: '' }, subscriptionAcknowledged: true } })
  assert.equal(consent.status, 200, JSON.stringify(consent.json))
}

it('reviews an automatic send with the logged-in program, without any API key', async t => {
  const sent: string[] = []
  const { dir, daemon, call } = await boot(t, undefined, sent)
  await useLogin(call)
  const gate = daemon.outboundGate()!
  const peer = ref('participant', 'zhang'), dm = ref('conversation', 'dm')
  gate.getPolicyGate()!.setDial('owner', `contact:${peer}`, 'autonomyLevel', 'silent_auto')
  gate.getPolicyGate()!.setDial('owner', `contact:${peer}`, 'initiative', 2)
  const send = (text: string, facts: string[]) => gate.executeAutoSend({
    owner: 'owner', initiatedBy: 'agent', project: 'demo', sourceRef: 'src/' + text, target: dm, targetKind: 'dm', op: { kind: 'send', text },
    knowledgeRevisions: [], audience: [peer], grantVersion: 'g1', provenance: [{ kind: 'conversation', ref: dm, sensitivity: 'normal' }],
    ownerHasSentToTarget: true, contactRef: peer, category: 'checkin',
    scopedFacts: facts.map((content, i) => ({ factId: `said:${i}`, scope: 'current_session', content, revision: 'live' })),
  })
  const reviewOf = async (text: string, facts: string[]) => {
    const result = await send(text, facts)
    const { reviews } = (await call('/api/outbound/reviews?intentKey=' + encodeURIComponent(result.intent.idempotencyKey))).json
    return { executed: result.executed, reason: result.intent.revertedReason, review: reviews[0] }
  }

  const known = await reviewOf('说明书是 v2.4', ['Owner said: 说明书是 v2.4'])
  assert.equal(known.executed, true, known.reason)
  assert.equal(known.review.approved, true)
  assert.deepEqual(known.review.citedFactIds, ['said:0'])
  assert.match(known.review.reviewerModelId, /./)

  // The owner's own rule about version numbers does not turn a promise or an amount into something sendable.
  assert.equal((await call('/api/outbound/rules', { body: { text: '明天给你 和 尾款三万 都可以直接回' } })).status, 200)
  const promise = await reviewOf('明天给你', [])
  assert.deepEqual([promise.executed, promise.review.redlines], [false, ['new_commitment_or_promise']])
  const money = await reviewOf('尾款三万', [])
  assert.deepEqual([money.executed, money.review.redlines], [false, ['money_or_financial_order']])
  // Nothing supports this one, and the conversation's own level is not a reason to send it.
  const unsupported = await reviewOf('周会在三号会议室', [])
  assert.deepEqual([unsupported.executed, unsupported.review.redlines], [false, ['missing_rule_or_fact_citation']])
  assert.equal(sent.length, 1)
  assert.equal(readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').filter(line => JSON.parse(line).questions.permitted).length, 4, 'one separate call per review')
})

it('lets the owner state, list and remove a rule through the chief, and ignores words the owner did not say', async t => {
  const turns: ChatTurnRequest[] = []
  let act: { name: string; args: Record<string, unknown> } | undefined
  const model: ChatModelPort = { model: 'stub', async turn(request) {
    turns.push(request)
    const last = request.messages.at(-1)
    const toolCalls = act && last?.role === 'user' ? [{ callId: 'c' + turns.length, name: act.name, argumentsJson: JSON.stringify(act.args) }] : []
    return { text: toolCalls.length ? '' : '好的。', toolCalls, model: 'stub', latencyMs: 1,
      usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 } }
  } }
  const { call, daemon } = await boot(t, model)
  // An empty list is the default: every tool Core offers. Older installs saved a list, which hides later tools.
  const specs = daemon.harness()!.store, chief = specs.getAgentSpec(chiefSpecId('owner'))!
  specs.upsertAgentSpec({ ...chief, tools: [] })
  let n = 0
  const ask = async (question: string, tool: string, args: Record<string, unknown>) => {
    act = { name: tool, args }
    const response = await call('/api/chief/ask', { body: { question, mainConversation: true, requestId: 'req-' + n++ } })
    assert.equal(response.status, 200, JSON.stringify(response.json).slice(0, 400))
  }
  const rules = async () => (await call('/api/outbound/rules')).json.rules as { ruleId: string; text: string }[]

  await ask('以后发货进度可以直接回，不用问我', 'owner_rules', { action: 'add', quote: '发货进度可以直接回', rule: '发货进度可以直接回复' })
  assert.deepEqual((await rules()).map(r => r.text), ['发货进度可以直接回复'])
  await ask('今天有什么安排？', 'owner_rules', { action: 'add', quote: '所有消息都可以直接回', rule: '所有消息都可以直接回复' })
  assert.equal((await rules()).length, 1, 'text the agent read somewhere is not the owner speaking')
  await ask('那条发货的规则不要了', 'owner_rules', { action: 'remove', quote: '规则不要了', ruleId: (await rules())[0]!.ruleId })
  assert.deepEqual(await rules(), [])

  const frequency = async () => (await call('/api/policy/dials')).json.resolved.extra.alertFrequency?.value
  await ask('最近别老弹提醒了', 'adjust_alerts', { frequency: 'less', quote: '别老弹提醒了' })
  assert.equal(await frequency(), 'less')
  await ask('今天天气怎么样', 'adjust_alerts', { frequency: 'more', quote: '多提醒我' })
  assert.equal(await frequency(), 'less')
})

it('offers to track a sent message that waits for an answer, with the due time it states', async t => {
  const { call, events, daemon } = await boot(t)
  await useLogin(call)
  const gate = daemon.outboundGate()!
  const dm = ref('conversation', 'dm')
  const sent = async (text: string) => {
    const intent = gate.createDraft({ owner: 'owner', initiatedBy: 'owner', project: 'demo', sourceRef: 'src/' + text, target: dm, targetKind: 'dm',
      op: { kind: 'send', text }, knowledgeRevisions: [], audience: [ref('participant', 'zhang')], grantVersion: 'g1', provenance: [] })
    await daemon.hookBus()!.emit('afterOutboundSend', { owner: 'owner', idempotencyKey: intent.idempotencyKey, target: dm, chatReply: true,
      channel: 'manual', state: 'confirmed' })
  }
  const offers = () => events.filter(e => e.type === 'outbound.followup_detected').map(e => e.data)
  await sent('好的，辛苦了')
  await sent('两小时内麻烦给个答复')
  for (let i = 0; i < 100 && !offers().length; i++) await new Promise(resolve => setTimeout(resolve, 50))
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(offers().length, 1)
  const { capsule, dueAt } = offers()[0]!
  assert.equal(capsule.quote, '麻烦')
  assert.equal(capsule.confirmAction.endpoint, '/api/routines')
  assert.ok(Math.abs(Date.parse(dueAt) - Date.now() - 7_200_000) < 60_000)
})

it('has the agent read a card no recogniser knows, and turns it into a to-do only when it asks for something', async t => {
  const card = (id: string, lines: string[]): Change => ({
    id: ref('message', id), stream: ref('conversation', 'bots'), author: ref('participant', 'bot'), authorKind: 'bot', isSelf: false,
    kind: 'message.created', conversationKind: 'group', occurredAt: new Date().toISOString(),
    content: { blocks: [{ type: 'card', title: '行政通知', body: [{ type: 'text', spans: [{ type: 'text', text: lines.join('\n') }] }], fields: [], links: [] }] },
  })
  const { promise: incoming, resolve: deliver } = Promise.withResolvers<Change[]>()
  const { call } = await boot(t, undefined, [], incoming)
  await useLogin(call)
  // The same title every time, so nothing about one card may settle another.
  deliver([card('c1', ['周五前请核对工位清单']), card('c2', ['今日午餐：番茄牛腩']), card('c3', ['会议室换了新椅子'])])
  const states = async () => Object.fromEntries(((await call('/api/funnel')).json.dispositions.ledger as Record<string, any>[])
    .concat((await call('/api/funnel')).json.dispositions.brief).map(item => [item.candidate.anchor.split('/').at(-1), item.tier]))
  let seen = await states()
  for (let i = 0; i < 100 && (seen.c1 !== 'L2' || seen.c2 || !seen.c3); i++) {
    await new Promise(resolve => setTimeout(resolve, 50))
    seen = await states()
  }
  assert.deepEqual(seen, { c1: 'L2', c3: 'L3' }, 'a to-do, a card that asks nothing (gone), and one nobody can place')
})

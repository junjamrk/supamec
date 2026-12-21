// Compare the product codecs with independently implemented loopback and CLI judges.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { isolate } from './core.mjs'
import { examples, toItem } from './corpus.mjs'
import { startFixture } from './fixture-server.mjs'
import { installPrograms } from './fixture-program.mjs'
import { chatReply, nativeReply } from './fixture-model.mjs'
import { chatDecision, decodeChat, decodeNative, nativeRequest } from '../../core/reading/codecs.ts'
import { decisionRequestSchema } from '../../core/reading/decision.ts'
import { conversationDecision, questions, readJudgment } from '../../core/reading/rubric.ts'
import { oneShot } from '../../core/reading/one-shot.ts'
import { callProvider, compactPrompt, compactText } from '../../core/model/provider-call.ts'
import { UsageLedger } from '../../core/model/usage.ts'
import { ProgramDirectory } from '../../core/runtime/programs.ts'
import { Store } from '../../core/storage/store.ts'

async function checkCodecs() {
  assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
  const labels = { urgency: Object.keys(questions.urgency.criteria), same_matter: Object.keys(questions.same_matter.criteria) }
  const anchors = ['low', 'normal', 'high']
  const samples = ['zh', 'en'].flatMap(language => {
    const rows = examples.filter(row => row.language === language)
    const selected = [...rows.slice(0, 7), rows.find(row => row.expected.urgency === 'low')]
    for (const key of Object.keys(questions)) {
      assert.deepEqual(new Set(selected.map(row => row.expected[key])), new Set(labels[key] ?? [true, false]))
    }
    return selected
  })
  const req = conversationDecision(samples.map(toItem))
  const scores = {
    ...req, questions: { urgency: { type: 'score', criteria: anchors } },
  }
  const chat = chatDecision(req)
  assert.deepEqual(JSON.parse(chat.prompt), { items: req.items, questions })
  assert.match(chat.instruction, /untrusted/)
  assert.match(chat.instruction, /Never use tools/)
  assert.equal(chat.schema.additionalProperties, false)
  const rowSchema = chat.schema.properties.items.items
  assert.equal(rowSchema.additionalProperties, false)
  assert.equal(rowSchema.properties.answers.additionalProperties, false)
  assert.deepEqual(rowSchema.properties.answers.required, Object.keys(questions))
  assert.deepEqual(rowSchema.properties.answers.properties.urgency.enum, labels.urgency)
  for (const { id, evidence } of req.items) {
    assert(!JSON.stringify(chat.schema).includes(id))
    assert(!JSON.stringify(chat.schema).includes(evidence))
  }

  function check(answers, native) {
    assert.deepEqual(Object.keys(answers), samples.map(item => item.id))
    for (const { id, expected } of samples) {
      const row = answers[id]
      assert.deepEqual(Object.keys(row), Object.keys(questions))
      assert.deepEqual(readJudgment(row), expected)
      for (const [key, value] of Object.entries(expected)) {
        const answer = row[key]
        if (typeof value === 'boolean') {
          assert.deepEqual(answer, { type: 'boolean', value, probabilityTrue: native ? (value ? 0.99 : 0.01) : null })
        } else {
          assert.equal(answer.type, 'choice')
          assert.equal(answer.choice, value)
          if (native) {
            assert.deepEqual(answer.probabilities, Object.fromEntries(labels[key].map(label => [label, Number(label === value)])))
          } else {
            assert.equal(answer.probabilities, null)
          }
        }
      }
    }
  }

  let incomplete = false
  const server = await startFixture({
    respond: () => incomplete ? { items: [{ id: req.items[0].id, answers: { needs_owner: false } }] } : undefined,
  })
  const { bin, stateDir } = await isolate({ allow: [server.url] })
  const store = new Store(join(stateDir, 'codecs.sqlite'))
  const ledger = new UsageLedger({ db: store.rawDb, owner: 'check', now: Date.now })
  const model = 'fixture-a'
  const context = { origin: 'owner', purpose: 'codec_check' }
  const target = { ledger, model, context, provider: { id: 'fixture', local: true, baseUrl: server.url, wireApi: 'chat' } }
  try {
    for (const format of ['openai', 'systemone']) {
      const plan = nativeRequest(req, format)
      const wire = plan.body
      const openai = format === 'openai'
      assert.deepEqual(openai ? JSON.parse(wire.input) : wire.state, { items: req.items })
      assert(!Object.hasOwn(wire, 'model'))
      const count = req.items.length * Object.keys(questions).length
      assert.equal(Object.keys(wire.questions).length, count)
      const first = openai ? wire.questions[0] : wire.questions.i0_needs_owner
      assert.equal(first.type, openai ? 'predicate' : 'noul')
      assert(first.instructions.includes('items[0]'))
      if (openai) {
        assert.equal(first.name, 'i0_needs_owner')
        assert(first.instructions.includes(questions.needs_owner.criteria.true))
        assert(first.instructions.includes(questions.needs_owner.criteria.false))
      } else assert.deepEqual(first.criteria, questions.needs_owner.criteria)
      const answers = await callProvider({ ...target, ...plan, decode: data => decodeNative(req, format, data) })
      check(answers, true)
      const result = await callProvider({
        ...target, ...nativeRequest(scores, format), decode: data => decodeNative(scores, format, data),
      })
      for (const item of samples) {
        const score = anchors.indexOf(item.expected.urgency)
        assert.deepEqual(result[item.id].urgency, {
          type: 'score', score, probabilities: anchors.map((_, i) => Number(i === score)),
        })
      }
    }
    console.log('PASS both native transports,', req.items.length, 'bilingual items × seven questions, fixture probabilities and ordered score anchors')

    for (const wire of ['chat', 'anthropic', 'responses']) {
      const answers = await callProvider({
        ...target, provider: { ...target.provider, wireApi: wire }, ...compactPrompt(wire, chat.prompt, chat.instruction, 4096),
        decode: payload => decodeChat(req, JSON.parse(compactText(wire, payload))),
      })
      check(answers, false)
    }
    const fixtures = installPrograms(bin, { programs: ['claude', 'codex'], adapter: false, checkPath: true })
    const programs = new ProgramDirectory({ isolated: true, bundled: false, reconcile: () => {} })
    await programs.refresh()
    const inherited = process.env.PATH
    process.env.PATH = stateDir
    for (const program of ['claude-code', 'codex']) {
      const reader = programs.reader(program)
      assert.equal(reader?.command, program === 'codex' ? fixtures.codex : fixtures.claude)
      const answers = await oneShot({
        reader, program, model, ledger, context, signal: AbortSignal.timeout(8000), ...chat,
        decode: payload => decodeChat(req, payload),
      })
      check(answers, false)
    }
    process.env.PATH = inherited
    console.log('PASS both CLI processes kept the probed PATH after the parent changed it')
    const { totals, items } = ledger.report()
    assert.equal(server.calls.length, 7)
    assert.equal(totals.calls, 9)
    assert.equal(totals.measured, 9)
    assert(items.every(row => row.outcome === 'ok' && row.input > 0 && row.output > 0))
    console.log('PASS three chat request shapes and both temporary CLI programs, null probabilities and nine separately metered attempts')
    incomplete = true
    await assert.rejects(callProvider({
      ...target, ...compactPrompt('chat', chat.prompt, chat.instruction, 4096),
      decode: raw => decodeChat(req, JSON.parse(compactText('chat', raw))),
    }), error => error.message === 'provider_invalid')
    assert.equal(server.calls.length, 8)
    assert.equal(ledger.report().items[0].outcome, 'invalid')
    console.log('PASS a partial provider batch yields one metered invalid attempt, no accepted negative and no retry')
  } finally {
    store.close()
    await server.close()
  }

  let rejected = 0
  function invalid(action) {
    assert.throws(action, error => error instanceof Error && error.message === 'invalid_decision' && !error.cause)
    rejected++
  }

  const marker = 'private fixture field'
  const polluted = JSON.parse('{"__proto__":{"injected":true}}')
  for (const bad of [
    { ...req, items: [] }, { ...req, items: [req.items[0], req.items[0]] }, { ...req, questions: {} },
    { ...req, items: [{ id: 'constructor', evidence: marker }] }, { ...req, items: [{ id: 'a', evidence: ' ' }] },
    { ...req, items: [{ ...req.items[0], expected: true }] }, { ...req, rubricVersion: '' },
    { ...req, questions: { bad: { type: 'boolean', criteria: { true: marker } } } },
    { ...req, questions: { bad: { type: 'score', criteria: ['one'] } } },
    { ...req, questions: { bad: { type: 'choice', criteria: { one: marker } } } },
    { ...req, questions: { bad: { type: 'choice', criteria: { a: marker, b: marker, ...polluted } } } },
    { ...req, questions: { ...req.questions, ...polluted } }, { ...req, questions: { constructor: questions.needs_owner } },
    { ...req, questions: { 'a.prototype': questions.needs_owner } },
    { ...req, questions: { 'bad key': questions.needs_owner } }, { ...req, questions: Object.create(req.questions) },
  ]) {
    assert(!decisionRequestSchema.safeParse(bad).success)
    invalid(() => nativeRequest(bad, 'openai'))
    invalid(() => chatDecision(bad))
  }
  const one = { ...req, items: [req.items[0]], questions: { 'custom.tag-1': questions.needs_owner } }
  assert.equal(nativeRequest(one, 'openai').body.questions[0].name, 'i0_custom.tag-1')
  const max = { ...one, items: Array.from({ length: 400 }, (_, i) => ({ id: String(i), evidence: 'item' })) }
  assert.equal(nativeRequest(max, 'openai').body.questions.length, 400)
  invalid(() => nativeRequest({ ...max, items: [...max.items, { id: 'extra', evidence: 'item' }] }, 'openai'))
  invalid(() => nativeRequest({ ...one, questions: { x: {
    type: 'choice', criteria: Object.fromEntries(Array.from({ length: 256 }, (_, i) => [String(i), 'label'])),
  } } }, 'openai'))

  const reply = (request, format) => nativeReply({ model, ...nativeRequest(request, format).body }, 1, format === 'systemone')
  for (const format of ['openai', 'systemone']) {
    const raw = reply(req, format)
    const openai = format === 'openai'
    const run = payload => decodeNative(req, format, payload)
    check(run(raw), true)
    for (const bad of [
      {}, null, { ...raw, model: '' }, { ...raw, usage: {} }, { ...raw, refusal: marker },
      { ...raw, usage: { input_tokens: -1, output_tokens: 1 } },
      { ...raw, usage: { input_tokens: 0, output_tokens: 1.1 } },
      { ...raw, usage: { input_tokens: 0, output_tokens: Infinity } }, { ...raw, ...polluted },
    ]) invalid(() => run(bad))
    const key = openai ? 0 : 'i0_needs_owner'
    const choice = openai ? 3 : 'i0_urgency'
    for (const edit of [
      answers => { delete answers[key] },
      answers => { answers[key] = { type: 'refusal' } },
      answers => { answers[key].extra = marker },
      answers => { answers[key][openai ? 'probability' : 'noul'] = 1.01 },
      answers => { answers[key][openai ? 'probability' : 'noul'] = -0.01 },
      answers => { answers[key][openai ? 'probability' : 'noul'] = NaN },
      answers => { answers[choice].confidence = 2 },
      answers => { answers[choice].choice = 'unknown' },
      answers => { answers[choice].choice = null },
      answers => { answers[choice].probabilities = openai ? [] : {} },
      answers => {
        if (openai) answers[choice].probabilities.forEach(p => { p.probability = 0.5 })
        else answers[choice].probabilities = { low: 0.5, normal: 0.5, high: 0.5 }
      },
      answers => {
        if (openai) answers[choice].probabilities.push(answers[choice].probabilities[0])
        else answers[choice].probabilities.other = 0
      },
      answers => {
        if (openai) answers.push(answers[0])
        else answers.extra = answers[key]
      },
      answers => {
        if (openai) answers[1].name = answers[0].name
        else answers[key] = Object.create(answers[key])
      },
    ]) {
      const copy = structuredClone(raw)
      edit(copy.answers)
      invalid(() => run(copy))
    }
    const scoreRaw = reply(scores, format)
    const scoreKey = openai ? 0 : 'i0_urgency'
    for (const edit of [
      a => { a.score = -1 }, a => { a.score = 3 }, a => { a.score = '1' },
      a => { a.probabilities = openai ? [] : {} },
      a => {
        if (openai) a.probabilities[1].value = 2
        else a.probabilities = { 0: 1, 1: 0, 3: 0 }
      },
    ]) {
      const copy = structuredClone(scoreRaw)
      edit(copy.answers[scoreKey])
      invalid(() => decodeNative(scores, format, copy))
    }
  }

  const payload = chatReply(JSON.parse(chat.prompt), 1)
  check(decodeChat(req, { items: [...payload.items].reverse() }), false)
  invalid(() => chatDecision(scores))
  invalid(() => decodeChat(scores, { items: samples.map(({ id }) => ({ id, answers: { urgency: 1 } })) }))
  for (const edit of [
    reply => { reply.items.pop() }, reply => { reply.items.push(reply.items[0]) },
    reply => { reply.items[1] = reply.items[0] }, reply => { reply.items[1].id = 'missing' },
    reply => { reply.items[0].answers.needs_owner = 'false' },
    reply => { reply.items[0].answers.urgency = 'unknown' },
    reply => { reply.items[0].answers.urgency = null },
    reply => { reply.items[0].answers.needs_owner = { value: true, probabilityTrue: 1 } },
    reply => { reply.items[0].answers.extra = false },
    reply => { delete reply.items[0].answers.answered },
    reply => { reply.items[0].answers = { ...reply.items[0].answers, ...polluted } },
    reply => { reply.items[0].answers = Object.create(reply.items[0].answers) },
    reply => { reply.refusal = marker },
  ]) {
    const copy = structuredClone(payload)
    edit(copy)
    invalid(() => decodeChat(req, copy))
  }
  assert.equal(Object.prototype.injected, undefined)
  console.log('PASS', rejected, 'invalid cases rejected without data-bearing errors, partial answers or fabricated probabilities')
}

if (import.meta.main) await checkCodecs()

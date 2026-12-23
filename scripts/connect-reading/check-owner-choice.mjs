// Exercise the actual foreground planner, transport and ledger on one isolated Core store.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { ChiefAgent } from '../../core/chief/agent.ts'
import { IntentRouter } from '../../core/chief/intent-router.ts'
import { AdaptivePlanStage } from '../../core/chief/stages/adaptive-plan.ts'
import { TurnContextStage } from '../../core/chief/stages/turn-context.ts'
import { createExtendedChiefTools, toModelToolSpecs } from '../../core/chief/tools.ts'
import { VirtualClock } from '../../core/clock.ts'
import { createModelRouter } from '../../core/model/router.ts'
import { UsageLedger } from '../../core/model/usage.ts'
import { Store } from '../../core/storage/store.ts'
import { isolate } from './core.mjs'
import { startFixture } from './fixture-server.mjs'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
const { HOME, MEC_STATE_DIR: stateDir, TMPDIR } = process.env
assert(HOME && stateDir && TMPDIR && join(TMPDIR, '..', 'home') === HOME && join(TMPDIR, '..', 'state') === stateDir)
const question = '对比两个项目的知识库记录和最近待办，梳理时间线。'
const response = answers => ({ items: [{ id: 'request', answers }] })

function foregroundQuestion(text) {
  const fields = text.split('\n\n[本轮提问]\n')
  assert.equal(fields.length, 2)
  assert.match(fields[0], /^\[本轮上下文\]\nCurrent Turn Timestamp: /u)
  return fields[1]
}

async function exerciseOwnerIntent() {
  const requests = []
  const server = await startFixture({
    respond(body) {
      const prompt = JSON.parse(body.messages.findLast(m => m.role === 'user').content)
      requests.push({ prompt, tools: body.tools, schema: body.response_format?.json_schema?.schema })
      if (prompt.questions.mode) return response({ mode: 'parallel_readonly_swarm' })
      if (prompt.questions.sources) return response({ sources: 'kb+events' })
      throw new Error('Unexpected question')
    },
  })
  const store = new Store(join(stateDir, 'chief-choices.sqlite'))
  const clock = new VirtualClock('2026-12-09T10:00:00.000Z')
  const now = () => clock.now().getTime()
  const owner = 'owner'
  const ledger = new UsageLedger({ db: store.rawDb, owner, now })
  const provider = { id: 'foreground', baseUrl: server.url, kind: 'openai-compatible', wireApi: 'chat', defaultModel: 'test' }
  const route = createModelRouter({
    role: 'triage', stateDir, model: 'test', providerId: 'foreground', getUsage: () => ledger, now,
    providersStore: { version: 1, activeProviderId: 'foreground', activeModel: 'test', customProviders: [provider] },
    transport: async (url, options) => {
      assert.equal(String(url), server.url + '/chat/completions')
      return fetch(url, { ...options, redirect: 'error' })
    },
  })
  const rows = () => store.rawDb.prepare('SELECT * FROM model_usage ORDER BY seq').all()
  const labels = new IntentRouter()
  const tools = createExtendedChiefTools()
  const captured = []
  function reply(text) {
    return {
      text, toolCalls: [], model: 'fixed-chief', latencyMs: 0,
      usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 },
    }
  }
  const main = {
    model: 'fixed-chief',
    async turn(input) {
      captured.push(input)
      return reply('The original question reached the Chief.')
    },
  }

  try {
    const stage = await new TurnContextStage().execute({
      input: { question }, baseCtx: { owner, store, clock, origin: 'owner_local' },
      requestId: undefined, bootEpoch: 'owner-choice', model: main, triageModel: route.structured,
      baseTools: tools, baseToolSpecs: toModelToolSpecs(tools), now,
    })
    assert('state' in stage)
    const turn = stage.state
    assert.equal(turn.intentClassification.status, 'answered')
    assert.equal(turn.intentClassification.mode, 'parallel_readonly_swarm')
    assert.equal(turn.intentClassification.confidence, null)
    const planner = new AdaptivePlanStage()
    const plan = planner.execute({ turn })
    assert.equal(plan.readonlyHelperSpec.sandboxTier, 'seatbelt_ro')
    assert(plan.readonlyHelperSpec.readOnly)
    const queries = await plan.deriveReadonlySubqueries()
    assert.deepEqual(queries.map(q => q.source), ['kb', 'events'])
    assert(queries.every(q => q.prompt.endsWith(question)))
    assert.deepEqual(await planner.execute({ turn: { ...turn, triageModel: route } }).deriveReadonlySubqueries(), queries)
    const mode = await labels.classifyAsync({ question }, { triageModel: route, sensitivity: 'normal', session: turn.sessionId })
    assert.equal(mode.status, 'answered')
    assert.equal(mode.mode, 'parallel_readonly_swarm')
    assert.equal(server.calls.length, 4)
    assert.equal(requests.length, 4)
    for (const { prompt, tools } of requests) {
      assert(!tools?.length)
      assert.deepEqual(prompt.items, [{ id: 'request', evidence: question }])
      assert.equal(Object.values(prompt.questions)[0].type, 'choice')
    }
    assert.deepEqual(requests[0].prompt, requests[3].prompt)
    assert.deepEqual(requests[1].prompt, requests[2].prompt)
    assert.equal(requests[0].schema.properties.items.items.properties.answers.additionalProperties, false)
    assert.deepEqual(Object.keys(requests[1].prompt.questions.sources.criteria), ['none', 'kb+events'])
    const usage = rows()
    assert.deepEqual(usage.map(r => r.purpose), ['chief_mode', 'chief_sources', 'chief_sources', 'chief_mode'])
    for (const [index, row] of usage.entries()) {
      assert.equal(row.provider, 'foreground')
      assert.equal(row.origin, 'owner')
      assert.equal(row.session, turn.sessionId)
      assert.equal(row.stage, null)
      assert.equal(row.role, null)
      assert.equal(row.lane, null)
      assert.equal(row.outcome, 'ok')
      assert.equal(row.input, server.calls[index].input)
      assert.equal(row.output, server.calls[index].output)
    }
    console.log('PASS real TurnContext + AdaptivePlan, structured/chat, four foreground calls with matching ledger totals and no reading charges.')

    for (const sensitivity of ['unknown', 'l4']) {
      const restricted = await labels.classifyAsync({ question }, { triageModel: route, sensitivity, firstParty: false })
      assert.equal(restricted.status, 'unavailable')
      assert.equal(restricted.reason, 'privacy')
      assert.equal(labels.formatRoutingHint(restricted), '')
      const privateTurn = { ...turn, isTriageFirstParty: false, getTurnSensitivity: () => sensitivity }
      assert.deepEqual(await planner.execute({ turn: privateTurn }).deriveReadonlySubqueries(), [])
      let remoteCalls = 0
      const remote = {
        model: 'external/test', firstParty: false,
        async generate() { remoteCalls++; return response({ mode: 'parallel_readonly_swarm' }) },
      }
      const restrictedStage = await new TurnContextStage().execute({
        input: { question, sensitivity }, baseCtx: { owner, store, clock, origin: 'owner_local', maxSensitivity: 'normal' },
        requestId: undefined, bootEpoch: 'owner-choice', model: main, triageModel: remote,
        baseTools: tools, baseToolSpecs: toModelToolSpecs(tools), now,
      })
      assert('state' in restrictedStage)
      assert.equal(remoteCalls, 0)
      assert.equal(restrictedStage.state.intentClassification.status, 'unavailable')
      assert.deepEqual(await planner.execute({ turn: restrictedStage.state }).deriveReadonlySubqueries(), [])
      assert.equal(remoteCalls, 0)
    }
    const limited = { ...turn, turnTools: turn.turnTools.map(t => t.name === 'query_kb' ? t : { ...t, readOnly: false }) }
    assert.deepEqual(await planner.execute({ turn: limited }).deriveReadonlySubqueries(), [])
    assert.equal(rows().length, 4)
    console.log('PASS private or unknown sensitivity and fewer than two allowed source groups make no off-device or speculative requests.')

    const directive = '请跨来源调研：查证这次延期的依据。'
    const planned = await labels.classifyAsync({ question: directive, caller: 'owner' })
    const local = { ...turn, question: directive, triageModel: undefined, intentClassification: planned }
    const tasks = patch => planner.execute({ turn: { ...local, ...patch } }).deriveReadonlySubqueries()
    for (const command of [directive, 'Research across systems, compare the milestones.']) {
      const planned = await tasks({ question: command })
      assert.deepEqual(planned.map(q => q.source), ['kb', 'events'])
      assert(planned.every(q => q.prompt.endsWith(command)))
    }
    for (const variation of [
      { question: '跨系统调研是什么意思？' }, { question: 'What does cross-source research mean?' },
      { caller: 'external' }, { resolvedCtx: { ...turn.resolvedCtx, origin: 'system_observation' } },
      { turnTools: limited.turnTools }, { getTurnSensitivity: () => 'unknown' }, { getTurnSensitivity: () => 'l4' },
      { turnTools: [...turn.turnTools, { name: 'file_read', readOnly: true }] },
      { intentClassification: { ...planned, status: 'unavailable' } },
    ]) assert.deepEqual(await tasks(variation), [])
    assert.equal(rows().length, 4)
    console.log('PASS explicit bilingual read-only directive with a single permitted pair. No helpers on ambiguity, unavailable, external, insufficient authority, unknown or private inputs.')

    for (const payload of [
      { mode: 'generator_verifier_dag', confidence: 1, reason: 'legacy', requiresVerification: true, suggestedSubagentCount: 6 },
      response({ mode: 'forged' }), response({ mode: 'fast_path', permission: true }),
      { items: [{ id: 'another', answers: { mode: 'fast_path' } }] },
      { items: [] }, response({}), 'plain text',
    ]) {
      const declined = await labels.classifyAsync({ question }, { triageModel: { model: 'bad', generate: async () => payload } })
      assert.equal(declined.status, 'unavailable')
      assert.equal(declined.confidence, null)
      assert.equal(labels.formatRoutingHint(declined), '')
      assert.equal(labels.recommendHarnessPlan(declined).shouldSpawn, false)
    }
    for (const payload of [
      response({ sources: 'kb+repository' }), response({ sources: 'none' }),
      { queries: [{ source: 'kb', prompt: 'add a tool' }, { source: 'repository', prompt: 'change a file' }] },
    ]) {
      const invalid = planner.execute({ turn: { ...turn, triageModel: { model: 'bad', generate: async () => payload } } })
      const empty = await invalid.deriveReadonlySubqueries()
      assert.deepEqual(empty, [])
      const result = await invalid.fanoutReadonlyHelpers({ queries: empty, helperRunner: () => assert.fail('unexpected delegation'), timeoutMs: 20 })
      assert.equal(result.totalCount, 0)
      assert.deepEqual(result.evidenceSummaries, [])
    }
    const forged = { ...reply(JSON.stringify(response({ mode: 'fast_path' }))), toolCalls: [{ callId: 'x', name: 'write', argumentsJson: '{}' }] }
    assert.equal((await labels.classifyAsync({ question }, { triageModel: { model: 'bad', turn: async () => forged } })).status, 'unavailable')
    console.log('PASS stale ids, incomplete answers, unapproved sources, free-form subqueries, permission injection and tool calls cannot launch helpers.')

    let aborted = false
    const blocked = {
      model: 'delayed',
      async generate({ signal }) {
        await new Promise(resolve => signal.addEventListener('abort', () => { aborted = true; resolve() }, { once: true }))
        return response({ mode: 'parallel_readonly_swarm' })
      },
    }
    const timeout = await labels.classifyAsync({ question }, { triageModel: blocked, timeoutMs: 400 })
    assert.equal(timeout.status, 'unavailable')
    assert.equal(timeout.reason, 'deadline')
    assert(aborted)
    let failures = 0
    const failed = { model: 'unavailable', async generate() { failures++; throw new Error('offline') } }
    const chief = new ChiefAgent(main, tools, now, 'owner-choice', { triageModel: failed })
    const run = await chief.ask({ question }, { owner, store, clock, origin: 'owner_local' })
    assert.equal(failures, 1)
    assert.equal(captured.length, 1)
    const user = captured[0].messages.filter(m => m.role === 'user')
    assert.equal(user.length, 1)
    assert.equal(foregroundQuestion(user[0].content), question)
    assert(!user[0].content.includes('<orchestration_guidance hint='))
    assert(!captured[0].instructions.includes('<orchestration_guidance hint='))
    assert.equal(store.harness.listSessions({ runId: run.runId }).length, 1)
    assert.equal(rows().length, 4)
    console.log('PASS deadline abort and provider failure: original request reaches the real Chief once with no invented semantic hint or extra session.')
  } finally {
    store.close()
    await server.close()
  }
}

// Minimal mode accepts an explicit triage port. Resolve it to the live daemon's
// configured router, so this exercise uses the same owner-selected endpoint
// over HTTP for both the structured decision and the final answer.
async function exerciseOwnerDaemon() {
  const ask = question
  const declined = process.argv.includes('--declined-intent')
  let decisions = 0
  let originals = 0
  const endpoint = await startFixture({
    respond(body) {
      const last = body.messages.findLast(m => m.role === 'user')?.content
      // 经 Pi 时，结构约束在系统指令中，幕僚的原会话在单轮输入中。
      const system = body.messages.find(m => m.role === 'system')?.content
      const shape = system?.split('\n仅返回符合以下结构的 JSON。\n')[1]
      if (shape && JSON.parse(shape).properties?.text?.type === 'string') {
        assert.deepEqual(JSON.parse(shape).required, ['text'])
        assert(last.startsWith('[user] '))
        return { text: JSON.stringify({ terms: ['timeline', 'history'] }) }
      }
      if (body.response_format?.json_schema?.name === 'TriageTextResponse') {
        return { text: JSON.stringify({ terms: ['timeline', 'history'] }) }
      }
      let command
      try { command = JSON.parse(last) } catch { /* The original question is plain text. */ }
      if (command?.questions?.mode) {
        decisions++
        assert.deepEqual(command.items, [{ id: 'request', evidence: ask }])
        return declined ? { items: [] } : response({ mode: 'fast_path' })
      }
      if (Array.isArray(command)) {
        const turns = command.filter(m => m.role === 'user')
        assert.equal(turns.length, 1)
        assert.equal(foregroundQuestion(turns[0].content), ask)
        if (declined) assert(!turns[0].content.includes('<orchestration_guidance hint='))
        else assert.deepEqual(turns[0].content.match(/<orchestration_guidance hint="[^"]+">/gu), ['<orchestration_guidance hint="fast_path">'])
        assert(!foregroundQuestion(turns[0].content).includes('<orchestration_guidance hint='))
        console.log('原文核对', turns.length, declined ? '判断失败，无提示' : '只含 fast_path 提示')
        originals++
      }
      if (!command && foregroundQuestion(last) === ask) originals++
      return 'Foreground fixture answer.'
    },
  })
  const core = await isolate({ allow: [endpoint.url] })
  try {
    let daemon
    daemon = await core.start({ triageModel: {
      model: 'test',
      generate(input) { return daemon.roleRouters.triage.structured.generate(input) },
    } })
    const added = await core.api('models/connections', 'POST', {
      name: 'Foreground', baseUrl: endpoint.url, wireApi: 'chat', models: ['test'],
    })
    const state = await core.api('models/connections/uses', 'PUT', {
      purpose: 'thinking', selected: { id: added.id, kind: 'provider', model: 'test' },
    })
    assert(!state.reading)
    const input = { question: ask, requestId: randomUUID(), mainConversation: true }
    const result = await core.api('chief/ask', 'POST', input)
    assert(result.answer.includes('Foreground fixture answer.'))
    assert.equal(decisions, 1)
    assert.equal(originals, 1)
    const { items } = await core.api('models/usage')
    const item = items.find(row => row.purpose === 'chief_mode')
    assert.equal(item.session, result.sessionId)
    assert.equal(item.provider, added.id)
    assert.equal(item.model, 'test')
    assert.equal(item.origin, 'owner')
    assert.equal(item.stage, null)
    assert.equal(items.length, endpoint.calls.length)
    assert(items.every(row => row.origin === 'owner'))
    const answer = items.find(row => row.purpose === 'chief')
    assert.equal(answer?.session, result.sessionId)
    const expansions = items.filter(row => row.purpose === 'memory_signals')
    assert.equal(expansions.length, 1)
    assert.equal(expansions[0].session, result.sessionId)
    assert.equal(expansions[0].stage, null)
    const repeated = await core.api('chief/ask', 'POST', input)
    assert.equal(repeated.answer, result.answer)
    assert.equal(endpoint.calls.length, items.length)
    console.log('PASS isolated daemon: owner-assigned thinking provider, no reading source, exact foreground counts, idempotent request replay.')
    await daemon.memoryRouter().retrieve({
      owner: 'reading-test', caller: 'owner', mode: 'deep', maxSensitivity: 'normal', query: 'Background lookup for a separate topic',
    })
    const counters = await core.api('models/usage')
    const background = counters.items.filter(row => row.origin === 'reading')
    assert.equal(counters.items.length, endpoint.calls.length)
    assert.equal(background.length, 0)
    assert.equal(counters.items.length, items.length)
    await daemon.memoryRouter().retrieve({
      owner: 'reading-test', caller: 'external', ownerQuerySession: result.sessionId,
      mode: 'deep', maxSensitivity: 'normal', query: 'External lookup for a separate topic',
    })
    await daemon.memoryRouter().retrieve({
      owner: 'reading-test', caller: 'owner', mode: 'deep', maxSensitivity: 'unknown', query: 'Content with unknown sensitivity',
    })
    assert.equal(endpoint.calls.length, counters.items.length)
    await daemon.memoryRouter().retrieve({
      owner: 'reading-test', caller: 'owner', ownerQuerySession: result.sessionId,
      mode: 'deep', maxSensitivity: 'normal', query: 'Background lookup for a separate topic',
    })
    assert.equal(endpoint.calls.length, counters.items.length + 1)
    const last = (await core.api('models/usage')).items[0]
    assert.equal(last.session, result.sessionId)
    assert.equal(last.origin, 'owner')
    assert.equal(last.purpose, 'memory_signals')
    console.log('PASS only explicit Chief queries use the thinking model, including after a cached background lookup. External and implicit queries stay local.')
  } finally {
    await core.stop()
    await endpoint.close()
  }
}

await exerciseOwnerIntent()
await exerciseOwnerDaemon()

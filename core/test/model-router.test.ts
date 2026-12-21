import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { inspect } from 'node:util'
import { z } from 'zod'
import { ChiefAgent } from '../chief/agent.ts'
import { createExtendedChiefTools, type MemoryRouterPort, type SkillLoaderPort } from '../chief/tools.ts'
import { SystemClock } from '../clock.ts'
import { formatRef } from '../domain.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { AgentSpecSyncService } from '../harness/spec-sync.ts'
import type { AgentSpec } from '../harness/schema.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import type { ChatTurnRequest, StreamChunk } from '../ports.ts'
import {
  createModelRouter,
  customProviderConfigSchema,
  loadProvidersStore,
  ModelBudgetError,
  ModelPolicyViolationError,
  providerCommandAuthSchema,
  providersStoreSchema,
  type ModelTelemetry,
} from '../model/router.ts'
import { loadAiSdk } from '../model/router/wire.ts'
import { UsageLedger } from '../model/usage.ts'
import {
  aggregateSseResponsesBody,
  HttpModel,
  ModelFailure,
  parseSseStream,
  retryAfterDelayMs,
} from '../model/structured.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { Store } from '../storage/store.ts'

function fixtureLedger(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'router-ledger-'))
  const store = new Store(join(root, 'usage.sqlite'))
  const ledger = new UsageLedger({ db: store.rawDb, owner: 'fixture', now: Date.now })
  t.after(() => {
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  return () => ledger
}

function accountReference(digit: string) {
  return providerCommandAuthSchema.parse({ command: 'supamec-provider-key', args: [digit.repeat(64)] })
}

it('provider storage rejects secrets, unsafe command references and cross-state links', t => {
  const root = mkdtempSync(join(tmpdir(), 'router-state-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const config = { id: 'approved', baseUrl: 'https://example.invalid/v4', revision: crypto.randomUUID() }
  for (const invalid of [
    { apiKey: '' }, { models: [{ id: 'example', apiKey: '' }] }, { envKey: 'HOME' },
    { authCommand: { command: 'echo', args: ['a'.repeat(64)] } },
    { authCommand: { ...accountReference('a'), timeoutMs: 100 } },
    { authCommand: { ...accountReference('a'), args: ['short'] } },
    { baseUrl: 'https://example.invalid/v4?query' }, { baseUrl: 'https://user@example.invalid' },
    ...['Authorization', 'X-API-Key', 'Cookie', 'Proxy-Authorization', 'token', 'Host'].map(name =>
      ({ httpHeaders: { [name]: 'rejected' } })),
  ]) assert.equal(customProviderConfigSchema.safeParse({ ...config, ...invalid }).success, false)
  assert.throws(() => createModelRouter({
    providersStore: providersStoreSchema.parse({}),
    customProviders: [{ ...config, id: 'openai', envKey: 'OPENAI_API_KEY' }],
  }), ModelFailure)
  const outside = join(root, 'other.json')
  writeFileSync(outside, JSON.stringify({ customProviders: [config] }))
  symlinkSync(outside, join(root, 'providers.json'))
  assert.equal(loadProvidersStore(root), null)
})

it('provider attempts resolve bound keys on loopback, refuse echoes and redirects, and revoke old routes', async t => {
  const root = mkdtempSync(join(tmpdir(), 'router-connection-'))
  const path = join(root, 'providers.json')
  const store = new Store(join(root, 'usage.sqlite'))
  const ledger = new UsageLedger({ db: store.rawDb, owner: 'fixture', now: Date.now })
  const attempts = () => store.rawDb.prepare('SELECT COUNT(*) n FROM model_usage').get()?.n
  let key: string | undefined = randomBytes(24).toString('hex')
  const history = [key]
  const telemetry: ModelTelemetry[] = []
  let mode: 'ok' | 'stream' | 'unauthorized' | 'redirect' | 'echo' | 'retry' | 'revoke' = 'ok'
  let calls = 0
  let misdirected = 0
  let mismatches = 0
  const server = createServer((req, res) => {
    req.resume()
    calls++
    if (req.url !== '/v4/chat/completions') misdirected++
    if (!key || req.headers.authorization !== 'Bearer ' + key) mismatches++
    if (mode === 'retry' || mode === 'revoke') return res.writeHead(429).end()
    if (mode === 'redirect') return res.writeHead(307, { location: '/forbidden' }).end()
    if (mode === 'unauthorized') return res.writeHead(401, { 'x-error': key }).end(JSON.stringify({ error: key }))
    if (mode === 'echo') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"error":"' + key?.slice(0, 8))
      return setImmediate(() => res.end(key?.slice(8) + '"}'))
    }
    if (mode === 'stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      return res.end('data: {"choices":[{"index":0,"delta":{"content":"done"}}]}\n\ndata: [DONE]\n\n')
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      model: 'fixture', created: 1, choices: [{ index: 0, finish_reason: 'stop',
        message: { role: 'assistant', content: '{"ok":true}' } }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
    }))
  })
  t.after(() => {
    server.closeAllConnections()
    server.close()
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const baseUrl = 'http://127.0.0.1:' + address.port + '/v4'
  const source = { id: 'fixture', baseUrl, revision: crypto.randomUUID(), authCommand: accountReference('a') }
  const select = (model: string) => writeFileSync(path, JSON.stringify({
    customProviders: [source], roleBindings: { chief: { primary: { providerId: source.id, model } } },
  }))
  select('fixture')
  let lookups = 0
  const router = createModelRouter({
    stateDir: root, role: 'chief', model: 'stale', getUsage: () => ledger,
    hasSecret: (id, url, ref) => id === source.id && url === baseUrl && ref === 'a'.repeat(64) && !!key,
    secretFor: (id, url, ref) => {
      lookups++
      return id === source.id && url === baseUrl && ref === 'a'.repeat(64) ? key : undefined
    },
    onTelemetry: entry => telemetry.push(entry),
    sleep: async () => {
      if (mode === 'revoke') key = undefined
      else { key = randomBytes(24).toString('hex'); history.push(key) }
      mode = 'ok'
    },
  })
  const input: ChatTurnRequest = { instructions: 'test', messages: [], tools: [], sensitivity: 'normal' }
  const turn = () => router.turn(input)
  const structured = () => router.structured.generate({
    purpose: 'chief', promptVersion: '1', sensitivity: 'normal', instructions: 'test', context: 'test',
    schemaName: 'answer', output: z.object({ ok: z.boolean() }),
  })
  const sdk = router.resolveSdkModel('fixture', 'fixture')
  const sdkCall = () => loadAiSdk().ai.generateText({ model: sdk, prompt: 'test' })
  const clean = (data: unknown) => !history.some(item => inspect(data, { depth: null }).includes(item))
  async function refused(call: () => Promise<unknown>) {
    const safeFailure = await call().then(() => false, (error: unknown) => clean(error))
    assert.ok(safeFailure, 'must refuse without revealing provider credentials')
  }
  assert.equal(router.model, 'fixture')
  assert.equal(router.needsCredentials(), false)
  assert.equal(router.getProviderStatuses().find(p => p.id === 'fixture')?.hasAuth, true)
  assert.equal(lookups, 0)
  assert.ok((await sdkCall()).text === '{"ok":true}')
  mode = 'retry'
  assert.ok((await turn()).text === '{"ok":true}')
  assert.ok((await sdkCall()).text === '{"ok":true}')
  mode = 'retry'
  assert.ok((await structured()).ok)
  mode = 'stream'
  let output = ''
  for await (const chunk of router.streamTurn(input)) if (chunk.type === 'text_delta') output += chunk.delta
  assert.ok(output === 'done')
  mode = 'unauthorized'
  await refused(turn)
  await refused(sdkCall)
  mode = 'echo'
  await refused(turn)
  mode = 'redirect'
  await refused(turn)
  mode = 'revoke'
  await refused(structured)
  assert.equal(attempts(), calls)
  const before = calls
  assert.equal(router.needsCredentials(), true)
  await refused(turn)
  await refused(sdkCall)
  assert.equal(calls, before)
  assert.equal(attempts(), before)
  key = history[0]
  select('new-role')
  router.reloadProviders()
  assert.equal(router.structured.model, 'new-role')
  await refused(sdkCall)
  writeFileSync(path, JSON.stringify({
    customProviders: [{ ...source, baseUrl: baseUrl + '/other' }, { id: 'other', baseUrl }],
    roleBindings: { chief: {
      primary: { providerId: source.id, model: 'fixture' }, fallbacks: [{ providerId: 'other', model: 'backup' }],
    } },
  }))
  router.reloadProviders()
  assert.equal(router.needsCredentials(), true)
  await refused(turn)
  await refused(structured)
  assert.equal(attempts(), before, 'A copied reference cannot fall through to another provider')
  const command = execFileSync('/bin/ps', ['-p', String(process.pid), '-o', 'command='], { encoding: 'utf8' })
  assert.ok(clean(command))
  for (const file of readdirSync(root)) {
    const bytes = readFileSync(join(root, file))
    assert.ok(!history.some(item => bytes.includes(item)), 'cleartext credential in state')
  }
  writeFileSync(path, '{}')
  router.reloadProviders()
  assert.equal(router.listProviders().includes('fixture'), false)
  await refused(sdkCall)
  assert.equal(calls, before)
  assert.equal(misdirected, 0)
  assert.equal(mismatches, 0)
  assert.ok(clean([telemetry, router.getProviderStatuses(), readFileSync(path, 'utf8'), process.argv,
    store.rawDb.prepare('SELECT * FROM model_usage').all()]))
})

it('honors 429 Retry-After integer seconds and HTTP dates, clamped safely', async () => {
  assert.equal(retryAfterDelayMs('3', 0, 0), 3000)
  assert.equal(retryAfterDelayMs('0', 0, 0), 250)
  assert.equal(retryAfterDelayMs('999', 0, 0), 60_000)
  const target = new Date(10_000).toUTCString()
  assert.equal(retryAfterDelayMs(target, 0, 5_000), 5_000)
  assert.equal(retryAfterDelayMs(null, 0, 0), 2000)

  const sleeps: number[] = []
  let calls = 0
  const model = new HttpModel(
    { endpoint: 'http://127.0.0.1:8799/v1/chat/completions', model: 'm1', firstParty: true },
    async () => {
      calls += 1
      if (calls === 1) {
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '2' } })
      }
      return Response.json({ choices: [{ message: { content: '{"ok":true}' } }] })
    },
    async ms => { sleeps.push(ms) },
  )
  const out = await model.generate({
    purpose: 'classify',
    promptVersion: 'v1',
    sensitivity: 'normal',
    instructions: 'Return JSON',
    context: 'hi',
    schemaName: 'res',
    output: z.object({ ok: z.boolean() }).strict(),
  })
  assert.deepEqual(out, { ok: true })
  assert.equal(calls, 2)
  assert.deepEqual(sleeps, [2000])
})

it('aggregates SSE /v1/responses output streams cleanly', async () => {
  const sse = [
    'event: response.created',
    'data: {"type":"response.created","response":{"id":"resp_1","model":"local-model"}}',
    '',
    'event: response.output_text.delta',
    'data: {"type":"response.output_text.delta","delta":"{\\"ok\\":"}',
    '',
    'event: response.output_text.delta',
    'data: {"type":"response.output_text.delta","delta":"true}"}',
    '',
    'event: response.completed',
    'data: {"type":"response.completed","response":{"id":"resp_1","model":"local-model","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"{\\"ok\\":true}"}]}],"usage":{"input_tokens":12,"output_tokens":4,"total_tokens":16}}}',
    '',
  ].join('\n')
  const resp = new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
  const parsed = await aggregateSseResponsesBody(resp) as { model?: string, usage?: { total_tokens?: number } }
  assert.equal(parsed.model, 'local-model')
  assert.equal(parsed.usage?.total_tokens, 16)
})

it('reads providers.json, re-reads the key per request, matches model casing, and enforces the daily budget', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mec-router-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const stateDir = join(root, 'state')
  mkdirSync(stateDir, { recursive: true })
  let key = randomBytes(24).toString('hex')

  writeFileSync(join(stateDir, 'providers.json'), JSON.stringify({
    version: 1,
    activeProviderId: 'local',
    activeModel: 'qwen3-coder',
    customProviders: [{
      id: 'local',
      kind: 'openai',
      baseUrl: 'http://127.0.0.1:8799/v1',
      authCommand: accountReference('a'),
      models: ['Qwen3-Coder'],
    }],
  }))

  const getUsage = fixtureLedger(t)
  const seenAuth: boolean[] = []
  const seenUrls: string[] = []
  const router = createModelRouter({
    stateDir, getUsage,
    role: 'chief',
    hasSecret: id => id === 'local',
    secretFor: (id, base, ref) => id === 'local' && base === 'http://127.0.0.1:8799/v1' &&
      ref === 'a'.repeat(64) ? key : undefined,
    maxDailyCalls: 2,
    transport: async (url, init) => {
      seenUrls.push(String(url))
      seenAuth.push(new Headers(init?.headers).get('authorization') === 'Bearer ' + key)
      return Response.json({
        model: 'Qwen3-Coder',
        output: [
          { type: 'function_call', call_id: 'c1', name: 'list_obligations', arguments: '{"tier":"L1"}' },
        ],
        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, input_tokens_details: { cached_tokens: 60 } },
      })
    },
  })

  assert.equal(router.model, 'Qwen3-Coder')
  assert.equal(router.firstParty, true, 'loopback endpoints keep data on the machine')
  assert.equal(router.needsCredentials(), false)

  const turn1 = await router.turn({
    instructions: 'hi',
    messages: [{ role: 'user', content: '查 L1' }],
    tools: [{ name: 'list_obligations', description: 'list', parameters: { type: 'object' } }],
    sensitivity: 'l4',
  })
  assert.equal(turn1.toolCalls.length, 1)
  assert.equal(turn1.toolCalls[0]?.name, 'list_obligations')
  assert.equal(turn1.usage.cachedInputTokens, 60)

  // A rotated key is picked up on the next request without a restart.
  key = randomBytes(24).toString('hex')
  await router.turn({
    instructions: 'hi',
    messages: [{ role: 'user', content: '再查一次' }],
    tools: [],
    sensitivity: 'normal',
  })
  assert.deepEqual(seenAuth, [true, true])
  assert.equal(seenUrls[0], 'http://127.0.0.1:8799/v1/responses')

  await assert.rejects(
    router.turn({ instructions: 'hi', messages: [{ role: 'user', content: '3rd' }], tools: [], sensitivity: 'normal' }),
    err => err instanceof ModelBudgetError && err.code === 'MODEL_BUDGET_EXCEEDED',
  )

  // A per-model veto overrides the provider's first-party status for l4 / unknown sessions.
  let vetoedCalls = 0
  const vetoed = createModelRouter({
    stateDir, getUsage,
    isFirstPartyModel: () => false,
    transport: async () => { vetoedCalls += 1; return Response.json({}) },
  })
  await assert.rejects(
    vetoed.turn({ instructions: 'hi', messages: [{ role: 'user', content: 'secret' }], tools: [], sensitivity: 'l4' }),
    err => err instanceof ModelFailure && err.kind === 'route',
  )
  await assert.rejects(
    vetoed.structured.generate({
      purpose: 'classify',
      promptVersion: 'v1',
      sensitivity: 'unknown',
      instructions: 'x',
      context: 'y',
      schemaName: 'z',
      output: z.object({ ok: z.boolean() }),
    }),
    err => err instanceof ModelFailure && err.kind === 'route',
  )
  assert.equal(vetoedCalls, 0)
})

it('selects the active provider from user configuration and trusts only loopback providers with L4', () => {
  const emptyStore = providersStoreSchema.parse({})

  const bare = createModelRouter({ providersStore: emptyStore, role: 'chief' })
  assert.deepEqual(bare.listProviders().sort(), ['anthropic', 'ollama', 'openai', 'openrouter'])
  assert.equal(bare.resolveForRole('chief')[0]?.providerId, 'openai')
  assert.equal(bare.needsCredentials(), true)
  assert.equal(bare.firstParty, false)

  const keyed = createModelRouter({
    providersStore: emptyStore, role: 'chief',
    customProviders: [{ id: 'anthropic', authCommand: accountReference('b') }],
    hasSecret: id => id === 'anthropic',
  })
  assert.equal(keyed.resolveForRole('chief')[0]?.providerId, 'anthropic')
  assert.equal(keyed.firstParty, false)

  const remote = createModelRouter({
    providersStore: emptyStore,
    customProviders: [{ id: 'corp', kind: 'openai-compatible', baseUrl: 'https://llm.corp.example/v1', defaultModel: 'm1' }],
  })
  assert.equal(remote.resolveForRole('triage')[0]?.providerId, 'corp', 'a configured provider beats key-only templates')
  assert.equal(remote.model, 'm1')
  assert.equal(remote.firstParty, false)

  const optedIn = createModelRouter({
    providersStore: emptyStore,
    customProviders: [{ id: 'corp', kind: 'openai-compatible', baseUrl: 'https://llm.corp.example/v1', defaultModel: 'm1', firstParty: true }],
  })
  assert.equal(optedIn.firstParty, false)
  assert.throws(() => optedIn.resolveForRole('chief', 'l4'), ModelPolicyViolationError)

  const local = createModelRouter({
    providersStore: providersStoreSchema.parse({ activeProviderId: 'ollama', activeModel: 'llama3.3' }),
  })
  assert.equal(local.model, 'llama3.3')
  assert.equal(local.firstParty, true)
  assert.equal(local.needsCredentials(), false)
  assert.deepEqual(local.resolveForRole('chief', 'l4').map(c => c.providerId), ['ollama'])

  assert.throws(
    () => createModelRouter({
      providersStore: emptyStore,
      customProviders: [{ id: 'plain', kind: 'openai-compatible', baseUrl: 'http://llm.lan.example/v1' }],
    }),
    err => err instanceof ModelFailure && err.kind === 'route',
    'plain HTTP is refused off loopback',
  )
})

it('ModelRouter routes across openai, anthropic, and openai-compatible, honors per-call model & fallbacks, and enforces L4 firstParty hard gate', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mec-router-multi-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const stateDir = join(root, 'spy')
  mkdirSync(stateDir, { recursive: true })

  writeFileSync(join(stateDir, 'providers.json'), JSON.stringify({
    version: 1,
    customProviders: [
      {
        id: 'openai-ext',
        kind: 'openai',
        baseUrl: 'https://api.openai.example/v1',
        authCommand: accountReference('c'),
        wireApi: 'responses',
        defaultModel: 'gpt-5',
        firstParty: false,
        costPerMillionInputTokens: 10,
        costPerMillionOutputTokens: 20,
      },
      {
        id: 'claude-ext',
        kind: 'anthropic',
        baseUrl: 'https://api.anthropic.example/v1',
        authCommand: accountReference('d'),
        defaultModel: 'claude-sonnet-4-5',
        firstParty: false,
      },
      {
        id: 'deepseek-compat',
        kind: 'openai-compatible',
        baseUrl: 'https://api.deepseek.example/v1',
        authCommand: accountReference('e'),
        defaultModel: 'deepseek-chat',
        firstParty: false,
      },
      {
        id: 'local',
        kind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:11500/v1',
        defaultModel: 'local-model',
      },
    ],
    roleBindings: {
      chief: {
        primary: { providerId: 'openai-ext', model: 'gpt-5' },
        fallbacks: [{ providerId: 'deepseek-compat', model: 'deepseek-chat' }],
      },
    },
  }))

  const getUsage = fixtureLedger(t)
  const calls: Array<{ url: string }> = []
  const keys = new Map(['openai-ext', 'claude-ext', 'deepseek-compat'].map(id => [id, randomBytes(24).toString('hex')]))
  const telemetry: ModelTelemetry[] = []
  let failOpenAi = false

  const router = createModelRouter({
    stateDir, getUsage,
    role: 'chief',
    sleep: async () => {},
    secretFor: id => keys.get(id),
    hasSecret: id => keys.has(id),
    onTelemetry: ev => telemetry.push(ev),
    transport: async (input, init) => {
      const url = String(input)
      const h = new Headers(init?.headers)
      calls.push({ url })

      if (url.startsWith('https://api.openai.example/v1')) {
        if (failOpenAi) {
          return new Response('bad gateway', { status: 502 })
        }
        return Response.json({
          model: 'gpt-5',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'openai ok' }] }],
          usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
        })
      }
      if (url.startsWith('https://api.anthropic.example/v1')) {
        assert.ok(h.get('x-api-key') === keys.get('claude-ext'))
        assert.equal(h.get('anthropic-version'), '2023-06-01')
        return Response.json({
          id: 'msg_1',
          model: 'claude-sonnet-4-5',
          content: [
            { type: 'text', text: 'checking tool' },
            { type: 'tool_use', id: 'tu_1', name: 'query_kb', input: { query: 'release' } },
          ],
          usage: { input_tokens: 40, output_tokens: 15, cache_read_input_tokens: 10 },
        })
      }
      if (url.startsWith('https://api.deepseek.example/v1')) {
        assert.ok(h.get('authorization') === 'Bearer ' + keys.get('deepseek-compat'))
        return Response.json({
          model: 'deepseek-chat',
          choices: [{ message: { content: 'deepseek fallback ok' } }],
          usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 },
        })
      }
      return Response.json({
        model: 'local-model',
        choices: [{ message: { content: 'first-party ok' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      })
    },
  })

  // 1. Role binding routes chief -> openai-ext (normal sensitivity)
  const r1 = await router.turn({
    instructions: 'be concise',
    messages: [{ role: 'user', content: 'ping' }],
    tools: [],
    sensitivity: 'normal',
  })
  assert.equal(r1.text, 'openai ok')
  assert.equal(r1.model, 'gpt-5')
  assert.equal(calls.at(-1)?.url, 'https://api.openai.example/v1/responses')
  assert.ok(router.budget().costUsd > 0)

  // 2. Per-call request.model override routes directly to anthropic provider
  const r2 = await router.turn({
    instructions: 'sys',
    messages: [{ role: 'user', content: 'use tool' }],
    tools: [{ name: 'query_kb', description: 'kb', parameters: { type: 'object' } }],
    sensitivity: 'normal',
    model: 'claude-ext:claude-sonnet-4-5',
  })
  assert.equal(r2.text, 'checking tool')
  assert.equal(r2.toolCalls.length, 1)
  assert.equal(r2.toolCalls[0]?.callId, 'tu_1')
  assert.equal(r2.toolCalls[0]?.name, 'query_kb')
  assert.equal(r2.usage.cachedInputTokens, 10)
  assert.equal(calls.at(-1)?.url, 'https://api.anthropic.example/v1/messages')

  // 3. Fallbacks failover when primary (openai-ext) returns 502
  failOpenAi = true
  const r3 = await router.turn({
    instructions: 'be concise',
    messages: [{ role: 'user', content: 'fallback test' }],
    tools: [],
    sensitivity: 'normal',
  })
  assert.equal(r3.text, 'deepseek fallback ok')
  assert.equal(r3.model, 'deepseek-chat')
  assert.equal(telemetry.at(-1)?.usedFallback, true)

  // 4. L4 Hard Gate: sensitivity 'l4' and 'unknown' MUST fail-closed on non-firstParty providers with zero transport calls
  const countBefore = calls.length
  await assert.rejects(
    router.turn({
      instructions: 'secret',
      messages: [{ role: 'user', content: 'l4 data' }],
      tools: [],
      sensitivity: 'l4',
    }),
    err => err instanceof ModelPolicyViolationError && err instanceof ModelFailure && err.kind === 'route' && err.code === 'policy_violation',
  )
  await assert.rejects(
    router.turn({
      instructions: 'unknown',
      messages: [{ role: 'user', content: 'unknown data' }],
      tools: [],
      sensitivity: 'unknown',
      model: 'claude-ext:claude-sonnet-4-5',
    }),
    err => err instanceof ModelPolicyViolationError && err.code === 'policy_violation',
  )
  assert.equal(calls.length, countBefore)

  // 5. L4 Hard Gate also refuses to spill to non-firstParty fallback when firstParty primary fails
  const fpFailoverRouter = createModelRouter({
    stateDir, getUsage,
    sleep: async () => {},
    roleBindings: {
      triage: {
        primary: { providerId: 'local', model: 'local-model' },
        fallbacks: [{ providerId: 'deepseek-compat', model: 'deepseek-chat' }],
      },
    },
    transport: async (input) => {
      const url = String(input)
      if (url.includes('127.0.0.1:11500')) {
        return new Response('down', { status: 503 })
      }
      throw new Error(`3rd-party fallback MUST NOT be called for L4: ${url}`)
    },
  })
  await assert.rejects(
    fpFailoverRouter.turn({
      instructions: 'l4',
      messages: [{ role: 'user', content: 'private' }],
      tools: [],
      sensitivity: 'l4',
    }),
    err => err instanceof ModelFailure && err.kind === 'transport',
  )

  // 6. Per-run token & cost budgets enforce circuit-breaker
  const costRouter = createModelRouter({
    getUsage: fixtureLedger(t), role: 'chief', providersStore: providersStoreSchema.parse({}),
    customProviders: [{
      id: 'priced',
      kind: 'openai-compatible',
      baseUrl: 'https://priced.example/v1',
      defaultModel: 'm-cost',
      costPerMillionInputTokens: 1_000_000,
      costPerMillionOutputTokens: 1_000_000,
    }],
    providerId: 'priced',
    maxRunCostUsd: 0.5,
    transport: async () => Response.json({
      model: 'm-cost',
      choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 },
    }),
  })
  await costRouter.turn({ instructions: 'a', messages: [{ role: 'user', content: 'b' }], tools: [], sensitivity: 'normal' })
  assert.ok(costRouter.budget().run.costUsd >= 1)
  await assert.rejects(
    costRouter.turn({ instructions: 'a', messages: [{ role: 'user', content: 'c' }], tools: [], sensitivity: 'normal' }),
    err => err instanceof ModelBudgetError && err.code === 'MODEL_BUDGET_EXCEEDED',
  )
})

it('ModelRouter.streamTurn emits true incremental SSE chunks without whole-body buffering across Responses, Chat, and Anthropic streams', async t => {
  const enc = new TextEncoder()

  // 1. Controlled incremental Responses stream: chunk 1 arrives & yields BEFORE chunk 2 is pushed!
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const incrementalBody = new ReadableStream<Uint8Array>({
    start(c) { controller = c },
  })
  const router = createModelRouter({
    getUsage: fixtureLedger(t), providersStore: providersStoreSchema.parse({}),
    customProviders: [{ id: 'local', kind: 'openai', baseUrl: 'http://127.0.0.1:8799/v1', defaultModel: 'local-model' }],
    transport: async (_url, init) => {
      const reqBody = JSON.parse(String(init?.body ?? '{}')) as { stream?: boolean }
      assert.equal(reqBody.stream, true)
      return new Response(incrementalBody, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })

  const iter = router.streamTurn({
    instructions: 'stream',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    sensitivity: 'l4',
  })[Symbol.asyncIterator]()

  controller.enqueue(enc.encode('event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"thinking..."}\n\n'))
  const firstChunk = await iter.next()
  assert.equal(firstChunk.done, false)
  assert.deepEqual({ type: firstChunk.value.type, delta: (firstChunk.value as { delta?: string }).delta }, {
    type: 'reasoning_delta',
    delta: 'thinking...',
  })

  controller.enqueue(enc.encode('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hello "}\n\n'))
  const secondChunk = await iter.next()
  assert.equal(secondChunk.done, false)
  assert.equal(secondChunk.value.type, 'text_delta')
  assert.equal((secondChunk.value as { delta: string }).delta, 'Hello ')

  // Only NOW push the rest of the stream and close it
  controller.enqueue(enc.encode(
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"world!"}\n\n'
    + 'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"type":"function_call","call_id":"call_9","name":"query_kb","arguments":"{\\"q\\":\\"x\\"}"}}\n\n'
    + 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","model":"local-model","usage":{"input_tokens":11,"output_tokens":7,"total_tokens":18}}}\n\n',
  ))
  controller.close()

  const remaining: StreamChunk[] = []
  for (;;) {
    const n = await iter.next()
    if (n.done) break
    remaining.push(n.value)
  }
  assert.equal(remaining.some(c => c.type === 'text_delta' && c.delta === 'world!'), true)
  const tcChunk = remaining.find(c => c.type === 'tool_call')
  assert.ok(tcChunk && tcChunk.type === 'tool_call')
  assert.equal(tcChunk.call.callId, 'call_9')
  assert.equal(tcChunk.call.name, 'query_kb')
  const doneChunk = remaining.find(c => c.type === 'done')
  assert.ok(doneChunk && doneChunk.type === 'done')
  assert.equal(doneChunk.response?.text, 'Hello world!')
  assert.equal(doneChunk.response?.usage.totalTokens, 18)

  // 2. Anthropic SSE parsing via parseSseStream
  const antSse = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"m1","model":"claude-sonnet-4-5","usage":{"input_tokens":20,"cache_read_input_tokens":5,"output_tokens":0}}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"plan"}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hi!"}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_skill"}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"name\\":\\"code\\"}"}}',
    '',
    'event: content_block_stop',
    'data: {"type":"content_block_stop","index":2}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","usage":{"output_tokens":12}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
  ].join('\n')
  const antResp = new Response(antSse, { headers: { 'content-type': 'text/event-stream' } })
  const antEvents = []
  for await (const ev of parseSseStream(antResp, 'anthropic')) {
    antEvents.push(ev)
  }
  assert.equal(antEvents.some(e => e.type === 'reasoning_delta' && e.delta === 'plan'), true)
  assert.equal(antEvents.some(e => e.type === 'text_delta' && e.delta === 'Hi!'), true)
  const antTool = antEvents.find(e => e.type === 'tool_call')
  assert.ok(antTool && antTool.type === 'tool_call')
  assert.equal(antTool.call.name, 'read_skill')
  assert.equal(antTool.call.argumentsJson, '{"name":"code"}')
  const antDone = antEvents.find(e => e.type === 'done')
  assert.ok(antDone && antDone.type === 'done')
  assert.equal(antDone.usage.inputTokens, 20)
  assert.equal(antDone.usage.cachedInputTokens, 5)
  assert.equal(antDone.usage.outputTokens, 12)
})

it('ChiefAgent supports askStream, per-ask model override, AgentSpec/Skill/KB tools, and create_draft binds cited KB revisions', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mec-chief-m1a-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new Store(':memory:')
  t.after(() => store.close())

  const clock = new SystemClock()
  const dualBrain = new DualBrainKB({ baseDir: join(root, 'brains'), store })
  await dualBrain.writePage({
    brain: 'work',
    slug: 'ops/deploy-freeze',
    title: 'Deploy Freeze Window',
    compiledTruth: '每周五下午五点后禁止非紧急上线。',
    trustTag: 'owner_verified',
    sensitivity: 'normal',
    caller: 'owner',
  })

  const harness = new HarnessEngine({ store: store.harness, bootEpoch: 'chief-m1a' })
  const gate = new OutboundGate({
    store: store.outbound,
    connector: {
      async write() { return { state: 'unsupported' } },
      async reconcile() { return { state: 'unknown' } },
    },
    clock,
    breaker: new AutoSendBreaker(store.outbound.rawDb, { autoSendEnabled: false }),
  })

  const cleared: Array<[string, string]> = []
  const agentSpecSync = new AgentSpecSyncService({
    store: store.harness, agentsDir: join(root, 'agents'),
    clearNotes: (owner, specId) => { cleared.push([owner, specId]) },
  })

  const skillLoader: SkillLoaderPort = {
    listSkills: async () => [{ name: 'triage-runbook', description: 'Triage playbook' }],
    readSkill: async name => name === 'triage-runbook'
      ? { name: 'triage-runbook', layer: 'L2', content: '# Triage Runbook\nCheck obligations first.' }
      : null,
  }

  const memoryRouter: MemoryRouterPort = {
    async retrieve(input) {
      return {
        brainsQueried: ['work'],
        hits: [{
          brain: 'work',
          slug: 'ops/deploy-freeze',
          title: 'Deploy Freeze Window',
          excerpt: '每周五下午五点后禁止非紧急上线。',
          trustTag: 'owner_verified',
          sensitivity: 'normal',
          pageSha: 'sha_page_123',
        }],
        claims: [{
          claimId: 'clm_freeze_1',
          brain: 'work',
          trustTag: 'owner_verified',
          sensitivity: 'normal',
          tRecordedAt: '2026-12-06T00:00:00Z',
        }],
      }
    },
    async assemblePromptContext() {
      return {
        text: '<memory trust="owner_verified" brain="work">每周五下午五点后禁止非紧急上线。</memory>',
        citations: [{
          brain: 'work',
          slug: 'ops/deploy-freeze',
          title: 'Deploy Freeze Window',
          trustTag: 'owner_verified',
          sensitivity: 'normal',
          pageSha: 'sha_page_123',
        }],
        claims: [{
          claimId: 'clm_freeze_1',
          brain: 'work',
          trustTag: 'owner_verified',
          sensitivity: 'normal',
          tRecordedAt: '2026-12-06T00:00:00Z',
        }],
      }
    },
  }

  const tools = createExtendedChiefTools()
  const byName = new Map(tools.map(tool => [tool.name, tool]))
  for (const required of [
    'list_agent_specs',
    'define_agent',
    'delete_agent_spec',
    'handoff_to_agent',
    'query_kb',
    'read_skill',
  ]) {
    assert.ok(byName.has(required), `Missing Chief tool: ${required}`)
  }

  const toolCtx = {
    owner: 'owner',
    store,
    clock,
    origin: 'owner_local' as const,
    harness,
    dualBrain,
    memoryRouter,
    outboundGate: gate,
    agentSpecSync,
    skillLoader,
    streamSensitivity: () => 'normal' as const,
  }

  // 1. AgentSpec tools + specId in harness_spawn + resume/kill in harness_control + handoff_to_agent + read_skill
  const defined = await byName.get('define_agent')!.execute({
    specId: 'spec_reviewer',
    name: 'Code Reviewer',
    role: 'reviewer',
    runtimeId: 'internal',
    sandboxTier: 'seatbelt_ro',
    maxSensitivity: 'normal',
    tools: ['query_kb'],
  }, toolCtx) as { ok: boolean, spec: AgentSpec }
  assert.equal(defined.ok, true)
  const reviewerFile = agentSpecSync.specFilePath('spec_reviewer')
  assert.match(readFileSync(reviewerFile, 'utf8'), /Code Reviewer/)

  const listed = await byName.get('list_agent_specs')!.execute({}, toolCtx) as { ok: boolean, specs: AgentSpec[] }
  assert.equal(listed.specs.some(s => s.specId === 'spec_reviewer'), true)

  const spawned = await byName.get('harness_spawn')!.execute({
    specId: 'spec_reviewer',
    autoStart: false,
  }, toolCtx) as { ok: boolean, runId: string, sessions: Array<{ sessionId: string, agentSpecId: string | null, role: string }> }
  assert.equal(spawned.ok, true)
  assert.equal(spawned.sessions[0]?.agentSpecId, 'spec_reviewer')
  assert.equal(spawned.sessions[0]?.role, 'reviewer')

  const handoffTarget = await byName.get('define_agent')!.execute({
    specId: 'spec_qa',
    name: 'QA Helper',
    role: 'qa',
    runtimeId: 'internal',
    sandboxTier: 'seatbelt_ro',
    maxSensitivity: 'normal',
  }, toolCtx) as { ok: boolean }
  assert.equal(handoffTarget.ok, true)

  const handoff = await byName.get('handoff_to_agent')!.execute({
    runId: spawned.runId,
    target: 'spec_qa',
    reason: 'Verify release checklist',
    autoStart: false,
  }, toolCtx) as { ok: boolean, toSessionId: string }
  assert.equal(handoff.ok, true)

  const killed = await byName.get('harness_control')!.execute({
    action: 'kill',
    sessionId: spawned.sessions[0]!.sessionId,
    reason: 'Done reviewing',
  }, toolCtx) as { ok: boolean, killedSessions: Array<{ state: string }> }
  assert.equal(killed.ok, true)
  assert.equal(killed.killedSessions[0]?.state, 'stopped')

  const skillRes = await byName.get('read_skill')!.execute({ name: 'triage-runbook' }, toolCtx) as { ok: boolean, skill: { content: string } }
  assert.equal(skillRes.ok, true)
  assert.match(skillRes.skill.content, /Triage Runbook/)

  const delRes = await byName.get('delete_agent_spec')!.execute({ specId: 'spec_reviewer' }, toolCtx) as { ok: boolean }
  assert.equal(delRes.ok, true)
  assert.deepEqual(cleared, [['owner', 'spec_reviewer']])
  assert.equal(existsSync(reviewerFile), false)
  assert.equal(store.harness.getAgentSpec('spec_reviewer'), null)
  assert.ok(store.harness.getAgentSpec('spec_qa'))

  // 2. ChiefAgent.askStream with per-ask model override, streaming chunks, MemoryRouter grounding, and create_draft KB revision binding
  const seenModels: Array<string | undefined> = []
  let streamTurnCall = 0
  const dmTarget = formatRef({ platform: 'feishu', tenant: 't', kind: 'conversation', nativeId: 'oc_freeze_dm' })
  const peer = formatRef({ platform: 'feishu', tenant: 't', kind: 'participant', nativeId: 'peer_1' })

  const chief = new ChiefAgent({
    model: 'local-model',
    async turn() {
      throw new Error('should use streamTurn')
    },
    async *streamTurn(req) {
      seenModels.push(req.model)
      streamTurnCall += 1
      if (streamTurnCall === 1) {
        yield { type: 'reasoning_delta', delta: 'checking kb' }
        const qCall = {
          callId: 'tc_kb_1',
          name: 'query_kb',
          argumentsJson: JSON.stringify({ query: 'deploy freeze', brain: 'work' }),
        }
        yield { type: 'tool_call', call: qCall, callId: qCall.callId, name: qCall.name, argumentsJson: qCall.argumentsJson } as StreamChunk
        yield { type: 'done', response: { text: '', toolCalls: [qCall], usage: { inputTokens: 15, cachedInputTokens: 0, outputTokens: 5, totalTokens: 20 }, model: req.model ?? 'override', latencyMs: 1 } }
        return
      }
      if (streamTurnCall === 2) {
        const dCall = {
          callId: 'tc_draft_1',
          name: 'create_draft',
          argumentsJson: JSON.stringify({
            target: dmTarget,
            targetKind: 'dm',
            text: '周五下午五点后禁止非紧急上线，请确认。',
            sourceRef: 'kb:work:ops/deploy-freeze',
            audience: [peer],
            ownerHasSentToTarget: true,
          }),
        }
        yield { type: 'tool_call', call: dCall, callId: dCall.callId, name: dCall.name, argumentsJson: dCall.argumentsJson } as StreamChunk
        yield { type: 'done', response: { text: '', toolCalls: [dCall], usage: { inputTokens: 20, cachedInputTokens: 0, outputTokens: 10, totalTokens: 30 }, model: req.model ?? 'override', latencyMs: 1 } }
        return
      }
      yield { type: 'text_delta', delta: '草稿已生成，' }
      yield { type: 'text_delta', delta: '等待你确认后才会发送。' }
      yield {
        type: 'done',
        response: {
          text: '草稿已生成，等待你确认后才会发送。',
          toolCalls: [],
          usage: { inputTokens: 25, cachedInputTokens: 0, outputTokens: 12, totalTokens: 37 },
          model: req.model ?? 'override',
          latencyMs: 1,
        },
      }
    },
  }, tools, () => clock.now().getTime())

  const streamed: StreamChunk[] = []
  let finalRes
  for await (const chunk of chief.askStream({
    question: '周五还能发版吗？帮我起草提醒给对方',
    model: 'claude-ext:claude-sonnet-4-5',
  }, toolCtx)) {
    streamed.push(chunk)
    if (chunk.type === 'done' && chunk.result) {
      finalRes = chunk.result
    }
  }

  assert.equal(seenModels[0], 'claude-ext:claude-sonnet-4-5')
  assert.equal(streamed.some(c => c.type === 'reasoning_delta' && c.delta === 'checking kb'), true)
  assert.equal(streamed.some(c => c.type === 'text_delta' && c.delta === '草稿已生成，'), true)
  assert.equal(streamed.some(c => c.type === 'tool_call' && c.call.name === 'query_kb'), true)
  assert.equal(streamed.some(c => c.type === 'tool_result' && c.name === 'create_draft'), true)
  assert.ok(finalRes)
  assert.equal(finalRes.model, 'claude-ext:claude-sonnet-4-5')
  assert.equal(finalRes.validation?.outcome, 'accepted')
  assert.equal(finalRes.draftKeys.length, 1)

  const intent = gate.getIntent('owner', finalRes.draftKeys[0]!)!
  assert.ok(intent.knowledgeRevisions.some(r => r.includes('work:ops/deploy-freeze')), `Expected KB revision in ${JSON.stringify(intent.knowledgeRevisions)}`)
  assert.ok(intent.knowledgeRevisions.some(r => r.includes('claim:clm_freeze_1')))
})

it('ModelRouter bridges Vercel AI SDK ProviderV4 / LanguageModelV4 with L4 firstParty enforcement and budget tracking', async t => {
  const router = createModelRouter({
    getUsage: fixtureLedger(t), role: 'chief', maxDailyCalls: 2,
  })

  router.registerSdkProvider('mock-sdk', {
    specificationVersion: 'v4',
    languageModel: (modelId: string) => ({
      specificationVersion: 'v4',
      provider: 'mock-sdk',
      modelId,
      supportedUrls: {},
      async doGenerate() {
        return {
          content: [{ type: 'text', text: `sdk:${modelId}` }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 5, text: 5, reasoning: 0 },
          },
          warnings: [],
        }
      },
      async doStream() {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] })
            controller.enqueue({ type: 'text-start', id: 't1' })
            controller.enqueue({ type: 'text-delta', id: 't1', delta: 'sdk ' })
            controller.enqueue({ type: 'text-delta', id: 't1', delta: 'stream' })
            controller.enqueue({ type: 'text-end', id: 't1' })
            controller.enqueue({
              type: 'finish',
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 8, noCache: 8, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 4, text: 4, reasoning: 0 },
              },
            })
            controller.close()
          },
        })
        return { stream }
      },
    }),
  }, { firstParty: false })

  // L4 rejected fail-closed on non-firstParty SDK provider
  await assert.rejects(
    router.turn({
      instructions: 'hi',
      messages: [{ role: 'user', content: 'secret' }],
      tools: [],
      sensitivity: 'l4',
      model: 'mock-sdk:m-v4',
    }),
    err => err instanceof ModelPolicyViolationError && err.code === 'policy_violation',
  )

  const turnRes = await router.turn({
    instructions: 'hi',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    sensitivity: 'normal',
    model: 'mock-sdk:m-v4',
  })
  assert.equal(turnRes.text, 'sdk:m-v4')
  assert.equal(turnRes.usage.totalTokens, 15)

  const chunks: StreamChunk[] = []
  for await (const c of router.streamTurn({
    instructions: 'hi',
    messages: [{ role: 'user', content: 'stream' }],
    tools: [],
    sensitivity: 'normal',
    model: 'mock-sdk:m-v4',
  })) {
    chunks.push(c)
  }
  assert.equal(chunks.filter(c => c.type === 'text_delta').map(c => c.delta).join(''), 'sdk stream')
  const done = chunks.find(c => c.type === 'done')
  assert.ok(done && done.type === 'done')
  assert.equal(done.response?.text, 'sdk stream')
  assert.equal(router.budget().tokens, 27)
  const model = router.resolveSdkModel('mock-sdk', 'm-v4')
  await assert.rejects(loadAiSdk().ai.generateText({ model, prompt: 'blocked' }), ModelBudgetError)
  assert.equal(router.budget().calls, 2)
})
